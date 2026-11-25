/**
 * Sovereign OS — AI Subsystem
 *
 * Universal inference engine featuring:
 *  - Full BYOK (Bring Your Own Key) support stored securely in private local vault
 *  - Native Local Model routing (Ollama, LM Studio, WebGPU) with zero internet requirement
 *  - Direct Cloud inference: Google Gemini, Vertex AI, OpenRouter, Anthropic Claude, OpenAI
 *  - Multimodal image generation support
 *  - Persona routing: Nova (Analytical/Local-First), Aura (Vision/Multimodal), Cybeni (IDE Code Engineer)
 *  - Local Dexie cache with SHA-256 fingerprinting
 *  - Zero mock data
 */

import { PROVIDERS, getProvider, providerChat } from '../../services/cloudProviders.js';
import { db } from '../../database/sovereignDatabase.js';
import { hydrateReasoningConfigFromDb, resolveReasoningParams } from '../../services/reasoningConfig.js';
import { getSecurityPolicy } from '../../services/security/complianceService.js';

const CACHE_TTL_MS = 10 * 60_000; // 10 minutes
const MAX_CACHE_ENTRIES = 200;

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export class AISubsystem {
  constructor() {
    this._kernel = null;
    this._cache = new Map();
    this._apiKeys = {
      byok: '',
      openrouter: '',
      openai: '',
      claude: '',
      gemini: '',
      vertex: '',
    };
    this._settings = {
      defaultProvider: 'ollama',
      temperature: 0.7,
      maxTokens: 2048,
    };
  }

  async init(kernel) {
    this._kernel = kernel;

    // Load API keys from local secure vault & reasoning defaults from settings
    await this.refreshKeys();
    hydrateReasoningConfigFromDb().catch(() => {});

    // Listen for settings or key changes
    kernel.ipc.on('vault:keys_updated', () => this.refreshKeys());
    kernel.ipc.on('settings:changed', ({ key, value }) => {
      if (key === 'ai_settings' && value) {
        this._settings = { ...this._settings, ...value };
      }
    });

    // Load initial cached prompts from private database
    this._loadCacheFromDB();
  }

  async refreshKeys() {
    try {
      const records = await db.vault.toArray();
      const keys = {};
      for (const r of records) {
        if (r.key && r.value) {
          keys[r.key.toLowerCase()] = r.value;
        }
      }
      this._apiKeys = { ...this._apiKeys, ...keys };
    } catch {
      // Vault read non-critical on first launch
    }
  }

  setKey(provider, key) {
    this._apiKeys[provider.toLowerCase()] = key;
    db.vault.put({
      id: provider.toLowerCase(),
      key: provider.toLowerCase(),
      value: key,
      category: 'api_key',
      updated_at: new Date().toISOString(),
    }).catch(console.warn);
  }

  getKey(provider) {
    return this._apiKeys[provider.toLowerCase()] || '';
  }

  // ─── Persona Routing ───────────────────────────────────────────────────────

  getPersonaProviderChain(persona = 'default') {
    // The built-in AI (llama.cpp run by Sovereign) comes after the user's own runtimes.
    const localChain = this._settings.defaultProvider === 'lmstudio'
      ? ['lmstudio', 'ollama', 'builtin']
      : ['ollama', 'lmstudio', 'builtin'];

    // Include any user-configured BYOK cloud providers (Gemini, OpenAI, DeepSeek, etc.)
    const configuredCloud = PROVIDERS
      .map(p => p.id)
      .filter(id => Boolean(this._cloudKey(id)));

    const dedupe = (list) => Array.from(new Set(list));

    switch (persona.toLowerCase()) {
      case 'nova':
        return dedupe([...localChain, ...configuredCloud, 'byok', 'openrouter']);
      case 'aura':
        // Aura defaults to LM Studio for deep creative synthesis & high-context GGUF reasoning
        return dedupe(['lmstudio', 'ollama', 'builtin', ...configuredCloud, 'byok', 'openrouter', 'claude']);
      case 'cybeni':
        return dedupe([...localChain, 'claude', ...configuredCloud, 'byok', 'openrouter']);
      default:
        return dedupe([...localChain, ...configuredCloud, 'byok', 'openrouter']);
    }
  }

  // ─── Main Chat / Completion Execution ──────────────────────────────────────

  /**
   * Execute chat request with automatic fallback chain and streaming support.
   */
  async chat(messages, options = {}) {
    const persona = options.persona || 'default';
    const scope = options.scope || (persona !== 'default' ? `companion:${persona}` : 'global');
    const resolvedReasoning = resolveReasoningParams({ ...options, scope });
    const effectiveOptions = {
      ...options,
      scope,
      think: resolvedReasoning.think,
      reasoningEffort: resolvedReasoning.reasoningEffort,
    };
    const chain = options.provider ? [options.provider] : this.getPersonaProviderChain(persona);

    const sig = JSON.stringify({ messages, options: { ...effectiveOptions, onToken: null, noCache: null } });
    const hash = await sha256(sig);

    // Check cache unless streaming or explicitly bypassed (live conversation / appraisal)
    if (!options.onToken && !options.noCache) {
      const cached = this._cache.get(hash);
      if (cached && (Date.now() - cached.ts < CACHE_TTL_MS)) {
        return cached.text;
      }
    }

    // Dynamic RAG Memory Continuity Context
    let effectiveMessages = messages;
    if (options.useRag !== false && messages.length > 0) {
      try {
        const { buildContinuityContext } = await import('../../services/sovereignRagService.js');
        const lastUser = messages[messages.length - 1]?.content || '';
        // Scoped to the persona: a companion's own engram memories never reach anyone else.
        const { contextString } = await buildContinuityContext(lastUser, { persona: options.persona || null });
        if (contextString) {
          effectiveMessages = [
            { role: 'system', content: contextString },
            ...messages
          ];
        }
      } catch {}
    }

    let lastError = null;
    let cloudApproved = false;

    for (const provider of chain) {
      try {
        let result = '';
        if (provider === 'builtin') {
          const { builtinChat, builtinStatus } = await import('../../services/engines/builtinAi.js');
          // Only when it is set up; a fresh install with no model skips straight to the next provider.
          if (!(await builtinStatus()).installDir) throw new Error('The built-in AI is not set up.');
          result = await builtinChat(effectiveMessages, effectiveOptions);
          if (options.onToken) options.onToken(result);
        } else if (provider === 'ollama' || provider === 'lmstudio' || provider === 'webgpu' || provider === 'local') {
          // Route to LocalModelSubsystem (re-probe on demand if offline or started after boot)
          const lm = this._kernel?.localModel;
          if (!lm) {
            throw new Error(`Local provider ${provider} is not initialized.`);
          }
          if (provider === 'webgpu') {
            result = await lm.chat(effectiveMessages, {
              ...effectiveOptions,
              backend: 'webgpu',
            });
          } else {
            const staleMs = 10_000;
            const hasModelsCheck = typeof lm.hasModelsFor === 'function';
            const needsProbe = !lm.isReady || (provider !== 'local' && hasModelsCheck && !lm.hasModelsFor(provider));
            if (needsProbe && typeof lm.probeAll === 'function' && (Date.now() - (lm.lastProbeAt || 0) > staleMs)) {
              await lm.probeAll();
            }
            const backendAvailable = provider === 'local'
              ? lm.isReady
              : (hasModelsCheck ? lm.hasModelsFor(provider) : lm.isReady);
            if (!backendAvailable && !options.model) {
              throw new Error(`Local provider ${provider} is not currently running.`);
            }
            result = await lm.chat(effectiveMessages, {
              ...effectiveOptions,
              backend: provider === 'local' ? undefined : provider,
            });
          }
        } else if (getProvider(provider)) {
          const secPolicy = getSecurityPolicy();
          if (secPolicy.airGappedAiOnly) {
            this._kernel?.sentinel?.logEvent('cloud_egress_blocked', 'ai_subsystem', 'warning', { provider });
            throw new Error(`Cloud provider ${provider} blocked by Strict Air-Gapped Local-Only AI Lock.`);
          }
          // Asked once per call, only when a cloud provider is actually about to be used.
          // A provider with no key can't be used, so it is skipped without a warning.
          if (typeof options.beforeCloud === 'function' && !this._cloudKey(provider)) continue;
          if (typeof options.beforeCloud === 'function' && !cloudApproved) {
            const ok = await options.beforeCloud(getProvider(provider)?.name || provider);
            if (!ok) {
              const declined = new Error('CLOUD_DECLINED');
              declined.cloudDeclined = true;
              throw declined;
            }
            cloudApproved = true;
          }
          result = await providerChat(provider, effectiveMessages, (name) => this._cloudKey(name), {
            ...effectiveOptions,
            onSecretsRedacted: (findings) => {
              this._kernel?.sentinel?.logEvent('cloud_secret_redacted', 'ai_subsystem', 'warning', {
                provider,
                findings,
              });
            },
          });
          if (options.onToken) options.onToken(result);
        } else {
          continue;
        }

        if (result && typeof result === 'string') {
          if (!options.onToken && !options.noCache) {
            this._cache.set(hash, { text: result, ts: Date.now() });
          }
          return result;
        }
        console.warn(`[AISubsystem] Provider ${provider} returned an empty reply. Trying next in chain...`);
      } catch (err) {
        if (err?.cloudDeclined) throw err;
        lastError = err;
        console.warn(`[AISubsystem] Provider ${provider} failed: ${err.message}. Trying next in chain...`);
      }
    }

    throw lastError || new Error('All configured AI providers failed. Check your local AI server or API keys in Settings.');
  }

  // ─── Cloud providers (bring your own key) ─────────────────────────────────

  /** Vault value for a cloud provider setting, with the dev-only env fallbacks. */
  _cloudKey(name) {
    const value = this.getKey(name);
    if (value) return value;
    if (name === 'gemini') return import.meta.env?.VITE_GEMINI_API_KEY || '';
    if (name === 'openrouter') return import.meta.env?.VITE_OPENROUTER_API_KEY || '';
    if (name === 'claude') return this.getKey('anthropic');
    return '';
  }

  // ─── Image Generation (Multimodal) ─────────────────────────────────────────

  async generateImage(prompt, options = {}) {
    // 1. Try local ComfyUI first if online
    try {
      const { probeComfyUIStatus, buildComfyUIWorkflow, queueComfyUIPrompt, pollComfyUIHistory } = await import('../../services/mediaFoundryService.js');
      const comfy = await probeComfyUIStatus();
      if (comfy.online) {
        const wf = buildComfyUIWorkflow({ prompt, ...options });
        const queueRes = await queueComfyUIPrompt(wf);
        const images = await pollComfyUIHistory(queueRes.promptId);
        if (images?.[0]?.url) return images[0].url;
      }
    } catch {}

    // 2. Universal BYOK Image Generation (OpenAI / DALL-E / Custom Image API)
    const apiKey = this.getKey('byok') || this.getKey('openai') || this.getKey('gemini');
    if (!apiKey) {
      throw new Error('No image generation service available. Start local ComfyUI or provide a BYOK API key in Settings.');
    }

    const { generateBYOKImage } = await import('../../services/mediaFoundryService.js');
    return generateBYOKImage({
      prompt,
      apiKey,
      endpointUrl: options.endpointUrl || 'https://api.openai.com/v1/images/generations',
      model: options.model || 'dall-e-3',
      size: options.size || '1024x1024'
    });
  }

  // ─── Cache Management ──────────────────────────────────────────────────────

  async _loadCacheFromDB() {
    try {
      const items = await db.documents.where('type').equals('ai_cache').limit(50).toArray();
      for (const item of items) {
        if (item.hash && item.content) {
          this._cache.set(item.hash, { text: item.content, ts: item.updated_at || Date.now() });
        }
      }
    } catch {
      // non-critical
    }
  }
}

export default AISubsystem;
