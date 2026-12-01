// channelDispatcher.js — Encrypted Channel Dispatcher & Approval Gate for the Tri-AI Agency.
// Sovereign Native channels execute locally over NovAura P2P Mesh / Mail / Social / Commerce / Scoped IPC;
// External Live APIs encrypt credentials inside CredentialEnclave (AES-256-GCM), scrub tokens/webhooks
// from previews/logs/errors, enforce Air-Gap Lock + pause + hourly/spend caps, and dispatch via Tauri.

import { credentialEnclave } from '../credentialEnclaveService.js';
import { getSecurityPolicy, scanAndRedactOutboundSecrets } from '../security/complianceService.js';
import { kernel } from '../../kernel/NovaKernel.js';
import { interAppSecurityBroker } from '../../kernel/InterAppSecurityBroker.js';
import {
  broadcastMeshPacket,
  createPost,
  dispatchMeshToast,
  getLocalIdentity,
  getPhysicalMeshStatus,
  sendDirectMeshPacket,
  sendMail,
} from '../sovereignMesh.js';
import {
  listStores,
  publishStoreToNovaMesh,
  saveCampaign,
} from '../commerce/commerceStoreService.js';
import {
  AUTONOMY_MODES,
  getAgencyConfig,
  getApprovals,
  getBots,
  getChannelsConfig,
  getHourlyActionCount,
  getTodaySpendCents,
  hasIdempotencyKey,
  markIdempotencyKey,
  recordActionTimestamp,
  recordSpendCents,
  resolveApproval,
  saveApproval,
  upsertChannelConfig,
} from './agencyStore.js';
import { resolveCustomerCareApprovalAction } from './customerCareEngine.js';

const ENCLAVE_PREFIX = 'agency_chan_';
const VALID_MODES = new Set(Object.values(AUTONOMY_MODES));
const SECRET_KEY_RE = /token|secret|api[_-]?key|password|passwd|credential|webhookurl|authorization|bearer|private/i;
const _inFlightApprovals = new Set();

const ALLOWED_EXTERNAL_HOSTS = new Set([
  'api.x.com',
  'api.twitter.com',
  'discord.com',
  'hooks.slack.com',
  'slack.com',
  'api.telegram.org',
  'api.resend.com',
  'api.sendgrid.com',
  'api.github.com',
  'graph.facebook.com',
  'oauth.reddit.com',
  'api.linkedin.com',
  'api.stripe.com',
]);

const EXTRA_SCRUB_PATTERNS = [
  { re: /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_.-]+/gi, replacement: '[REDACTED:DISCORD_WEBHOOK]' },
  { re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/gi, replacement: '[REDACTED:SLACK_WEBHOOK]' },
  { re: /\/bot\d+:[A-Za-z0-9_-]{10,}/gi, replacement: '/bot[REDACTED:TELEGRAM_TOKEN]' },
  { re: /\bBearer\s+[^\s"',;]{8,}/gi, replacement: 'Bearer [REDACTED:TOKEN]' },
];

export const AGENCY_CHANNEL_CATALOG = Object.freeze([
  // ── Sovereign Native Channels (Air-Gap Permitted) ────────────────────────
  {
    id: 'sovereign_mesh',
    name: 'Sovereign Mesh Broadcast / Direct',
    kind: 'sovereign_native',
    category: 'Sovereign Native',
    requiresCredentials: false,
    authFields: [],
    description: 'Ed25519-signed P2P packet broadcast or direct node delivery across NovAura Mesh.',
  },
  {
    id: 'sovereign_social',
    name: 'NovaSocial Feed & Stories',
    kind: 'sovereign_native',
    category: 'Sovereign Native',
    requiresCredentials: false,
    authFields: [],
    description: 'Publishes cryptographically signed posts directly to decentralized NovaSocial rooms.',
  },
  {
    id: 'sovereign_mail',
    name: 'NovaMail Encrypted P2P Mail',
    kind: 'sovereign_native',
    category: 'Sovereign Native',
    requiresCredentials: false,
    authFields: [],
    description: 'End-to-end X25519 sealed mailbox messages and local operator loopback delivery.',
  },
  {
    id: 'sovereign_commerce_tunnel',
    name: 'Sovereign Commerce & .nova Storefront',
    kind: 'sovereign_native',
    category: 'Sovereign Native',
    requiresCredentials: false,
    authFields: [],
    description: 'Publishes .nova mesh storefronts and logs Commerce Studio campaigns locally.',
  },
  {
    id: 'sovereign_os_app',
    name: 'Sovereign OS Scoped IPC / Toast',
    kind: 'sovereign_native',
    category: 'Sovereign Native',
    requiresCredentials: false,
    authFields: [],
    description: 'Emits capability-brokered OS notifications and inter-app IPC events locally.',
  },

  // ── External Live APIs (Blocked Under Air-Gap Lock) ──────────────────────
  {
    id: 'x_api',
    name: 'X (Twitter) API v2',
    kind: 'external_api',
    category: 'Social & Growth',
    requiresCredentials: true,
    authFields: ['bearerToken', 'apiKey', 'apiSecret', 'accessToken', 'accessSecret'],
    description: 'Posts threads and product announcements to X via authenticated OAuth/Bearer relay.',
  },
  {
    id: 'discord_webhook',
    name: 'Discord Webhook',
    kind: 'external_api',
    category: 'Community',
    requiresCredentials: true,
    authFields: ['webhookUrl'],
    description: 'Delivers formatted launch embeds and release notes to a Discord channel webhook.',
  },
  {
    id: 'slack_webhook',
    name: 'Slack Incoming Webhook',
    kind: 'external_api',
    category: 'Community & Ops',
    requiresCredentials: true,
    authFields: ['webhookUrl'],
    description: 'Posts team alerts, QA verdicts, and campaign summaries to a Slack workspace.',
  },
  {
    id: 'telegram_bot',
    name: 'Telegram Bot API',
    kind: 'external_api',
    category: 'Messaging',
    requiresCredentials: true,
    authFields: ['botToken', 'chatId'],
    description: 'Broadcasts updates and support notifications to a Telegram channel or chat.',
  },
  {
    id: 'resend_email',
    name: 'Resend Transactional Email',
    kind: 'external_api',
    category: 'Email',
    requiresCredentials: true,
    authFields: ['apiKey', 'fromEmail'],
    description: 'Sends outbound transactional and customer care emails via Resend API.',
  },
  {
    id: 'sendgrid_email',
    name: 'SendGrid Email API',
    kind: 'external_api',
    category: 'Email',
    requiresCredentials: true,
    authFields: ['apiKey', 'fromEmail'],
    description: 'Delivers transactional email and campaign announcements through SendGrid.',
  },
  {
    id: 'github_api',
    name: 'GitHub REST API',
    kind: 'external_api',
    category: 'Developer & Releases',
    requiresCredentials: true,
    authFields: ['personalAccessToken', 'owner', 'repo'],
    description: 'Creates issues, comments, or release announcements on a GitHub repository.',
  },
  {
    id: 'meta_graph',
    name: 'Meta Graph API (IG / FB)',
    kind: 'external_api',
    category: 'Social & Ads',
    requiresCredentials: true,
    authFields: ['accessToken', 'pageId'],
    description: 'Publishes verified social updates to connected Facebook Pages or Instagram.',
  },
  {
    id: 'reddit_oauth',
    name: 'Reddit OAuth API',
    kind: 'external_api',
    category: 'Community',
    requiresCredentials: true,
    authFields: ['accessToken', 'subreddit'],
    description: 'Submits community posts and release notes to a target subreddit.',
  },
  {
    id: 'linkedin_api',
    name: 'LinkedIn Share API',
    kind: 'external_api',
    category: 'Professional Network',
    requiresCredentials: true,
    authFields: ['accessToken', 'authorUrn'],
    description: 'Publishes B2B launch updates and product milestones to LinkedIn.',
  },
  {
    id: 'custom_webhook',
    name: 'Custom HTTPS Webhook',
    kind: 'external_api',
    category: 'Custom Integration',
    requiresCredentials: true,
    authFields: ['webhookUrl', 'bearerToken'],
    description: 'Dispatches signed JSON payloads to a user-owned HTTPS automation endpoint.',
  },
]);

export function getChannelCatalogEntry(channelId) {
  return AGENCY_CHANNEL_CATALOG.find(c => c.id === channelId) || null;
}

function isTauriDesktop() {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

function isNumericOrObfuscatedIp(host) {
  if (host.includes('[') || host.includes(']') || host.includes(':')) return true;
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host) || /^0[0-7]+$/.test(host)) return true;
  const labels = host.split('.');
  if (labels.length > 0 && labels.every(lbl => lbl && (/^\d+$/.test(lbl) || /^0x[0-9a-f]+$/i.test(lbl)))) {
    return true;
  }
  return false;
}

function isValidPublicFqdn(host) {
  if (!host || host.length > 253 || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return false;
  }
  const labels = host.split('.');
  if (labels.length < 2) return false;
  for (const lbl of labels) {
    if (!lbl || lbl.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(lbl)) {
      return false;
    }
  }
  const tld = labels[labels.length - 1];
  return tld.length >= 2 && /^[a-z]+$/i.test(tld);
}

function validateSafeExternalHttpsUrl(rawUrl, allowCustomWebhook = false) {
  const s = String(rawUrl || '').trim();
  if (!s) throw new Error('External URL is required.');
  if (!s.startsWith('https://')) {
    throw new Error('External channel URL must start with lowercase https://.');
  }
  if (/[\s"'\\]/.test(s)) {
    throw new Error('External URL contains disallowed whitespace, quotes, or backslashes.');
  }
  const rest = s.slice('https://'.length);
  const authority = rest.split(/[/?#]/)[0] || '';
  if (!authority) throw new Error('External URL is missing a host.');
  if (authority.includes('@')) throw new Error('External URL must not contain userinfo (@).');
  if (authority.includes(':')) throw new Error('External URL must not specify an explicit port (:).');
  if (authority.includes('[') || authority.includes(']')) {
    throw new Error('External URL must not use bracketed IPv6 literals.');
  }

  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error('Invalid webhook/endpoint URL.');
  }
  if (parsed.protocol !== 'https:' || parsed.port !== '' || parsed.username || parsed.password) {
    throw new Error('External URL failed strict HTTPS authority validation.');
  }

  const host = authority.toLowerCase();
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host === 'localhost.localdomain'
    || host === 'local'
    || host.endsWith('.local')
    || host === 'internal'
    || host.endsWith('.internal')
    || host === 'arpa'
    || host.endsWith('.arpa')
  ) {
    throw new Error(`Blocked internal/reserved host "${host}".`);
  }
  if (isNumericOrObfuscatedIp(host)) {
    throw new Error(`Blocked IP literal or obfuscated numeric host "${host}".`);
  }
  if (ALLOWED_EXTERNAL_HOSTS.has(host)) {
    return s;
  }
  if (allowCustomWebhook && isValidPublicFqdn(host)) {
    return s;
  }
  throw new Error(`Channel host "${host}" is not permitted.`);
}

function scrubStringSecrets(str) {
  let out = String(str ?? '');
  const { messages } = scanAndRedactOutboundSecrets([{ role: 'user', content: out }]);
  out = String(messages[0]?.content ?? out);
  for (const { re, replacement } of EXTRA_SCRUB_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, replacement);
  }
  return out;
}

function sanitizePreviewValue(val) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') {
    return scrubStringSecrets(val);
  }
  if (Array.isArray(val)) {
    return val.map(sanitizePreviewValue);
  }
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizePreviewValue(v);
      }
    }
    return out;
  }
  return val;
}

function logSentinel(eventType, severity, payload) {
  try {
    kernel?.sentinel?.logEvent?.(eventType, 'agency_dispatcher', severity, sanitizePreviewValue(payload));
  } catch {
    /* sentinel optional in isolated unit runs */
  }
}

export async function saveChannelCredentials(channelId, credentialsObj) {
  const channel = getChannelCatalogEntry(channelId);
  if (!channel) {
    throw new Error(`Unknown channel "${channelId}".`);
  }
  if (!credentialsObj || typeof credentialsObj !== 'object' || Array.isArray(credentialsObj)) {
    throw new Error('Credentials payload must be a plain object.');
  }
  if (!credentialEnclave.isUnlocked()) {
    throw new Error('Credential Enclave is locked. Unlock with operator passphrase before saving channel secrets.');
  }

  const allowCustom = channelId === 'custom_webhook';
  const cleanCreds = {};
  for (const [k, v] of Object.entries(credentialsObj)) {
    if (v === undefined || v === null) continue;
    const str = String(v).trim();
    if (!str) continue;
    if (/url$/i.test(k)) {
      cleanCreds[k] = validateSafeExternalHttpsUrl(str, allowCustom);
    } else {
      cleanCreds[k] = str;
    }
  }
  if (Object.keys(cleanCreds).length === 0) {
    throw new Error('At least one non-empty credential field is required.');
  }

  await credentialEnclave.storeSecret({
    id: ENCLAVE_PREFIX + channelId,
    type: 'agency_channel',
    label: `${channel.name} Credentials`,
    category: 'agency_channels',
    plaintextPayload: JSON.stringify(cleanCreds),
  });

  await upsertChannelConfig(channelId, {
    configured: true,
    configuredFields: Object.keys(cleanCreds),
    kind: channel.kind,
    name: channel.name,
  });

  logSentinel('agency_channel_credentials_saved', 'info', {
    channelId,
    fields: Object.keys(cleanCreds),
  });

  return getChannelCredentialStatus(channelId);
}

export async function getChannelCredentialStatus(channelId) {
  const channel = getChannelCatalogEntry(channelId);
  if (!channel) {
    return {
      channelId: String(channelId || ''),
      known: false,
      configured: false,
      enclaveUnlocked: credentialEnclave.isUnlocked(),
      requiresCredentials: true,
    };
  }
  const channelsMeta = await getChannelsConfig();
  const meta = channelsMeta[channelId] || {};
  let hasEnclaveRecord = false;
  let updatedAt = meta.updatedAt || null;

  try {
    const records = await credentialEnclave.getSecretRecords();
    const match = records.find(r => r.id === ENCLAVE_PREFIX + channelId);
    if (match) {
      hasEnclaveRecord = true;
      updatedAt = match.updatedAt || updatedAt;
    }
  } catch {
    /* enclave storage unavailable */
  }

  return {
    channelId,
    known: true,
    name: channel.name,
    kind: channel.kind,
    enabled: meta.enabled !== false,
    requiresCredentials: channel.requiresCredentials,
    configured: channel.requiresCredentials ? (hasEnclaveRecord || Boolean(meta.configured)) : true,
    configuredFields: Array.isArray(meta.configuredFields) ? meta.configuredFields : [],
    enclaveUnlocked: credentialEnclave.isUnlocked(),
    updatedAt,
  };
}

export async function deleteChannelCredentials(channelId) {
  const channel = getChannelCatalogEntry(channelId);
  if (!channel) throw new Error(`Unknown channel "${channelId}".`);
  await credentialEnclave.deleteSecret(ENCLAVE_PREFIX + channelId);
  await upsertChannelConfig(channelId, {
    configured: false,
    configuredFields: [],
  });
  logSentinel('agency_channel_credentials_deleted', 'info', { channelId });
  return { channelId, configured: false };
}

async function revealChannelCredentials(channelId) {
  if (!credentialEnclave.isUnlocked()) {
    throw new Error('Credential Enclave is locked. Unlock to dispatch external channel actions.');
  }
  const raw = await credentialEnclave.revealSecret(ENCLAVE_PREFIX + channelId);
  if (typeof raw === 'string') {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('Stored channel credentials are invalid.');
    return parsed;
  }
  if (raw && typeof raw === 'object') return raw;
  throw new Error('Stored channel credentials are missing.');
}

function requireCred(creds, field, channelId) {
  const val = String(creds?.[field] || '').trim();
  if (!val) {
    throw new Error(`Channel "${channelId}" is missing required credential field "${field}".`);
  }
  return val;
}

function buildExternalHttpRequest(channelId, creds, safePayload) {
  const textBody = String(safePayload.text || safePayload.content || safePayload.body || safePayload.message || '').trim();
  const titleText = String(safePayload.title || safePayload.subject || 'Sovereign Agency Update').trim();

  switch (channelId) {
    case 'x_api': {
      const token = String(creds.bearerToken || creds.accessToken || '').trim();
      if (!token) throw new Error('Channel "x_api" requires bearerToken or accessToken.');
      return {
        url: 'https://api.x.com/2/tweets',
        method: 'POST',
        headers: [
          ['Authorization', `Bearer ${token}`],
          ['Content-Type', 'application/json'],
        ],
        body: JSON.stringify({ text: textBody.slice(0, 280) }),
        allowCustomWebhook: false,
      };
    }
    case 'discord_webhook': {
      const url = validateSafeExternalHttpsUrl(requireCred(creds, 'webhookUrl', channelId), false);
      return {
        url,
        method: 'POST',
        headers: [['Content-Type', 'application/json']],
        body: JSON.stringify({
          content: textBody.slice(0, 2000),
          ...(Array.isArray(safePayload.embeds) ? { embeds: safePayload.embeds } : {}),
        }),
        allowCustomWebhook: false,
      };
    }
    case 'slack_webhook': {
      const url = validateSafeExternalHttpsUrl(requireCred(creds, 'webhookUrl', channelId), false);
      return {
        url,
        method: 'POST',
        headers: [['Content-Type', 'application/json']],
        body: JSON.stringify({ text: textBody }),
        allowCustomWebhook: false,
      };
    }
    case 'telegram_bot': {
      const botToken = requireCred(creds, 'botToken', channelId);
      const chatId = requireCred(creds, 'chatId', channelId);
      return {
        url: `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`,
        method: 'POST',
        headers: [['Content-Type', 'application/json']],
        body: JSON.stringify({ chat_id: chatId, text: textBody.slice(0, 4096) }),
        allowCustomWebhook: false,
      };
    }
    case 'resend_email': {
      const apiKey = requireCred(creds, 'apiKey', channelId);
      const fromEmail = requireCred(creds, 'fromEmail', channelId);
      const to = Array.isArray(safePayload.to)
        ? safePayload.to.map(String)
        : [String(safePayload.to || fromEmail)];
      return {
        url: 'https://api.resend.com/emails',
        method: 'POST',
        headers: [
          ['Authorization', `Bearer ${apiKey}`],
          ['Content-Type', 'application/json'],
        ],
        body: JSON.stringify({
          from: fromEmail,
          to,
          subject: titleText,
          text: textBody,
        }),
        allowCustomWebhook: false,
      };
    }
    case 'sendgrid_email': {
      const apiKey = requireCred(creds, 'apiKey', channelId);
      const fromEmail = requireCred(creds, 'fromEmail', channelId);
      const toEmail = String(safePayload.to || fromEmail);
      return {
        url: 'https://api.sendgrid.com/v3/mail/send',
        method: 'POST',
        headers: [
          ['Authorization', `Bearer ${apiKey}`],
          ['Content-Type', 'application/json'],
        ],
        body: JSON.stringify({
          personalizations: [{ to: [{ email: toEmail }] }],
          from: { email: fromEmail },
          subject: titleText,
          content: [{ type: 'text/plain', value: textBody }],
        }),
        allowCustomWebhook: false,
      };
    }
    case 'github_api': {
      const pat = requireCred(creds, 'personalAccessToken', channelId);
      const owner = String(safePayload.owner || creds.owner || '').trim();
      const repo = String(safePayload.repo || creds.repo || '').trim();
      if (!owner || !repo) throw new Error('Channel "github_api" requires owner and repo.');
      return {
        url: `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
        method: 'POST',
        headers: [
          ['Authorization', `Bearer ${pat}`],
          ['Accept', 'application/vnd.github+json'],
          ['User-Agent', 'NovAura-Sovereign-Agency/1.0'],
          ['Content-Type', 'application/json'],
        ],
        body: JSON.stringify({ title: titleText, body: textBody }),
        allowCustomWebhook: false,
      };
    }
    case 'meta_graph': {
      const accessToken = requireCred(creds, 'accessToken', channelId);
      const pageId = requireCred(creds, 'pageId', channelId);
      return {
        url: `https://graph.facebook.com/v20.0/${encodeURIComponent(pageId)}/feed`,
        method: 'POST',
        headers: [
          ['Authorization', `Bearer ${accessToken}`],
          ['Content-Type', 'application/json'],
        ],
        body: JSON.stringify({ message: textBody }),
        allowCustomWebhook: false,
      };
    }
    case 'reddit_oauth': {
      const accessToken = requireCred(creds, 'accessToken', channelId);
      const subreddit = String(safePayload.subreddit || creds.subreddit || '').trim();
      if (!subreddit) throw new Error('Channel "reddit_oauth" requires subreddit.');
      return {
        url: 'https://oauth.reddit.com/api/submit',
        method: 'POST',
        headers: [
          ['Authorization', `Bearer ${accessToken}`],
          ['User-Agent', 'NovAura-Sovereign-Agency/1.0'],
          ['Content-Type', 'application/x-www-form-urlencoded'],
        ],
        body: new URLSearchParams({
          api_type: 'json',
          kind: 'self',
          sr: subreddit,
          title: titleText,
          text: textBody,
        }).toString(),
        allowCustomWebhook: false,
      };
    }
    case 'linkedin_api': {
      const accessToken = requireCred(creds, 'accessToken', channelId);
      const authorUrn = requireCred(creds, 'authorUrn', channelId);
      return {
        url: 'https://api.linkedin.com/v2/ugcPosts',
        method: 'POST',
        headers: [
          ['Authorization', `Bearer ${accessToken}`],
          ['X-Restli-Protocol-Version', '2.0.0'],
          ['Content-Type', 'application/json'],
        ],
        body: JSON.stringify({
          author: authorUrn,
          lifecycleState: 'PUBLISHED',
          specificContent: {
            'com.linkedin.ugc.ShareContent': {
              shareCommentary: { text: textBody },
              shareMediaCategory: 'NONE',
            },
          },
          visibility: { 'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC' },
        }),
        allowCustomWebhook: false,
      };
    }
    case 'custom_webhook': {
      const url = validateSafeExternalHttpsUrl(requireCred(creds, 'webhookUrl', channelId), true);
      const method = String(safePayload.method || 'POST').toUpperCase();
      const headers = [['Content-Type', 'application/json']];
      if (creds.bearerToken) {
        headers.push(['Authorization', `Bearer ${String(creds.bearerToken).trim()}`]);
      }
      return {
        url,
        method,
        headers,
        body: JSON.stringify(safePayload),
        allowCustomWebhook: true,
      };
    }
    default:
      throw new Error(`Unsupported external channel "${channelId}".`);
  }
}

async function executeSovereignNative(channelId, action, safePayload, title, summary) {
  if (channelId === 'sovereign_mesh') {
    if (safePayload.recipientId) {
      const sent = await sendDirectMeshPacket(
        String(safePayload.recipientId),
        safePayload.packetType || 'AGENCY_DIRECT',
        safePayload
      );
      return { ok: Boolean(sent), deliveredTo: safePayload.recipientId, mode: 'sovereign-mesh-direct' };
    }
    const packet = broadcastMeshPacket(safePayload.packetType || 'AGENCY_BROADCAST', {
      action,
      title,
      summary,
      ...safePayload,
    });
    return { ok: true, packetId: packet?.id || null, mode: 'sovereign-mesh-broadcast' };
  }

  if (channelId === 'sovereign_social') {
    const post = createPost({
      title: title || safePayload.title || null,
      content: String(safePayload.content || safePayload.text || summary || title || 'Agency Update'),
      subAura: safePayload.subAura || 'r/general',
      type: safePayload.type || 'wall',
      flair: safePayload.flair || 'Agency',
    });
    return { ok: true, postId: post?.id || null, mode: 'sovereign-social' };
  }

  if (channelId === 'sovereign_mail') {
    const mail = sendMail({
      to: String(safePayload.to || 'self'),
      subject: String(safePayload.subject || title || 'Agency Dispatch'),
      body: String(safePayload.body || safePayload.content || summary || ''),
      threadId: safePayload.threadId || null,
      inReplyTo: safePayload.inReplyTo || null,
    });
    return {
      ok: true,
      mailId: mail?.id || null,
      deliveryStatus: mail?.deliveryStatus || 'queued',
      mode: 'sovereign-mail',
    };
  }

  if (channelId === 'sovereign_commerce_tunnel') {
    const stores = await listStores().catch(() => []);
    const targetStore = safePayload.storeId
      ? stores.find(s => s.id === safePayload.storeId || s.slug === safePayload.storeId)
      : stores[0];
    if (!targetStore) {
      return { ok: false, error: 'No Commerce Studio store found for Sovereign Commerce dispatch.' };
    }
    if (action === 'publish_mesh') {
      const pub = await publishStoreToNovaMesh(targetStore.id);
      return { ok: true, storeId: targetStore.id, meshDomain: pub.store.meshDomain, cid: pub.siteRecord?.cid, mode: 'sovereign-commerce-mesh' };
    }
    const camp = await saveCampaign({
      storeId: targetStore.id,
      channel: safePayload.channel || 'sovereign_agency',
      name: title || safePayload.name || 'Agency Campaign',
      copy: String(safePayload.content || safePayload.body || summary || ''),
      status: 'active',
    });
    return { ok: true, storeId: targetStore.id, campaignId: camp.id, mode: 'sovereign-commerce-campaign' };
  }

  if (channelId === 'sovereign_os_app') {
    const rawEvent = String(safePayload.event || 'agency:notification').trim();
    const safeEvent = rawEvent === 'agency:notification' || rawEvent === 'cybeni:agency_event'
      ? rawEvent
      : 'agency:notification';
    const check = interAppSecurityBroker.checkChannelAccess('cybeni', safeEvent, 'pub');
    if (!check.allowed) {
      return { ok: false, blocked: true, reason: 'broker_denied', error: check.reason };
    }
    const scopedIpc = kernel?.createScopedIPC?.('cybeni');
    if (scopedIpc) {
      scopedIpc.emit(safeEvent, safePayload);
    } else {
      const brokerSafe = interAppSecurityBroker.sanitizePayload(safePayload, false);
      kernel?.ipc?.emit?.(safeEvent, brokerSafe);
    }
    dispatchMeshToast({
      type: safePayload.toastType || 'info',
      title: title || 'Sovereign Agency',
      message: String(safePayload.content || summary || 'Agency action executed.'),
    });
    return { ok: true, event: safeEvent, mode: 'sovereign-os-scoped-ipc' };
  }

  throw new Error(`Unsupported Sovereign Native channel "${channelId}".`);
}

async function executeExternalChannel(channelId, safePayload) {
  let creds;
  try {
    creds = await revealChannelCredentials(channelId);
  } catch (err) {
    return {
      ok: false,
      channelId,
      error: scrubStringSecrets(err?.message || err),
    };
  }

  let req;
  try {
    req = buildExternalHttpRequest(channelId, creds, safePayload);
  } catch (err) {
    return {
      ok: false,
      channelId,
      error: scrubStringSecrets(err?.message || err),
    };
  }

  if (!isTauriDesktop()) {
    return {
      ok: false,
      fallbackMode: 'tauri-desktop-required',
      channelId,
      error: 'External HTTP channel dispatch requires Sovereign Desktop (Tauri) runtime so credentials stay isolated from browser CORS.',
    };
  }

  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const res = await invoke('agency_channel_dispatch', {
      req: {
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: req.body,
        timeoutSecs: 20,
        allowCustomWebhook: Boolean(req.allowCustomWebhook),
      },
    });
    return {
      ok: res?.ok !== false,
      channelId,
      mode: 'tauri-native-dispatch',
      response: sanitizePreviewValue(res),
    };
  } catch (err) {
    const msg = scrubStringSecrets(err?.message || err || 'Native dispatch error');
    const missingCmd = /unknown command|not found|did not find/i.test(msg);
    return {
      ok: false,
      fallbackMode: missingCmd ? 'tauri-command-unavailable' : 'tauri-dispatch-error',
      channelId,
      error: msg,
    };
  }
}

/**
 * Dispatch an agency channel action with fail-closed validation, idempotency dedup,
 * Air-Gap Lock, global pause enforcement, hourly/spend caps, secret scrubbing, and autonomy gating.
 */
export async function dispatchChannelAction({
  channelId,
  action = 'post',
  payload = {},
  title = '',
  summary = '',
  estimatedSpendCents = 0,
  idempotencyKey = '',
  taskId = null,
  botId = null,
  autonomyMode = null,
  forceExecute = false,
  overrideCap = false,
} = {}) {
  const channel = getChannelCatalogEntry(channelId);
  if (!channel) {
    throw new Error(`Unknown channel "${channelId}".`);
  }

  const spend = Number(estimatedSpendCents ?? 0);
  if (!Number.isFinite(spend) || spend < 0) {
    throw new Error(`Invalid estimatedSpendCents "${estimatedSpendCents}". Must be >= 0.`);
  }

  if (idempotencyKey && (await hasIdempotencyKey(String(idempotencyKey)))) {
    return {
      ok: true,
      deduplicated: true,
      skipped: true,
      channelId,
      idempotencyKey,
    };
  }

  const config = await getAgencyConfig();
  const effectiveMode = autonomyMode || config.autonomyMode;
  if (!VALID_MODES.has(effectiveMode)) {
    throw new Error(`Invalid autonomy mode "${effectiveMode}".`);
  }

  const channelsMeta = await getChannelsConfig();
  if (channelsMeta?.[channelId]?.enabled === false) {
    return {
      ok: false,
      blocked: true,
      reason: 'channel_disabled',
      error: `Channel "${channel.name}" is explicitly disabled in agency settings.`,
    };
  }

  if (botId) {
    const bots = await getBots();
    const bot = bots.find(b => b?.id === botId);
    if (bot && Array.isArray(bot.allowedChannels) && bot.allowedChannels.length > 0) {
      if (!bot.allowedChannels.includes(channelId)) {
        logSentinel('agency_bot_channel_blocked', 'warning', { botId, channelId, action });
        return {
          ok: false,
          blocked: true,
          reason: 'bot_channel_forbidden',
          error: `Bot "${bot.name}" is not permitted to dispatch to channel "${channelId}".`,
        };
      }
    }
  }

  const policy = getSecurityPolicy();
  if (policy.airGappedAiOnly && channel.kind === 'external_api') {
    logSentinel('agency_channel_blocked_airgap', 'warning', { channelId, action });
    return {
      ok: false,
      blocked: true,
      reason: 'air_gap_lock',
      error: `Air-Gap Lock active: external channel "${channel.name}" is blocked. Sovereign Native channels remain available.`,
    };
  }

  if (config.paused) {
    return {
      ok: false,
      paused: true,
      blocked: true,
      reason: 'agency_paused',
      error: 'Agency kill switch is paused. Unpause before executing channel actions.',
    };
  }

  const hourlyCount = await getHourlyActionCount();
  if (hourlyCount >= config.hourlyActionCap && !overrideCap) {
    logSentinel('agency_hourly_cap_reached', 'warning', { channelId, hourlyCount, cap: config.hourlyActionCap });
    return {
      ok: false,
      blocked: true,
      reason: 'hourly_action_cap',
      error: `Hourly action cap (${config.hourlyActionCap}) reached.`,
    };
  }

  const todaySpend = await getTodaySpendCents();
  if (spend > 0 && todaySpend + spend > config.dailySpendCapCents) {
    logSentinel('agency_spend_cap_exceeded', 'warning', { channelId, todaySpend, spend, cap: config.dailySpendCapCents });
    return {
      ok: false,
      blocked: true,
      reason: 'daily_spend_cap',
      error: `Daily spend cap (${config.dailySpendCapCents} cents) would be exceeded.`,
    };
  }

  const safePayload = sanitizePreviewValue(payload && typeof payload === 'object' ? payload : { content: String(payload ?? '') });
  const safeTitle = sanitizePreviewValue(String(title || channel.name).slice(0, 160));
  const safeSummary = sanitizePreviewValue(String(summary || safePayload.content || safePayload.body || '').slice(0, 500));

  const requiresApproval = !forceExecute && (
    effectiveMode === AUTONOMY_MODES.SUPERVISED || effectiveMode === AUTONOMY_MODES.STAGED_AUTO
  );

  if (requiresApproval) {
    const approval = await saveApproval({
      channelId,
      channelName: channel.name,
      channelKind: channel.kind,
      action,
      title: safeTitle,
      summary: safeSummary,
      estimatedSpendCents: Math.round(spend),
      taskId,
      botId,
      projectSlug: String(safePayload.projectSlug || ''),
      request: {
        channelId,
        action,
        payload: safePayload,
        title: safeTitle,
        summary: safeSummary,
        estimatedSpendCents: Math.round(spend),
        taskId,
        botId,
      },
    });
    if (idempotencyKey) {
      await markIdempotencyKey(String(idempotencyKey));
    }
    logSentinel('agency_action_staged', 'info', { approvalId: approval.id, channelId, action });
    return {
      ok: true,
      staged: true,
      approvalId: approval.id,
      approval,
    };
  }

  const execRes = channel.kind === 'sovereign_native'
    ? await executeSovereignNative(channelId, action, safePayload, safeTitle, safeSummary)
    : await executeExternalChannel(channelId, safePayload);

  if (execRes.ok) {
    await recordActionTimestamp();
    if (spend > 0) await recordSpendCents(Math.round(spend));
    if (idempotencyKey) await markIdempotencyKey(String(idempotencyKey));
    logSentinel('agency_channel_dispatched', 'info', { channelId, action, mode: execRes.mode });
  } else {
    logSentinel('agency_channel_dispatch_failed', 'warning', {
      channelId,
      action,
      fallbackMode: execRes.fallbackMode || null,
      error: scrubStringSecrets(execRes.error || ''),
    });
  }

  return execRes;
}

export async function approveAndExecuteAction(approvalId, { overrideCap = false } = {}) {
  if (!approvalId) throw new Error('approvalId is required.');
  if (_inFlightApprovals.has(approvalId)) {
    throw new Error(`Approval "${approvalId}" is already executing.`);
  }
  _inFlightApprovals.add(approvalId);
  try {
    const approvals = await getApprovals();
    const record = approvals.find(a => a?.id === approvalId);
    if (!record) throw new Error(`Approval "${approvalId}" not found.`);
    if (record.status !== 'pending') {
      throw new Error(`Approval "${approvalId}" is already ${record.status}.`);
    }

    const req = record.request || {};
    const result = await dispatchChannelAction({
      channelId: req.channelId || record.channelId,
      action: req.action || record.action || 'post',
      payload: req.payload || {},
      title: req.title || record.title || '',
      summary: req.summary || record.summary || '',
      estimatedSpendCents: req.estimatedSpendCents ?? record.estimatedSpendCents ?? 0,
      taskId: req.taskId || record.taskId || null,
      botId: req.botId || record.botId || null,
      forceExecute: true,
      overrideCap: Boolean(overrideCap),
    });

    // Keep approval in 'pending' when temporarily blocked by Air-Gap Lock, pause, or budget/rate caps.
    if (!result.ok && result.blocked) {
      const updatedPending = await saveApproval({
        ...record,
        status: 'pending',
        lastError: scrubStringSecrets(result.error || result.reason || 'Temporarily blocked'),
      });
      return { ok: false, blocked: true, approval: updatedPending, result };
    }

    let careResolution = null;
    if (
      result.ok
      && (req.action === 'customer_care_reply' || record.action === 'customer_care_reply' || req.payload?.kind === 'customer_care_reply')
    ) {
      careResolution = await resolveCustomerCareApprovalAction(record, {
        skipDispatch: true,
        dispatchResult: result,
      });
    }

    const resolved = await resolveApproval(
      approvalId,
      result.ok ? 'approved' : 'failed',
      {
        executionResult: sanitizePreviewValue(result),
        ...(careResolution ? { careResolution: sanitizePreviewValue(careResolution) } : {}),
        ...(result.ok ? { lastError: '' } : { lastError: scrubStringSecrets(result.error || '') }),
      }
    );

    logSentinel('agency_approval_executed', result.ok ? 'info' : 'warning', {
      approvalId,
      channelId: record.channelId,
      ok: result.ok,
    });

    return { ok: result.ok, approval: resolved, result, careResolution };
  } finally {
    _inFlightApprovals.delete(approvalId);
  }
}

export async function rejectApprovalAction(approvalId, reason = '') {
  if (!approvalId) throw new Error('approvalId is required.');
  const approvals = await getApprovals();
  const record = approvals.find(a => a?.id === approvalId);
  if (!record) throw new Error(`Approval "${approvalId}" not found.`);
  if (record.status !== 'pending') {
    throw new Error(`Approval "${approvalId}" is already ${record.status}.`);
  }
  const cleanReason = sanitizePreviewValue(String(reason || 'Rejected by operator').slice(0, 300));
  const resolved = await resolveApproval(approvalId, 'rejected', { rejectionReason: cleanReason });
  logSentinel('agency_approval_rejected', 'info', { approvalId, channelId: record.channelId, reason: cleanReason });
  return { ok: true, approval: resolved };
}

export async function pingChannelConnection(channelId) {
  const channel = getChannelCatalogEntry(channelId);
  if (!channel) {
    throw new Error(`Unknown channel "${channelId}".`);
  }

  if (channel.kind === 'sovereign_native') {
    const identity = getLocalIdentity();
    const meshStatus = await getPhysicalMeshStatus().catch(() => null);
    return {
      ok: true,
      channelId,
      kind: channel.kind,
      online: true,
      identityPresent: Boolean(identity),
      meshPeers: meshStatus?.peerCount ?? 0,
      mode: 'sovereign-native-ready',
    };
  }

  const policy = getSecurityPolicy();
  if (policy.airGappedAiOnly) {
    return {
      ok: false,
      channelId,
      kind: channel.kind,
      blocked: true,
      reason: 'air_gap_lock',
      error: 'Air-Gap Lock is active; external channel connections are disabled.',
    };
  }

  const status = await getChannelCredentialStatus(channelId);
  if (!status.configured) {
    return {
      ok: false,
      channelId,
      kind: channel.kind,
      configured: false,
      error: 'Channel credentials are not configured in Credential Enclave.',
    };
  }

  if (!credentialEnclave.isUnlocked()) {
    return {
      ok: false,
      channelId,
      kind: channel.kind,
      configured: true,
      enclaveUnlocked: false,
      error: 'Credential Enclave is locked; unlock to verify external connection.',
    };
  }

  if (!isTauriDesktop()) {
    return {
      ok: false,
      channelId,
      kind: channel.kind,
      configured: true,
      fallbackMode: 'tauri-desktop-required',
      error: 'Live external connection ping requires Sovereign Desktop (Tauri) runtime.',
    };
  }

  return {
    ok: true,
    channelId,
    kind: channel.kind,
    configured: true,
    enclaveUnlocked: true,
    mode: 'enclave-credentials-ready',
  };
}
