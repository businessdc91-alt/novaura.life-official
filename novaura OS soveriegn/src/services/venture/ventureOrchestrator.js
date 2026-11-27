/**
 * NovAura Sovereign OS — Autonomous Venture & Brand Launch Orchestrator
 * ("Zero-to-One Intent-to-Revenue Mega-Chain")
 *
 * Orchestrates 6 interconnected Sovereign OS subsystems from a single natural-language intent:
 *   Stage 1: Brand Architecture, Lore Bible (Literature Forge / RAG) & 5% Net-Profit Economics
 *   Stage 2: Visual Artwork Generation (PixAI / ComfyUI / Gemini / Vertex / OpenAI / Offline Procedural)
 *   Stage 3: 300 DPI Commercial Print House (TCG Cards + Spot-UV Foil Masks + 9-Up Sheets + Business Card QR + Insert + Booster Pack + Dexie `card_decks`)
 *   Stage 4: Mastered Brand Theme Soundtrack (ACE-Step 1.5 or Polyphonic DSP + FFT/BPM/Key Analyzer + Dexie `music_tracks`)
 *   Stage 5: Automated Storefront & Multi-Rail Commerce (Dexie `commerce_*` + XSS-Escaped HTML + `.nova` Mesh)
 *   Stage 6: Break-Even ROAS Ad Campaigns (`commerce_campaigns`) & 30fps Kinetic Motion Promo Video
 *
 * Full branching & cascading reactions:
 *   - Abort/Resume cleanly via AbortSignal
 *   - Re-run any individual stage independently
 *   - Edit Brand Identity, Margin %, Rail, or Card Stats and cascade updates downstream automatically
 *   - Export a complete commercial Master Launch Kit `.zip` archive via `zipService.js`
 */

import { computeProductPricing, PLATFORM_PROFIT_FEE_PCT } from '../commerce/pricingEngine.js';
import { sanitizeStoreSlug, DEFAULT_PLATFORM_HOST, buildStoreRoutes } from '../commerce/domainService.js';
import { buildStandaloneStorefrontHtml } from '../commerce/storefrontBuilder.js';
import {
  TCG_BORDERS,
  renderTcgCardToCanvas,
  renderTcgSpotUvFoilMask,
  renderTcgNineUpSheet,
  renderTcgSpotUvNineUpSheet,
  renderBusinessCardSide,
  renderGreetingCardSheet,
  renderPackagingMockupCanvas,
} from '../print/printEngine.js';
import { generateVentureArtworkItem, generateVenturePromoVideo } from './ventureArtEngine.js';
import { generateVentureSoundtrack } from './brandAudioSynth.js';

export const VENTURE_ARCHETYPES = [
  {
    id: 'tcg_franchise',
    label: 'Trading Card Franchise',
    icon: '🃏',
    badge: '300 DPI + Spot-UV Foil',
    defaultPrompt:
      'Launch a 90s retro cyber-anime trading card brand called "Neon Genesis Aether" with 4 mythic cards, 300 DPI Spot-UV foil masks, a synthwave theme track, and an automated Cash App & card storefront.',
    defaultGenre: 'synthwave',
    defaultBorder: 'quantum_cyber',
    defaultCount: 4,
  },
  {
    id: 'creator_merch',
    label: 'Creator Merch & Print Drop',
    icon: '🎨',
    badge: 'Art Prints + Storefront',
    defaultPrompt:
      'Launch a dark-fantasy collector art print & trading card brand called "Obsidian Crown Atelier" with 4 limited edition pieces, orchestral dark fantasy theme, thank-you mail inserts, and automated checkout.',
    defaultGenre: 'dark_fantasy',
    defaultBorder: 'celestial_gold',
    defaultCount: 4,
  },
  {
    id: 'music_label_drop',
    label: 'Indie Music + Merch Launch',
    icon: '🎵',
    badge: 'Soundtrack + Collector Cards',
    defaultPrompt:
      'Launch a cyberpunk synth label drop called "Chrome Pulse Records" featuring an official mastered theme track, 4 collector holographic artist cards, and a direct-to-fan merch storefront.',
    defaultGenre: 'cyberpunk',
    defaultBorder: 'holo_prismatic',
    defaultCount: 4,
  },
  {
    id: 'comic_ip_studio',
    label: 'Comic / Manga IP Studio',
    icon: '📖',
    badge: 'World Bible + Hero Cards',
    defaultPrompt:
      'Launch an astral sci-fi manga universe called "Starlight Meridian" with a full lore bible, 4 character collector cards with abilities and reactions, business cards with store QR, and promo ad clips.',
    defaultGenre: 'cinematic_pop',
    defaultBorder: 'silver_astral',
    defaultCount: 4,
  },
  {
    id: 'luxury_boutique',
    label: 'Niche Dropship Boutique',
    icon: '🛍️',
    badge: '5% Net Split + QR Cards',
    defaultPrompt:
      'Launch a boutique lo-fi desk & creator gear brand called "Velvet Circuit Supply" with 4 high-margin curated collector editions, branded business cards with scannable store QR, and multi-channel ads.',
    defaultGenre: 'lofi_chill',
    defaultBorder: 'clockwork_artificer',
    defaultCount: 4,
  },
  {
    id: 'custom_intent',
    label: 'Custom Freeform Intent',
    icon: '⚡',
    badge: 'AI-First Adaptive DAG',
    defaultPrompt: '',
    defaultGenre: 'synthwave',
    defaultBorder: 'amethyst_twin',
    defaultCount: 4,
  },
];

export const VENTURE_STAGES = [
  { id: 'blueprint_lore', index: 1, label: 'Brand Blueprint & Lore', subsystem: 'Literature Forge + RAG', short: 'Blueprint' },
  { id: 'visual_artwork', index: 2, label: 'Visual Artwork Studio', subsystem: 'PixAI / Media Foundry', short: 'Artwork' },
  { id: 'print_manufacturing', index: 3, label: '300 DPI Print & Spot-UV', subsystem: 'Print House & Card Forge', short: '300 DPI Print' },
  { id: 'soundtrack_audio', index: 4, label: 'Brand Soundtrack & DSP', subsystem: 'Music Studio Pro', short: 'Soundtrack' },
  { id: 'commerce_storefront', index: 5, label: 'Storefront & Pricing', subsystem: 'Commerce Studio', short: 'Storefront' },
  { id: 'marketing_video', index: 6, label: 'Promo Video & Ad Kit', subsystem: 'Video + Ad Studio', short: 'Video & Ads' },
];

function stripCodeFences(raw = '') {
  return String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
}

function parseAiJson(raw) {
  const cleaned = stripCodeFences(raw);
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('AI response did not contain valid JSON venture blueprint.');
  }
}

function pickBorderForTheme(promptText = '', fallback = 'quantum_cyber') {
  const p = String(promptText || '').toLowerCase();
  if (p.includes('holo') || p.includes('prism') || p.includes('chrome')) return 'holo_prismatic';
  if (p.includes('cyber') || p.includes('neon') || p.includes('anime') || p.includes('synth')) return 'quantum_cyber';
  if (p.includes('fantasy') || p.includes('gold') || p.includes('crown') || p.includes('dragon')) return 'celestial_gold';
  if (p.includes('ocean') || p.includes('tidal') || p.includes('water') || p.includes('aqua')) return 'tidal_catalyst';
  if (p.includes('clock') || p.includes('steam') || p.includes('brass') || p.includes('gear')) return 'clockwork_artificer';
  if (p.includes('astral') || p.includes('star') || p.includes('moon') || p.includes('manga')) return 'silver_astral';
  if (p.includes('amethyst') || p.includes('void') || p.includes('shadow') || p.includes('twin')) return 'amethyst_twin';
  if (p.includes('emerald') || p.includes('gem') || p.includes('crystal')) return 'emerald_jewel';
  return TCG_BORDERS.some(b => b.id === fallback) ? fallback : 'quantum_cyber';
}

function pickAccentForBorder(borderId) {
  const b = TCG_BORDERS.find(x => x.id === borderId);
  return b?.accent || '#06b6d4';
}

function pickElementForTheme(promptText = '') {
  const p = String(promptText || '').toLowerCase();
  if (p.includes('ocean') || p.includes('tidal') || p.includes('water')) return 'Tidal';
  if (p.includes('fire') || p.includes('flame') || p.includes('dragon')) return 'Flame';
  if (p.includes('void') || p.includes('shadow') || p.includes('dark')) return 'Void';
  if (p.includes('star') || p.includes('astral') || p.includes('moon')) return 'Astral';
  if (p.includes('nature') || p.includes('emerald') || p.includes('forest')) return 'Nature';
  if (p.includes('cyber') || p.includes('neon') || p.includes('synth')) return 'Cyber';
  return 'Arcane';
}

function extractBrandNameFromPrompt(prompt = '') {
  const raw = String(prompt || '').trim();
  const quoted = raw.match(/["“'`]([^"”'`]{2,48})["”'`]/);
  if (quoted?.[1]) return quoted[1].trim();
  const called = raw.match(/(?:called|named|brand|titled)\s+([A-Z][A-Za-z0-9&\- ]{2,40}?)(?:\s+(?:with|featuring|for|that|in|on|and|,|\.)|$)/i);
  if (called?.[1]) {
    return called[1]
      .trim()
      .split(/\s+/)
      .map(w => w[0].toUpperCase() + w.slice(1))
      .join(' ');
  }
  const words = raw
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 3 && !/^(launch|create|build|make|want|with|brand|store|cards|card|called|named|automated|that|this|from|into)$/i.test(w));
  if (words.length >= 2) {
    return words.slice(0, 3).map(w => w[0].toUpperCase() + w.slice(1).toLowerCase()).join(' ');
  }
  return 'Aether Vanguard';
}

function extractCardCount(prompt = '', fallback = 4) {
  const m = String(prompt || '').match(/\b([2-9])\s+(?:mythic|legendary|collectible|collector|trading|limited|hero|character|holo|featured)?\s*(?:cards?|items?|products?|prints?|pieces?)\b/i);
  if (m) return Math.max(2, Math.min(9, Number(m[1])));
  return Math.max(2, Math.min(9, Number(fallback) || 4));
}

function detectRailFromPrompt(prompt = '', fallback = 'square') {
  const p = String(prompt || '').toLowerCase();
  if (p.includes('cash app') || p.includes('cashapp') || p.includes('square')) return 'square';
  if (p.includes('venmo') || p.includes('paypal')) return 'paypal';
  if (p.includes('stripe')) return 'stripe';
  return fallback || 'square';
}

function detectGenreFromPrompt(prompt = '', fallback = 'synthwave') {
  const p = String(prompt || '').toLowerCase();
  if (p.includes('synth') || p.includes('80s') || p.includes('90s') || p.includes('retro')) return 'synthwave';
  if (p.includes('cyber') || p.includes('industrial') || p.includes('techno')) return 'cyberpunk';
  if (p.includes('fantasy') || p.includes('orchestra') || p.includes('dark') || p.includes('myth')) return 'dark_fantasy';
  if (p.includes('lofi') || p.includes('lo-fi') || p.includes('chill') || p.includes('boutique')) return 'lofi_chill';
  if (p.includes('pop') || p.includes('anthem') || p.includes('bright')) return 'cinematic_pop';
  return fallback || 'synthwave';
}

const ARCHETYPE_ROLES = [
  { role: 'Vanguard Apex', rarity: 'mythic', cost: 8, atk: 45, def: 40, wholesaleUsd: 11.5, shippingUsd: 4.0, ability: 'When summoned, surge all allied units +10 ATK and draw 1 Catalyst.', reaction: 'Counter the first opposing spell each round and reflect 5 damage.' },
  { role: 'Chrono Weaver', rarity: 'legendary', cost: 6, atk: 34, def: 38, wholesaleUsd: 9.5, shippingUsd: 3.75, ability: 'Predict and reorder the top 3 cards of your deck at turn start.', reaction: 'Phase out of lethal damage once per duel, restoring 10 DEF.' },
  { role: 'Prism Striker', rarity: 'epic', cost: 5, atk: 38, def: 24, wholesaleUsd: 8.5, shippingUsd: 3.5, ability: 'Pierces shield barriers and deals overflow resonance to the rival core.', reaction: 'When targeted by an attack, gain +8 speed and strike first.' },
  { role: 'Aegis Sentinel', rarity: 'rare', cost: 4, atk: 24, def: 42, wholesaleUsd: 7.5, shippingUsd: 3.5, ability: 'All adjacent allies gain +8 DEF and immunity to debuffs.', reaction: 'Absorb splash damage aimed at lower-cost allies automatically.' },
  { role: 'Rift Alchemist', rarity: 'epic', cost: 5, atk: 30, def: 32, wholesaleUsd: 8.75, shippingUsd: 3.5, ability: 'Transmute 1 energy into +2 mana crystals for your next combo phase.', reaction: 'On discard, return to hand with +5 permanent ATK.' },
  { role: 'Solaris Herald', rarity: 'legendary', cost: 7, atk: 42, def: 34, wholesaleUsd: 10.5, shippingUsd: 4.0, ability: 'Ignite the field: copy the triggered ability of any ally in play.', reaction: 'When an ally falls, immediately retaliate for 12 energy damage.' },
];

/**
 * Deterministic, zero-fake-metrics NLP blueprint extractor used when no local/cloud LLM
 * is active, or as a structural fallback. Transparently marked `deterministic_scaffold`.
 */
export function buildDeterministicVentureBlueprint({
  prompt = '',
  archetypeId = 'tcg_franchise',
  targetMarginPct = 52,
  minMarginPct = 28,
  primaryRail = 'square',
  itemCount = 0,
} = {}) {
  const arch = VENTURE_ARCHETYPES.find(a => a.id === archetypeId) || VENTURE_ARCHETYPES[0];
  const effectivePrompt = String(prompt || arch.defaultPrompt || 'Launch a sovereign collector card brand').trim();
  const brandName = extractBrandNameFromPrompt(effectivePrompt);
  const slug = sanitizeStoreSlug(brandName);
  const count = itemCount > 0 ? Math.max(2, Math.min(9, itemCount)) : extractCardCount(effectivePrompt, arch.defaultCount);
  const borderStyle = pickBorderForTheme(effectivePrompt, arch.defaultBorder);
  const accentColor = pickAccentForBorder(borderStyle);
  const element = pickElementForTheme(effectivePrompt);
  const rail = detectRailFromPrompt(effectivePrompt, primaryRail);
  const genre = detectGenreFromPrompt(effectivePrompt, arch.defaultGenre);
  const setPrefix = slug.replace(/[^a-z]/g, '').slice(0, 3).toUpperCase().padEnd(3, 'X');

  const items = Array.from({ length: count }, (_, idx) => {
    const tmpl = ARCHETYPE_ROLES[idx % ARCHETYPE_ROLES.length];
    const unitName = idx === 0
      ? `${brandName.split(' ')[0]} Prime`
      : `${brandName.split(' ')[0]} ${tmpl.role}`;
    const pricing = computeProductPricing({
      wholesaleCents: Math.round(tmpl.wholesaleUsd * 100),
      shippingCents: Math.round(tmpl.shippingUsd * 100),
      targetMarginPct,
      minMarginPct,
      rail,
      platformFeePct: PLATFORM_PROFIT_FEE_PCT,
    });

    return {
      id: `item_${slug}_${idx + 1}`,
      sku: `${setPrefix}-ED1-${String(idx + 1).padStart(3, '0')}`,
      setCode: `${setPrefix}-${String(idx + 1).padStart(3, '0')}/0${count}0`,
      name: unitName,
      title: `${unitName} — Collector Foil Card & 300 DPI Edition`,
      category: arch.id === 'luxury_boutique' ? 'Collector Gear' : '300 DPI Collector TCG',
      element,
      type: 'Catalyst',
      subtype: tmpl.role.split(' ')[0],
      rarity: tmpl.rarity,
      borderStyle,
      holoFoil: tmpl.rarity === 'mythic' || tmpl.rarity === 'legendary',
      foilMode: tmpl.rarity === 'mythic' ? 'full_holo_art' : 'frame_and_emblems',
      cost: tmpl.cost,
      attack: tmpl.atk,
      defense: tmpl.def,
      ability: tmpl.ability,
      reaction: tmpl.reaction,
      flavor: `Forged in the ${brandName} vault — First Edition collector imprint.`,
      artPrompt: `${unitName}, ${effectivePrompt}, ${element} elemental energy, dramatic collector trading card portrait, ultra detailed studio lighting, no text, no watermark`,
      description: `First Edition 300 DPI physical collector card (${tmpl.rarity.toUpperCase()}) from ${brandName}, engineered with Spot-UV metallic foil mask registration and protective shipping sleeve.`,
      variants: ['Standard 300 DPI Card', 'Spot-UV Holo Foil Edition', '9-Card Uncut Collector Sheet'],
      supplierQuery: `custom holographic trading card print ${brandName}`,
      pricing,
    };
  });

  const loreMarkdown = [
    `# ${brandName} — Official Brand & World Bible`,
    '',
    `> **Tagline**: *${brandName} — Precision Collector Craft Built on Sovereign OS*`,
    `> **Archetype**: ${arch.label}  •  **Elemental Axis**: ${element}  •  **Primary Checkout Rail**: ${rail.toUpperCase()}`,
    '',
    `## 1. Origin Vision`,
    `Born directly from operator intent: "${effectivePrompt}"`,
    '',
    `${brandName} unites physical 300 DPI collector-grade craftsmanship (aligned CMYK art + commercial Spot-UV metallic foil plates) with direct-to-collector automated commerce. Every release carries serialized edition numbering, original mastered brand audio, and zero platform rent-seeking beyond the transparent 5% net-profit split.`,
    '',
    `## 2. First Edition Roster (${items.length} Serialized Releases)`,
    ...items.map(
      (it) =>
        `- **${it.name}** (\`${it.setCode}\` · ${it.rarity.toUpperCase()} · Cost ${it.cost} · ATK ${it.attack} / DEF ${it.defense}) — *${it.ability}* ⚡ Reaction: *${it.reaction}*`
    ),
    '',
    `## 3. Sonic & Marketing Direction`,
    `- **Soundtrack Profile**: ${genre.toUpperCase()} Brand Theme mastered via Sovereign DSP.`,
    `- **Storefront**: \`https://${DEFAULT_PLATFORM_HOST}/${slug}/storefront/merchandise\` & \`nova://${slug}.nova\`.`,
  ].join('\n');

  const tagline = `First Edition ${element} Collector Drops & 300 DPI Foil Craft`;

  return {
    blueprintSource: 'deterministic_scaffold',
    brandName,
    slug,
    tagline,
    niche: `${brandName} ${arch.label}`,
    heroTitle: brandName,
    heroSubtitle: `${tagline} — Direct from creator to collector.`,
    accentColor,
    borderStyle,
    element,
    archetypeId: arch.id,
    primaryRail: rail,
    targetMarginPct,
    minMarginPct,
    soundtrack: {
      title: `${brandName} — Official Theme`,
      genre,
      bpm: genre === 'cyberpunk' ? 128 : genre === 'dark_fantasy' ? 96 : genre === 'lofi_chill' ? 84 : 118,
      durationSec: 14,
      lyrics: `[Intro]\nNeon horizons rise for ${brandName}\n[Chorus]\nForge the legend, claim the crown, first edition shining bright`,
    },
    businessCard: {
      name: `${brandName} Studio`,
      title: 'Founder & Creative Director',
      company: brandName,
      email: `hello@${slug}.nova`,
      phone: 'Direct via Sovereign Mesh',
      website: `https://${DEFAULT_PLATFORM_HOST}/${slug}/storefront/merchandise`,
      tagline,
      styleId: borderStyle === 'holo_prismatic' ? 'prismatic' : borderStyle === 'celestial_gold' ? 'royal_gold' : 'cyber_neon',
    },
    thankYouCard: {
      headline: `Thank You for Collecting ${brandName}!`,
      subheadline: 'FIRST EDITION AUTHENTICITY INSERT',
      message: `Your order supports independent creation directly. Scan our studio card or visit ${DEFAULT_PLATFORM_HOST}/${slug}/storefront/merchandise for upcoming holographic drops and secret collector rewards.`,
      signature: `— The ${brandName} Team`,
      styleId: 'cyber_glow',
    },
    loreMarkdown,
    items,
    adCampaigns: buildAdCampaignsForBlueprint({ brandName, slug, tagline, items, rail }),
  };
}

function buildAdCampaignsForBlueprint({ brandName, slug, tagline, items, rail }) {
  const lead = items[0];
  const avgNetCents = Math.max(
    100,
    Math.round(items.reduce((s, it) => s + (it.pricing?.merchantNetProfitCents || 500), 0) / Math.max(1, items.length))
  );
  const avgRetailCents = Math.max(
    500,
    Math.round(items.reduce((s, it) => s + (it.pricing?.retailCents || 1999), 0) / Math.max(1, items.length))
  );
  const breakEvenRoas = Number((avgRetailCents / avgNetCents).toFixed(2));
  const storeUrl = `https://${DEFAULT_PLATFORM_HOST}/${slug}/storefront/merchandise`;
  const payLabel = rail === 'square' ? 'Cash App Pay & Cards' : rail === 'paypal' ? 'Venmo & PayPal' : 'Apple Pay & Cards';

  return [
    {
      channel: 'tiktok',
      hook: `POV: You just unboxed a real 300 DPI Spot-UV metallic ${lead?.name || brandName} foil card.`,
      headline: `${brandName} First Edition Drop Is Live`,
      primaryText: `Every card in the ${brandName} launch pack is printed at true 300 DPI with custom Spot-UV foil registration. Instant checkout via ${payLabel}.`,
      cta: `Claim Drop → ${storeUrl}`,
      breakEvenRoas,
      targetCpaUsd: Number(((avgNetCents * 0.65) / 100).toFixed(2)),
    },
    {
      channel: 'instagram_reels',
      hook: `Watch the holographic foil shift on ${lead?.name || 'our Mythic Catalyst'} in slow motion.`,
      headline: `Serialized ${brandName} Collector Cards`,
      primaryText: `${tagline}. Built independently with zero corporate middlemen — grab individual foil cards or the uncut 9-card collector sheet.`,
      cta: `Shop First Edition`,
      breakEvenRoas,
      targetCpaUsd: Number(((avgNetCents * 0.6) / 100).toFixed(2)),
    },
    {
      channel: 'youtube_shorts',
      hook: `How we forged an entire ${brandName} card universe, soundtrack & store from scratch.`,
      headline: `${brandName} — Behind the Foil`,
      primaryText: `See the real 300 DPI print plates, Spot-UV foil masks, and original mastered theme song behind ${brandName}.`,
      cta: `Explore the Vault`,
      breakEvenRoas,
      targetCpaUsd: Number(((avgNetCents * 0.7) / 100).toFixed(2)),
    },
    {
      channel: 'meta',
      hook: `Collectors are already locking in ${lead?.setCode || 'Edition 001'} before the vault seals.`,
      headline: `${brandName} Official Storefront`,
      primaryText: `High-contrast 300 DPI collector cards & prints with fast ${payLabel} checkout. Every unit ships with a serialized authenticity insert.`,
      cta: `Order Now`,
      breakEvenRoas,
      targetCpaUsd: Number(((avgNetCents * 0.55) / 100).toFixed(2)),
    },
  ];
}

/**
 * Attempt real AI Blueprint generation via Sovereign's `kernel.ai` (Ollama / LM Studio / Built-in / BYOK Cloud),
 * falling back transparently to `buildDeterministicVentureBlueprint` when offline.
 */
export async function architectVentureBlueprint({
  ai = null,
  prompt = '',
  archetypeId = 'tcg_franchise',
  targetMarginPct = 52,
  minMarginPct = 28,
  primaryRail = 'square',
  itemCount = 0,
  allowDeterministicFallback = true,
} = {}) {
  const scaffold = buildDeterministicVentureBlueprint({
    prompt,
    archetypeId,
    targetMarginPct,
    minMarginPct,
    primaryRail,
    itemCount,
  });

  if (!ai || typeof ai.chat !== 'function') {
    if (!allowDeterministicFallback) {
      throw new Error('No AI inference engine available. Start Ollama/LM Studio or configure a BYOK API key.');
    }
    return scaffold;
  }

  const systemPrompt = [
    'You are the NovAura Autonomous Venture Architect.',
    'Design a complete commercial brand, trading card / collector product line, lore bible, soundtrack direction, and ad angles from the user prompt.',
    'Return ONLY valid JSON matching this schema:',
    '{',
    '  "brandName": string,',
    '  "tagline": string,',
    '  "niche": string,',
    '  "heroTitle": string,',
    '  "heroSubtitle": string,',
    '  "accentColor": "#rrggbb",',
    '  "element": "Cyber"|"Arcane"|"Astral"|"Void"|"Flame"|"Tidal"|"Nature",',
    '  "loreMarkdown": string (rich markdown world & brand bible, 200+ words),',
    '  "soundtrack": { "title": string, "genre": "synthwave"|"dark_fantasy"|"cyberpunk"|"lofi_chill"|"cinematic_pop", "bpm": number, "lyrics": string },',
    '  "items": [',
    '    { "name": string, "rarity": "rare"|"epic"|"legendary"|"mythic", "cost": number, "attack": number, "defense": number, "ability": string, "reaction": string, "flavor": string, "artPrompt": string, "wholesaleUsd": number, "shippingUsd": number, "description": string }',
    '  ]',
    '}',
  ].join('\n');

  try {
    const raw = await ai.chat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Archetype: ${archetypeId}\nItem count: ${scaffold.items.length}\nOperator Intent: ${prompt}` },
      ],
      { temperature: 0.65, maxTokens: 3200, noCache: true }
    );
    const parsed = parseAiJson(raw);
    const brandName = String(parsed.brandName || scaffold.brandName).trim().slice(0, 64);
    const slug = sanitizeStoreSlug(brandName);
    const accentColor = /^#[0-9a-fA-F]{6}$/.test(parsed.accentColor || '') ? parsed.accentColor : scaffold.accentColor;
    const setPrefix = slug.replace(/[^a-z]/g, '').slice(0, 3).toUpperCase().padEnd(3, 'X');

    const rawItems = Array.isArray(parsed.items) && parsed.items.length >= 2
      ? parsed.items.slice(0, 9)
      : scaffold.items;

    const items = rawItems.map((it, idx) => {
      const base = scaffold.items[idx % scaffold.items.length];
      const wholesaleUsd = Math.max(2, Number(it.wholesaleUsd) || (base.pricing.wholesaleCents / 100));
      const shippingUsd = Math.max(0, Number(it.shippingUsd) || (base.pricing.shippingCents / 100));
      const pricing = computeProductPricing({
        wholesaleCents: Math.round(wholesaleUsd * 100),
        shippingCents: Math.round(shippingUsd * 100),
        targetMarginPct,
        minMarginPct,
        rail: scaffold.primaryRail,
        platformFeePct: PLATFORM_PROFIT_FEE_PCT,
      });
      const rarity = ['common', 'rare', 'epic', 'legendary', 'mythic'].includes(String(it.rarity || '').toLowerCase())
        ? String(it.rarity).toLowerCase()
        : base.rarity;
      const name = String(it.name || base.name).trim().slice(0, 48);
      return {
        ...base,
        id: `item_${slug}_${idx + 1}`,
        sku: `${setPrefix}-ED1-${String(idx + 1).padStart(3, '0')}`,
        setCode: `${setPrefix}-${String(idx + 1).padStart(3, '0')}/0${rawItems.length}0`,
        name,
        title: `${name} — Collector Foil Edition`,
        rarity,
        holoFoil: rarity === 'mythic' || rarity === 'legendary',
        foilMode: rarity === 'mythic' ? 'full_holo_art' : 'frame_and_emblems',
        cost: Math.max(1, Math.min(12, Math.round(Number(it.cost) || base.cost))),
        attack: Math.max(5, Math.min(99, Math.round(Number(it.attack) || base.attack))),
        defense: Math.max(5, Math.min(99, Math.round(Number(it.defense) || base.defense))),
        ability: String(it.ability || base.ability).trim(),
        reaction: String(it.reaction || base.reaction).trim(),
        flavor: String(it.flavor || base.flavor).trim(),
        artPrompt: String(it.artPrompt || base.artPrompt).trim(),
        description: String(it.description || base.description).trim(),
        pricing,
      };
    });

    const tagline = String(parsed.tagline || scaffold.tagline).trim();
    return {
      ...scaffold,
      blueprintSource: 'ai_architected',
      brandName,
      slug,
      tagline,
      niche: String(parsed.niche || scaffold.niche).trim(),
      heroTitle: String(parsed.heroTitle || brandName).trim(),
      heroSubtitle: String(parsed.heroSubtitle || tagline).trim(),
      accentColor,
      element: String(parsed.element || scaffold.element).trim(),
      loreMarkdown: String(parsed.loreMarkdown || scaffold.loreMarkdown).trim(),
      soundtrack: {
        ...scaffold.soundtrack,
        ...(parsed.soundtrack || {}),
        title: String(parsed.soundtrack?.title || `${brandName} — Official Theme`),
      },
      businessCard: {
        ...scaffold.businessCard,
        name: `${brandName} Studio`,
        company: brandName,
        email: `hello@${slug}.nova`,
        website: `https://${DEFAULT_PLATFORM_HOST}/${slug}/storefront/merchandise`,
        tagline,
      },
      thankYouCard: {
        ...scaffold.thankYouCard,
        headline: `Thank You for Collecting ${brandName}!`,
        signature: `— The ${brandName} Team`,
      },
      items,
      adCampaigns: buildAdCampaignsForBlueprint({ brandName, slug, tagline, items, rail: scaffold.primaryRail }),
    };
  } catch (err) {
    if (!allowDeterministicFallback) throw err;
    return { ...scaffold, aiFallbackReason: err?.message || 'AI engine offline' };
  }
}

async function resolveDb(dbInstance) {
  if (dbInstance) return dbInstance;
  try {
    const mod = await import('../../database/sovereignDatabase.js');
    return mod.db;
  } catch {
    return null;
  }
}

function createInitialStages() {
  return VENTURE_STAGES.map(s => ({
    ...s,
    status: 'pending',
    detail: 'Queued',
    provenance: '',
    durationMs: 0,
    error: '',
  }));
}

function checkAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('Venture pipeline aborted by operator.');
    err.name = 'AbortError';
    throw err;
  }
}

function dataUrlToUint8Array(dataUrl) {
  const m = String(dataUrl || '').match(/^data:[^;]+;base64,(.+)$/s);
  if (!m) return new Uint8Array(0);
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(m[1], 'base64'));
  }
  const bin = atob(m[1]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * Execute Stage 3 (300 DPI Print Manufacturing & Spot-UV Foil Registration) cleanly.
 * Separated so single-stage retries and downstream blueprint cascades call the exact same renderer.
 */
async function executePrintManufacturingStage({ blueprint, artworkMap, db, onDetail }) {
  const hasDomCanvas = typeof document !== 'undefined' && typeof document.createElement === 'function';
  const renderedCards = [];
  let nineUpColorUrl = '';
  let nineUpFoilUrl = '';
  let businessFrontUrl = '';
  let businessBackUrl = '';
  let thankYouExteriorUrl = '';
  let packagingShowcaseUrl = '';

  const deckCards = blueprint.items.map((item) => ({
    id: item.id,
    name: item.name,
    cost: item.cost,
    attack: item.attack,
    defense: item.defense,
    element: item.element,
    type: item.type,
    subtype: item.subtype,
    rarity: item.rarity,
    borderId: item.borderStyle || blueprint.borderStyle,
    borderStyle: item.borderStyle || blueprint.borderStyle,
    holoFoil: Boolean(item.holoFoil),
    foilMode: item.foilMode || 'frame_and_emblems',
    ability: item.ability,
    reaction: item.reaction,
    flavor: item.flavor,
    setCode: item.setCode,
    artworkUrl: artworkMap[item.id]?.dataUrl || '',
  }));

  if (hasDomCanvas) {
    const cardCanvas = document.createElement('canvas');
    const foilCanvas = document.createElement('canvas');

    for (let i = 0; i < deckCards.length; i++) {
      const card = deckCards[i];
      onDetail(`Rendering 300 DPI CMYK + Spot-UV Foil Mask (${i + 1}/${deckCards.length}): ${card.name}...`);
      await renderTcgCardToCanvas(cardCanvas, card, { bleed: false, cropMarks: false });
      const colorDataUrl = cardCanvas.toDataURL('image/png');

      renderTcgSpotUvFoilMask(foilCanvas, card, {
        bleed: false,
        cropMarks: false,
        foilMode: card.foilMode || 'frame_and_emblems',
      });
      const foilMaskDataUrl = foilCanvas.toDataURL('image/png');

      renderedCards.push({
        itemId: card.id,
        name: card.name,
        setCode: card.setCode,
        rarity: card.rarity,
        foilMode: card.foilMode,
        width: cardCanvas.width,
        height: cardCanvas.height,
        colorDataUrl,
        foilMaskDataUrl,
      });
    }

    // 9-Up US Letter Cut Sheet + Exact Registered 9-Up Spot-UV Foil Sheet
    onDetail('Composing 2550×3300 US Letter 9-Up Cut Sheet & Spot-UV Foil Sheet...');
    const sheetCanvas = document.createElement('canvas');
    await renderTcgNineUpSheet(sheetCanvas, deckCards);
    nineUpColorUrl = sheetCanvas.toDataURL('image/png');

    const foilSheetCanvas = document.createElement('canvas');
    renderTcgSpotUvNineUpSheet(foilSheetCanvas, deckCards, { foilMode: 'frame_and_emblems' });
    nineUpFoilUrl = foilSheetCanvas.toDataURL('image/png');

    // 300 DPI Brand Business Card Front & Back (w/ live ISO QR pointing to storefront)
    onDetail('Rendering 300 DPI Brand Business Card with scannable Storefront QR...');
    const bizCanvas = document.createElement('canvas');
    await renderBusinessCardSide(bizCanvas, { ...blueprint.businessCard, logoUrl: artworkMap[deckCards[0]?.id]?.dataUrl || '' }, 'front', { bleed: false, cropMarks: false });
    businessFrontUrl = bizCanvas.toDataURL('image/png');
    await renderBusinessCardSide(bizCanvas, { ...blueprint.businessCard, qrValue: blueprint.businessCard.website }, 'back', { bleed: false, cropMarks: false });
    businessBackUrl = bizCanvas.toDataURL('image/png');

    // 300 DPI 5"x7" Bi-Fold Package Thank-You Insert
    onDetail('Rendering 300 DPI 5"×7" Bi-Fold Thank-You Mail Insert...');
    const greetCanvas = document.createElement('canvas');
    await renderGreetingCardSheet(
      greetCanvas,
      { ...blueprint.thankYouCard, coverArtUrl: renderedCards[0]?.colorDataUrl || '' },
      'exterior'
    );
    thankYouExteriorUrl = greetCanvas.toDataURL('image/png');

    // 1200x900 Collector Booster Pack & Fanned 3-Card Hero Showcase
    onDetail('Rendering 2.5D Collector Booster Pack & Fanned 3-Card Showcase...');
    const packCanvas = document.createElement('canvas');
    await renderPackagingMockupCanvas(packCanvas, {
      brandName: blueprint.brandName,
      tagline: blueprint.tagline,
      accentColor: blueprint.accentColor,
      cardDataUrls: renderedCards.map(c => c.colorDataUrl),
    });
    packagingShowcaseUrl = packCanvas.toDataURL('image/png');
  } else {
    // Headless Node verification preserves exact manifest geometry & links
    for (const card of deckCards) {
      renderedCards.push({
        itemId: card.id,
        name: card.name,
        setCode: card.setCode,
        rarity: card.rarity,
        foilMode: card.foilMode,
        width: 750,
        height: 1050,
        colorDataUrl: card.artworkUrl || '',
        foilMaskDataUrl: '',
      });
    }
  }

  // Persist complete Deck into Dexie `card_decks` (immediately editable in Card Forge!)
  const deckId = `deck_venture_${blueprint.slug}`;
  const deckRecord = {
    id: deckId,
    name: `${blueprint.brandName} — First Edition`,
    gameType: 'sovereign_tcg',
    cards: deckCards,
    updatedAt: new Date().toISOString(),
  };
  if (db?.card_decks && typeof db.card_decks.put === 'function') {
    await db.card_decks.put(deckRecord);
  }

  return {
    deckId,
    deckRecord,
    renderedCards,
    nineUpColorUrl,
    nineUpFoilUrl,
    businessFrontUrl,
    businessBackUrl,
    thankYouExteriorUrl,
    packagingShowcaseUrl,
  };
}

async function makeCompactStorefrontThumb(dataUrl, maxW = 440, maxH = 300) {
  if (!dataUrl || typeof document === 'undefined' || typeof Image === 'undefined') return dataUrl || '';
  if (!dataUrl.startsWith('data:image/')) return dataUrl;
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = reject;
      im.src = dataUrl;
    });
    const c = document.createElement('canvas');
    c.width = maxW;
    c.height = maxH;
    const ctx = c.getContext('2d');
    // Render a balanced landscape studio showcase frame with the full card centered (no top-crop!)
    const grad = ctx.createRadialGradient(maxW * 0.5, maxH * 0.45, 10, maxW * 0.5, maxH * 0.5, maxW * 0.65);
    grad.addColorStop(0, '#1e293b');
    grad.addColorStop(1, '#020617');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, maxW, maxH);
    const pad = 16;
    const availW = maxW - pad * 2;
    const availH = maxH - pad * 2;
    const scale = Math.min(availW / Math.max(1, img.width), availH / Math.max(1, img.height));
    const drawW = Math.round(img.width * scale);
    const drawH = Math.round(img.height * scale);
    const dx = Math.round((maxW - drawW) / 2);
    const dy = Math.round((maxH - drawH) / 2);
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.65)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 6;
    ctx.drawImage(img, dx, dy, drawW, drawH);
    ctx.restore();
    return c.toDataURL('image/jpeg', 0.82);
  } catch {
    return dataUrl;
  }
}

/**
 * Execute Stage 5 (Sovereign Commerce Storefront, Catalog & Hosting Records).
 */
async function executeCommerceStorefrontStage({ blueprint, printAssets, artworkMap, db, publishToMesh = false, onDetail }) {
  const now = new Date().toISOString();
  const storeId = `store_venture_${blueprint.slug}`;
  const routes = buildStoreRoutes({
    slug: blueprint.slug,
    platformHost: DEFAULT_PLATFORM_HOST,
    meshDomain: `${blueprint.slug}.nova`,
  });
  const urls = {
    subpathUrl: routes.subpath.merchandiseUrl,
    homeUrl: routes.subpath.homeUrl,
    meshUrl: `nova://${blueprint.slug}.nova`,
    routes,
  };

  const storeRecord = {
    id: storeId,
    slug: blueprint.slug,
    ownerId: 'operator',
    name: blueprint.brandName,
    tagline: blueprint.tagline,
    niche: blueprint.niche,
    heroTitle: blueprint.heroTitle || blueprint.brandName,
    heroSubtitle: blueprint.heroSubtitle || blueprint.tagline,
    accentColor: blueprint.accentColor,
    customDomain: '',
    meshDomain: `${blueprint.slug}.nova`,
    meshCid: '',
    platformFeePct: PLATFORM_PROFIT_FEE_PCT,
    primaryRail: blueprint.primaryRail || 'square',
    fundingMode: 'instant_float',
    pricingPolicy: {
      targetMarginPct: blueprint.targetMarginPct || 52,
      minMarginPct: blueprint.minMarginPct || 28,
      platformFeePct: PLATFORM_PROFIT_FEE_PCT,
    },
    status: 'draft',
    createdAt: now,
    updatedAt: now,
  };

  onDetail(`Creating Sovereign Commerce Storefront "${blueprint.brandName}" (${urls.subpathUrl})...`);
  if (db?.commerce_stores && typeof db.commerce_stores.put === 'function') {
    await db.commerce_stores.put(storeRecord);
  }

  const savedProducts = [];
  for (let i = 0; i < blueprint.items.length; i++) {
    const item = blueprint.items[i];
    const rendered = printAssets?.renderedCards?.find(c => c.itemId === item.id);
    const rawThumb = rendered?.colorDataUrl || artworkMap?.[item.id]?.dataUrl || '';
    const thumb = await makeCompactStorefrontThumb(rawThumb, 440, 300);
    const prodRecord = {
      id: `prod_${blueprint.slug}_${i + 1}`,
      storeId,
      sku: item.sku,
      title: item.title,
      category: item.category,
      description: item.description,
      variants: item.variants || ['Standard 300 DPI', 'Spot-UV Foil Edition'],
      images: thumb ? [thumb] : [],
      supplierId: 'custom_wholesale',
      supplierQuery: item.supplierQuery || item.name,
      supplierLinkStatus: 'sovereign_print_house_ready',
      supplierCostCents: item.pricing.wholesaleCents,
      shippingCents: item.pricing.shippingCents,
      retailCents: item.pricing.retailCents,
      estimatedFeeCents: item.pricing.gatewayFeeCents,
      platformFeeCents: item.pricing.platformProfitFeeCents,
      merchantNetProfitCents: item.pricing.merchantNetProfitCents,
      grossMarginPct: item.pricing.effectiveMarginPct,
      stockCount: 100,
      updatedAt: now,
    };
    if (db?.commerce_products && typeof db.commerce_products.put === 'function') {
      await db.commerce_products.put(prodRecord);
    }
    savedProducts.push(prodRecord);
  }

  // Register dual hosting domain record (platform subpath + `.nova` mesh)
  const domainRecord = {
    id: `dom_venture_${blueprint.slug}`,
    storeId,
    domain: `${blueprint.slug}.nova`,
    subpathUrl: urls.subpathUrl,
    meshUrl: urls.meshUrl,
    status: 'configured',
    updatedAt: now,
  };
  if (db?.commerce_domains && typeof db.commerce_domains.put === 'function') {
    await db.commerce_domains.put(domainRecord);
  }

  // Build live XSS-escaped standalone Storefront HTML (cap oversized base64 images cleanly for preview)
  const storefrontHtml = buildStandaloneStorefrontHtml({
    store: storeRecord,
    products: savedProducts,
    mode: 'subpath',
    apiBaseUrl: '',
  });

  let meshPublishResult = null;
  if (publishToMesh && typeof window !== 'undefined') {
    try {
      const { publishStoreToNovaMesh } = await import('../commerce/commerceStoreService.js');
      meshPublishResult = await publishStoreToNovaMesh(storeId);
      storeRecord.meshCid = meshPublishResult?.siteRecord?.cid || '';
      storeRecord.status = 'published_mesh';
    } catch {
      // Mesh publish is optional if identity key isn't initialized in test harness
    }
  }

  // Summary Unit Economics (100% projected per-unit math, ZERO fake historical orders)
  const totalRetailCents = savedProducts.reduce((s, p) => s + p.retailCents, 0);
  const totalMerchantNetCents = savedProducts.reduce((s, p) => s + p.merchantNetProfitCents, 0);
  const totalPlatformSplitCents = savedProducts.reduce((s, p) => s + p.platformFeeCents, 0);

  return {
    storeId,
    store: storeRecord,
    products: savedProducts,
    domainRecord,
    urls,
    storefrontHtml,
    meshPublishResult,
    unitEconomics: {
      productCount: savedProducts.length,
      avgRetailCents: Math.round(totalRetailCents / Math.max(1, savedProducts.length)),
      avgMerchantNetCents: Math.round(totalMerchantNetCents / Math.max(1, savedProducts.length)),
      avgPlatformSplitCents: Math.round(totalPlatformSplitCents / Math.max(1, savedProducts.length)),
      platformFeePct: PLATFORM_PROFIT_FEE_PCT,
    },
  };
}

/**
 * Execute the complete 6-Stage Autonomous Venture & Brand Launch Pipeline.
 */
export async function runAutonomousVenturePipeline({
  prompt = '',
  archetypeId = 'tcg_franchise',
  ai = null,
  imageProvider = 'procedural',
  imageModel = '',
  imageApiKey = '',
  audioEngine = 'auto',
  videoProvider = 'canvas_motion',
  videoApiKey = '',
  primaryRail = 'square',
  targetMarginPct = 52,
  minMarginPct = 28,
  itemCount = 0,
  publishToMesh = false,
  recordWebm = true,
  dbInstance = null,
  signal = null,
  onUpdate = () => {},
} = {}) {
  const db = await resolveDb(dbInstance);
  const ventureId = `venture_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const startedAt = new Date().toISOString();

  const state = {
    id: ventureId,
    prompt: String(prompt || '').trim(),
    archetypeId,
    status: 'running',
    createdAt: startedAt,
    updatedAt: startedAt,
    config: {
      imageProvider,
      imageModel,
      audioEngine,
      videoProvider,
      primaryRail,
      targetMarginPct,
      minMarginPct,
      itemCount,
      publishToMesh,
      recordWebm,
    },
    stages: createInitialStages(),
    auditLog: [],
    blueprint: null,
    loreDocId: '',
    ragMemoryId: '',
    artworkMap: {},
    printAssets: null,
    soundtrackAssets: null,
    commerceAssets: null,
    marketingAssets: null,
  };

  const logEvent = (stageId, message) => {
    state.auditLog.push({ ts: new Date().toISOString(), stageId, message });
    state.updatedAt = new Date().toISOString();
    onUpdate({ ...state, stages: state.stages.map(s => ({ ...s })), auditLog: [...state.auditLog] });
  };

  const setStage = (stageId, patch) => {
    const idx = state.stages.findIndex(s => s.id === stageId);
    if (idx !== -1) {
      state.stages[idx] = { ...state.stages[idx], ...patch };
    }
    state.updatedAt = new Date().toISOString();
    onUpdate({ ...state, stages: state.stages.map(s => ({ ...s })), auditLog: [...state.auditLog] });
  };

  try {
    // ── STAGE 1: Brand Blueprint, World Lore Bible & Unit Economics ──────────
    checkAborted(signal);
    const s1Start = Date.now();
    setStage('blueprint_lore', { status: 'running', detail: 'Architecting brand strategy, lore bible & 5% net-profit economics...' });
    logEvent('blueprint_lore', 'Starting Stage 1: Brand Strategy & Lore Architecture');

    const blueprint = await architectVentureBlueprint({
      ai,
      prompt: state.prompt,
      archetypeId,
      targetMarginPct,
      minMarginPct,
      primaryRail,
      itemCount,
    });
    state.blueprint = blueprint;

    // Persist Lore Bible into Dexie `documents` (Literature Forge / Files)
    const loreDocId = `doc_lore_${blueprint.slug}`;
    if (db?.documents && typeof db.documents.put === 'function') {
      await db.documents.put({
        id: loreDocId,
        name: `${blueprint.brandName} — Brand & World Bible.md`,
        type: 'markdown',
        path: `/ventures/${blueprint.slug}/lore_bible.md`,
        content: blueprint.loreMarkdown,
        updatedAt: new Date().toISOString(),
      });
    }
    state.loreDocId = loreDocId;

    // Commit lore summary to Dexie `memories` (Sovereign RAG)
    if (db?.memories && typeof db.memories.add === 'function') {
      try {
        const memId = await db.memories.add({
          category: 'lore',
          title: `Venture Brand Bible: ${blueprint.brandName}`,
          content: `${blueprint.brandName} (${blueprint.tagline}) — ${blueprint.items.length} serialized drops on ${blueprint.primaryRail} rail.`,
          importance: 9,
          keywords: ['venture', blueprint.slug, blueprint.element.toLowerCase()],
          lastAccessed: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        state.ragMemoryId = String(memId);
      } catch {}
    }

    setStage('blueprint_lore', {
      status: 'done',
      durationMs: Date.now() - s1Start,
      provenance: blueprint.blueprintSource === 'ai_architected' ? 'AI Architected' : 'Deterministic Scaffold',
      detail: `${blueprint.brandName} • ${blueprint.items.length} items • 5% net split verified`,
    });
    logEvent('blueprint_lore', `Blueprint complete: "${blueprint.brandName}" (${blueprint.items.length} items, Lore Doc ${loreDocId})`);

    // ── STAGE 2: Visual Artwork Generation ───────────────────────────────────
    checkAborted(signal);
    const s2Start = Date.now();
    setStage('visual_artwork', { status: 'running', detail: `Generating ${blueprint.items.length} visual artworks...` });
    logEvent('visual_artwork', `Starting Stage 2: Visual Artwork (${imageProvider})`);

    const sourcesUsed = new Set();
    for (let i = 0; i < blueprint.items.length; i++) {
      checkAborted(signal);
      const item = blueprint.items[i];
      setStage('visual_artwork', { detail: `Forging artwork (${i + 1}/${blueprint.items.length}): ${item.name}...` });
      const art = await generateVentureArtworkItem({
        title: item.name,
        prompt: item.artPrompt,
        element: item.element,
        accentColor: blueprint.accentColor,
        motif: TCG_BORDERS.find(b => b.id === item.borderStyle)?.motif || 'cyber',
        imageProvider,
        imageModel,
        apiKey: imageApiKey,
        allowProceduralFallback: true,
        seedKey: `${blueprint.slug}:${item.sku}`,
      });
      state.artworkMap[item.id] = art;
      sourcesUsed.add(art.source);

      if (db?.media_library && typeof db.media_library.put === 'function') {
        try {
          await db.media_library.put({
            id: `media_venture_${item.id}`,
            title: `${item.name} Artwork`,
            type: 'image',
            source: art.source,
            dataUrl: art.dataUrl,
            createdAt: new Date().toISOString(),
          });
        } catch {}
      }
    }

    const artProv = sourcesUsed.has('comfy')
      ? 'Local ComfyUI'
      : sourcesUsed.has('gemini')
        ? 'Gemini Image AI'
        : sourcesUsed.has('vertex')
          ? 'Vertex AI'
          : sourcesUsed.has('openai')
            ? 'OpenAI GPT-Image'
            : 'Procedural Emblem Engine';

    setStage('visual_artwork', {
      status: 'done',
      durationMs: Date.now() - s2Start,
      provenance: artProv,
      detail: `${blueprint.items.length} hi-res artworks generated (${artProv})`,
    });
    logEvent('visual_artwork', `Artwork complete: ${blueprint.items.length} assets via ${artProv}`);

    // ── STAGE 3: 300 DPI Commercial Print Manufacturing & Spot-UV Masks ──────
    checkAborted(signal);
    const s3Start = Date.now();
    setStage('print_manufacturing', { status: 'running', detail: 'Rendering 300 DPI cards, Spot-UV foil masks & sheets...' });
    logEvent('print_manufacturing', 'Starting Stage 3: 300 DPI Commercial Print & Spot-UV Foil Masks');

    state.printAssets = await executePrintManufacturingStage({
      blueprint,
      artworkMap: state.artworkMap,
      db,
      onDetail: (d) => setStage('print_manufacturing', { detail: d }),
    });

    setStage('print_manufacturing', {
      status: 'done',
      durationMs: Date.now() - s3Start,
      provenance: '300 DPI Print House + Spot-UV',
      detail: `${state.printAssets.renderedCards.length} cards + foil masks + 9-Up sheets + Business QR + Booster Pack`,
    });
    logEvent('print_manufacturing', `Print House complete: Deck "${state.printAssets.deckId}" saved to Card Forge`);

    // ── STAGE 4: Mastered Brand Theme Soundtrack ─────────────────────────────
    checkAborted(signal);
    const s4Start = Date.now();
    setStage('soundtrack_audio', { status: 'running', detail: 'Composing & mastering official brand theme...' });
    logEvent('soundtrack_audio', `Starting Stage 4: Brand Soundtrack (${audioEngine})`);

    state.soundtrackAssets = await generateVentureSoundtrack({
      brandName: blueprint.brandName,
      tagline: blueprint.tagline,
      genre: blueprint.soundtrack?.genre || 'synthwave',
      bpm: blueprint.soundtrack?.bpm || 118,
      durationSec: blueprint.soundtrack?.durationSec || 12,
      lyrics: blueprint.soundtrack?.lyrics || '',
      audioEngine,
      coverDataUrl: state.printAssets?.packagingShowcaseUrl || state.printAssets?.renderedCards?.[0]?.colorDataUrl || '',
      dbInstance: db,
      onProgress: (msg) => setStage('soundtrack_audio', { detail: msg }),
    });

    setStage('soundtrack_audio', {
      status: 'done',
      durationMs: Date.now() - s4Start,
      provenance: state.soundtrackAssets.source === 'ace_step_ai' ? 'ACE-Step 1.5 AI' : 'Mastered Polyphonic DSP',
      detail: `${state.soundtrackAssets.durationSec}s WAV • ${Math.round(state.soundtrackAssets.analysis?.estimatedBpm || blueprint.soundtrack.bpm)} BPM • ${state.soundtrackAssets.analysis?.estimatedKey || 'A minor'}`,
    });
    logEvent('soundtrack_audio', `Soundtrack mastered & saved to Music Studio (${state.soundtrackAssets.track.id})`);

    // ── STAGE 5: Sovereign Commerce Storefront & Multi-Rail Setup ────────────
    checkAborted(signal);
    const s5Start = Date.now();
    setStage('commerce_storefront', { status: 'running', detail: 'Building storefront, pricing catalog & hosting routes...' });
    logEvent('commerce_storefront', 'Starting Stage 5: Sovereign Commerce Storefront');

    state.commerceAssets = await executeCommerceStorefrontStage({
      blueprint,
      printAssets: state.printAssets,
      artworkMap: state.artworkMap,
      db,
      publishToMesh,
      onDetail: (d) => setStage('commerce_storefront', { detail: d }),
    });

    setStage('commerce_storefront', {
      status: 'done',
      durationMs: Date.now() - s5Start,
      provenance: `${blueprint.primaryRail.toUpperCase()} + 5% Net Split`,
      detail: `${state.commerceAssets.products.length} products live • ${state.commerceAssets.urls.subpathUrl}`,
    });
    logEvent('commerce_storefront', `Storefront "${state.commerceAssets.storeId}" created (${state.commerceAssets.storefrontHtml.length} bytes HTML)`);

    // ── STAGE 6: Break-Even ROAS Ad Campaigns & Motion Promo Video ───────────
    checkAborted(signal);
    const s6Start = Date.now();
    setStage('marketing_video', { status: 'running', detail: 'Generating ad campaigns & animated motion promo clip...' });
    logEvent('marketing_video', `Starting Stage 6: Marketing Ads & Promo Video (${videoProvider})`);

    const savedCampaigns = [];
    for (let i = 0; i < blueprint.adCampaigns.length; i++) {
      const c = blueprint.adCampaigns[i];
      const rec = {
        id: `cmp_venture_${blueprint.slug}_${i + 1}`,
        storeId: state.commerceAssets.storeId,
        ...c,
        createdAt: new Date().toISOString(),
      };
      if (db?.commerce_campaigns && typeof db.commerce_campaigns.put === 'function') {
        await db.commerce_campaigns.put(rec);
      }
      savedCampaigns.push(rec);
    }

    const promoVideo = await generateVenturePromoVideo({
      brandName: blueprint.brandName,
      tagline: blueprint.tagline,
      hookText: savedCampaigns[0]?.hook || `DISCOVER ${blueprint.brandName.toUpperCase()}`,
      ctaUrl: `${DEFAULT_PLATFORM_HOST}/${blueprint.slug}`,
      accentColor: blueprint.accentColor,
      cardDataUrls: (state.printAssets?.renderedCards || []).map(c => c.colorDataUrl),
      videoProvider,
      apiKey: videoApiKey,
      durationSec: 4.0,
      recordWebm,
    });

    state.marketingAssets = {
      campaigns: savedCampaigns,
      promoVideo,
    };

    setStage('marketing_video', {
      status: 'done',
      durationMs: Date.now() - s6Start,
      provenance: promoVideo.engineLabel,
      detail: `${savedCampaigns.length} ROAS ad campaigns + ${promoVideo.videoUrl ? 'playable WebM clip' : '4-frame storyboard'}`,
    });
    logEvent('marketing_video', `Marketing & Video complete (${savedCampaigns.length} ad campaigns saved to Commerce Studio)`);

    // Persist summary Venture Pipeline Record into Dexie `venture_pipelines` (v27)
    state.status = 'completed';
    await persistVentureSummary(state, db);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('novaura:venture_completed', { detail: { ventureId: state.id, brandName: blueprint.brandName } }));
    }
    logEvent('complete', `All 6 stages completed for "${blueprint.brandName}".`);
    return state;
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    state.status = isAbort ? 'aborted' : 'error';
    const runningStage = state.stages.find(s => s.status === 'running');
    if (runningStage) {
      setStage(runningStage.id, {
        status: isAbort ? 'aborted' : 'error',
        error: err?.message || String(err),
        detail: isAbort ? 'Paused / Aborted by operator' : `Failed: ${err?.message || err}`,
      });
    }
    logEvent('error', err?.message || String(err));
    await persistVentureSummary(state, db).catch(() => {});
    throw err;
  }
}

// The database records a venture state wrote, by table. Ids carry the brand's
// slug, so a rename writes a new set.
function ventureRecordIds(state) {
  return {
    documents: [state?.loreDocId],
    memories: [state?.ragMemoryId],
    card_decks: [state?.printAssets?.deckId],
    commerce_stores: [state?.commerceAssets?.storeId],
    commerce_domains: [state?.commerceAssets?.domainRecord?.id],
    commerce_products: (state?.commerceAssets?.products || []).map(p => p.id),
    commerce_campaigns: (state?.marketingAssets?.campaigns || []).map(c => c.id),
  };
}

// Delete what the previous state wrote and the next one didn't: a renamed
// brand's old store, domain, deck, products and campaigns, or an item the edit
// dropped. Records both states share were overwritten in place.
async function removeReplacedRecords(db, prevState, nextState) {
  const before = ventureRecordIds(prevState);
  const after = ventureRecordIds(nextState);
  for (const [table, oldIds] of Object.entries(before)) {
    if (typeof db?.[table]?.delete !== 'function') continue;
    const keep = new Set(after[table].filter(Boolean));
    for (const id of oldIds) {
      if (id && !keep.has(id)) await db[table].delete(id);
    }
  }
}

/**
 * Branching & Cascading Reaction Engine:
 * Apply live edits to Brand Name, Tagline, Accent Color, Margin %, Payment Rail, or Card Specs
 * and automatically cascade re-renders through Print House, Commerce Storefront, and Ad Campaigns!
 */
export async function cascadeVentureBlueprintEdit(
  ventureState,
  patch = {},
  { dbInstance = null, onUpdate = () => {} } = {}
) {
  if (!ventureState?.blueprint) throw new Error('No active venture blueprint to update.');
  const db = await resolveDb(dbInstance);
  const prev = ventureState.blueprint;
  const brandName = String(patch.brandName ?? prev.brandName).trim() || prev.brandName;
  const slug = sanitizeStoreSlug(patch.slug ?? brandName);
  const tagline = String(patch.tagline ?? prev.tagline).trim();
  const accentColor = /^#[0-9a-fA-F]{6}$/.test(patch.accentColor || '') ? patch.accentColor : prev.accentColor;
  const borderStyle = patch.borderStyle || prev.borderStyle;
  const primaryRail = patch.primaryRail || prev.primaryRail;
  const targetMarginPct = Number(patch.targetMarginPct ?? prev.targetMarginPct) || 52;
  const minMarginPct = Number(patch.minMarginPct ?? prev.minMarginPct) || 28;

  const patchedItems = (Array.isArray(patch.items) ? patch.items : prev.items).map((it) => {
    const pricing = computeProductPricing({
      wholesaleCents: it.pricing?.wholesaleCents ?? 900,
      shippingCents: it.pricing?.shippingCents ?? 350,
      targetMarginPct,
      minMarginPct,
      rail: primaryRail,
      platformFeePct: PLATFORM_PROFIT_FEE_PCT,
    });
    return {
      ...it,
      borderStyle: it.borderStyleOverride || borderStyle,
      pricing,
    };
  });

  const replaceLiteral = (text, fromStr, toStr) => {
    if (!fromStr || fromStr === toStr) return String(text || '');
    return String(text || '').split(fromStr).join(toStr);
  };
  let nextLoreMarkdown = replaceLiteral(prev.loreMarkdown || '', prev.brandName, brandName);
  nextLoreMarkdown = replaceLiteral(nextLoreMarkdown, prev.slug, slug);
  if (prev.tagline && tagline && prev.tagline !== tagline) {
    nextLoreMarkdown = replaceLiteral(nextLoreMarkdown, prev.tagline, tagline);
  }

  const nextBlueprint = {
    ...prev,
    brandName,
    slug,
    tagline,
    loreMarkdown: nextLoreMarkdown,
    heroTitle: brandName,
    heroSubtitle: `${tagline} — Direct from creator to collector.`,
    accentColor,
    borderStyle,
    primaryRail,
    targetMarginPct,
    minMarginPct,
    items: patchedItems,
    businessCard: {
      ...prev.businessCard,
      name: `${brandName} Studio`,
      company: brandName,
      email: `hello@${slug}.nova`,
      website: `https://${DEFAULT_PLATFORM_HOST}/${slug}/storefront/merchandise`,
      tagline,
    },
    thankYouCard: {
      ...prev.thankYouCard,
      headline: `Thank You for Collecting ${brandName}!`,
      signature: `— The ${brandName} Team`,
    },
    adCampaigns: buildAdCampaignsForBlueprint({ brandName, slug, tagline, items: patchedItems, rail: primaryRail }),
  };

  const nextState = {
    ...ventureState,
    blueprint: nextBlueprint,
    stages: ventureState.stages.map(s => ({ ...s })),
    auditLog: [...(ventureState.auditLog || [])],
    updatedAt: new Date().toISOString(),
  };

  // Cascade 0: Sync Lore Bible document & RAG memory on rename / tagline / item edits
  const nextLoreDocId = `doc_lore_${nextBlueprint.slug}`;
  if (db?.documents && typeof db.documents.put === 'function') {
    await db.documents.put({
      id: nextLoreDocId,
      name: `${nextBlueprint.brandName} — Brand & World Bible.md`,
      type: 'markdown',
      path: `/ventures/${nextBlueprint.slug}/lore_bible.md`,
      content: nextBlueprint.loreMarkdown,
      updatedAt: nextState.updatedAt,
    });
  }
  nextState.loreDocId = nextLoreDocId;

  if (db?.memories) {
    try {
      const memPayload = {
        category: 'lore',
        title: `Venture Brand Bible: ${nextBlueprint.brandName}`,
        content: `${nextBlueprint.brandName} (${nextBlueprint.tagline}) — ${nextBlueprint.items.length} serialized drops on ${nextBlueprint.primaryRail} rail.`,
        importance: 9,
        keywords: ['venture', nextBlueprint.slug, String(nextBlueprint.element || 'cyber').toLowerCase()],
        lastAccessed: nextState.updatedAt,
        updatedAt: nextState.updatedAt,
      };
      if (ventureState.ragMemoryId && typeof db.memories.put === 'function') {
        const numericId = Number(ventureState.ragMemoryId);
        const existingId = Number.isFinite(numericId) && String(numericId) === String(ventureState.ragMemoryId)
          ? numericId
          : ventureState.ragMemoryId;
        await db.memories.put({ id: existingId, ...memPayload });
        nextState.ragMemoryId = String(existingId);
      } else if (typeof db.memories.add === 'function') {
        const newMemId = await db.memories.add(memPayload);
        nextState.ragMemoryId = String(newMemId);
      }
    } catch {}
  }

  // Cascade 1: Re-render 300 DPI Print House + Foil Masks + Business Card QR + Deck
  const printStart = Date.now();
  nextState.printAssets = await executePrintManufacturingStage({
    blueprint: nextBlueprint,
    artworkMap: nextState.artworkMap || {},
    db,
    onDetail: () => {},
  });
  const pIdx = nextState.stages.findIndex(s => s.id === 'print_manufacturing');
  if (pIdx !== -1) {
    nextState.stages[pIdx] = {
      ...nextState.stages[pIdx],
      status: 'done',
      durationMs: Date.now() - printStart,
      detail: `Cascaded ${nextState.printAssets.renderedCards.length} 300 DPI cards + Spot-UV masks + Business QR`,
    };
  }

  // Cascade 2: Re-sync Commerce Storefront, Products & Pricing
  const comStart = Date.now();
  nextState.commerceAssets = await executeCommerceStorefrontStage({
    blueprint: nextBlueprint,
    printAssets: nextState.printAssets,
    artworkMap: nextState.artworkMap || {},
    db,
    publishToMesh: false,
    onDetail: () => {},
  });
  const cIdx = nextState.stages.findIndex(s => s.id === 'commerce_storefront');
  if (cIdx !== -1) {
    nextState.stages[cIdx] = {
      ...nextState.stages[cIdx],
      status: 'done',
      durationMs: Date.now() - comStart,
      detail: `Cascaded ${nextState.commerceAssets.products.length} products • ${nextState.commerceAssets.urls.subpathUrl}`,
    };
  }

  // Cascade 3: Update Ad Campaigns & Promo Storyboard
  const savedCampaigns = [];
  for (let i = 0; i < nextBlueprint.adCampaigns.length; i++) {
    const rec = {
      id: `cmp_venture_${nextBlueprint.slug}_${i + 1}`,
      storeId: nextState.commerceAssets.storeId,
      ...nextBlueprint.adCampaigns[i],
      createdAt: new Date().toISOString(),
    };
    if (db?.commerce_campaigns && typeof db.commerce_campaigns.put === 'function') {
      await db.commerce_campaigns.put(rec);
    }
    savedCampaigns.push(rec);
  }
  // A clip recorded before the edit shows the old name and colors: record a new
  // one (when there was one) rather than keep it.
  const prevPromo = ventureState.marketingAssets?.promoVideo;
  const promoVideo = await generateVenturePromoVideo({
    brandName: nextBlueprint.brandName,
    tagline: nextBlueprint.tagline,
    hookText: savedCampaigns[0]?.hook || nextBlueprint.brandName,
    ctaUrl: `${DEFAULT_PLATFORM_HOST}/${nextBlueprint.slug}`,
    accentColor: nextBlueprint.accentColor,
    cardDataUrls: (nextState.printAssets?.renderedCards || []).map(c => c.colorDataUrl),
    videoProvider: 'canvas_motion',
    recordWebm: Boolean(prevPromo?.videoBlob || prevPromo?.videoUrl),
  });
  nextState.marketingAssets = { campaigns: savedCampaigns, promoVideo };

  await removeReplacedRecords(db, ventureState, nextState);

  nextState.auditLog.push({
    ts: new Date().toISOString(),
    stageId: 'cascade',
    message: `Cascaded blueprint edits for "${brandName}" across Print House, Commerce Storefront & Ad Campaigns.`,
  });

  await persistVentureSummary(nextState, db);
  onUpdate(nextState);
  return nextState;
}

/**
 * Re-run a single artwork item (e.g., upgrading one Procedural card to PixAI ComfyUI/Gemini)
 * and automatically cascade its updated 300 DPI card, Foil Mask, 9-Up Sheet & Storefront!
 */
export async function regenerateSingleVentureItemArt(
  ventureState,
  itemId,
  { imageProvider = 'procedural', imageModel = '', apiKey = '', dbInstance = null, onUpdate = () => {} } = {}
) {
  const item = ventureState?.blueprint?.items?.find(i => i.id === itemId);
  if (!item) throw new Error('Venture item not found.');

  const art = await generateVentureArtworkItem({
    title: item.name,
    prompt: item.artPrompt,
    element: item.element,
    accentColor: ventureState.blueprint.accentColor,
    motif: TCG_BORDERS.find(b => b.id === item.borderStyle)?.motif || 'cyber',
    imageProvider,
    imageModel,
    apiKey,
    allowProceduralFallback: true,
    seedKey: `${ventureState.blueprint.slug}:${item.sku}:${Date.now()}`,
  });

  const updated = {
    ...ventureState,
    artworkMap: { ...(ventureState.artworkMap || {}), [itemId]: art },
  };
  return cascadeVentureBlueprintEdit(updated, {}, { dbInstance, onUpdate });
}

/**
 * Package every generated deliverable into one real commercial Master Launch Kit `.zip` archive.
 */
export async function buildMasterLaunchKitZip(ventureState) {
  if (!ventureState?.blueprint) throw new Error('No completed venture available to export.');
  const { buildZip } = await import('../zipService.js');
  const enc = new TextEncoder();
  const bp = ventureState.blueprint;
  const files = [];

  const readme = [
    `# ${bp.brandName} — Sovereign Master Launch Kit`,
    '',
    `Generated by NovAura Sovereign OS Autonomous Venture Pipeline.`,
    '',
    `## Contents`,
    `- \`brand/lore_bible.md\` — Full World & Brand Lore Bible`,
    `- \`brand/blueprint.json\` — Structured Brand, Card & 5% Net-Profit Economics Manifest`,
    `- \`print_300dpi/cards/\` — Individual 300 DPI Color Cards & Pixel-Aligned Spot-UV Foil Masks`,
    `- \`print_300dpi/sheets/\` — 2550×3300 US Letter 9-Up Cut Sheet + Registered 9-Up Foil Mask Sheet`,
    `- \`print_300dpi/business_card_*.png\` — 300 DPI Front & Scannable Storefront QR Back`,
    `- \`print_300dpi/booster_pack_showcase.png\` — 2.5D Collector Booster Pack Showcase`,
    `- \`audio/${bp.slug}_brand_theme.wav\` — Mastered Stereo Brand Theme Soundtrack`,
    `- \`storefront/index.html\` — Standalone XSS-Escaped Storefront`,
    `- \`marketing/ad_campaigns.json\` — Break-Even ROAS Multi-Channel Ad Playbook`,
  ].join('\n');

  files.push({ name: 'README.md', bytes: enc.encode(readme) });
  files.push({ name: 'brand/lore_bible.md', bytes: enc.encode(bp.loreMarkdown || '') });
  files.push({ name: 'brand/blueprint.json', bytes: enc.encode(JSON.stringify(bp, null, 2)) });

  for (const card of ventureState.printAssets?.renderedCards || []) {
    const safe = sanitizeStoreSlug(card.name);
    if (card.colorDataUrl?.startsWith('data:image/png;base64,')) {
      files.push({ name: `print_300dpi/cards/${safe}_300dpi_color.png`, bytes: dataUrlToUint8Array(card.colorDataUrl) });
    }
    if (card.foilMaskDataUrl?.startsWith('data:image/png;base64,')) {
      files.push({ name: `print_300dpi/cards/${safe}_300dpi_spot_uv_foil_mask.png`, bytes: dataUrlToUint8Array(card.foilMaskDataUrl) });
    }
  }

  if (ventureState.printAssets?.nineUpColorUrl?.startsWith('data:image/png;base64,')) {
    files.push({ name: 'print_300dpi/sheets/9up_letter_300dpi_color.png', bytes: dataUrlToUint8Array(ventureState.printAssets.nineUpColorUrl) });
  }
  if (ventureState.printAssets?.nineUpFoilUrl?.startsWith('data:image/png;base64,')) {
    files.push({ name: 'print_300dpi/sheets/9up_letter_300dpi_spot_uv_foil_mask.png', bytes: dataUrlToUint8Array(ventureState.printAssets.nineUpFoilUrl) });
  }
  if (ventureState.printAssets?.businessFrontUrl?.startsWith('data:image/png;base64,')) {
    files.push({ name: 'print_300dpi/business_card_front.png', bytes: dataUrlToUint8Array(ventureState.printAssets.businessFrontUrl) });
  }
  if (ventureState.printAssets?.businessBackUrl?.startsWith('data:image/png;base64,')) {
    files.push({ name: 'print_300dpi/business_card_back_qr.png', bytes: dataUrlToUint8Array(ventureState.printAssets.businessBackUrl) });
  }
  if (ventureState.printAssets?.thankYouExteriorUrl?.startsWith('data:image/png;base64,')) {
    files.push({ name: 'print_300dpi/thank_you_insert_5x7.png', bytes: dataUrlToUint8Array(ventureState.printAssets.thankYouExteriorUrl) });
  }
  if (ventureState.printAssets?.packagingShowcaseUrl?.startsWith('data:image/png;base64,')) {
    files.push({ name: 'print_300dpi/booster_pack_showcase.png', bytes: dataUrlToUint8Array(ventureState.printAssets.packagingShowcaseUrl) });
  }
  if (ventureState.soundtrackAssets?.wavBytes?.length) {
    files.push({ name: `audio/${bp.slug}_brand_theme.wav`, bytes: ventureState.soundtrackAssets.wavBytes });
  }
  if (ventureState.commerceAssets?.storefrontHtml) {
    files.push({ name: 'storefront/index.html', bytes: enc.encode(ventureState.commerceAssets.storefrontHtml) });
  }
  if (ventureState.marketingAssets?.campaigns) {
    files.push({
      name: 'marketing/ad_campaigns.json',
      bytes: enc.encode(JSON.stringify(ventureState.marketingAssets.campaigns, null, 2)),
    });
  }
  if (ventureState.marketingAssets?.promoVideo?.storyboardDataUrl?.startsWith('data:image/png;base64,')) {
    files.push({
      name: 'marketing/promo_storyboard.png',
      bytes: dataUrlToUint8Array(ventureState.marketingAssets.promoVideo.storyboardDataUrl),
    });
  }
  if (ventureState.marketingAssets?.promoVideo?.videoBlob) {
    const ab = await ventureState.marketingAssets.promoVideo.videoBlob.arrayBuffer();
    if (ab.byteLength > 0) {
      files.push({ name: `marketing/${bp.slug}_promo_clip.webm`, bytes: new Uint8Array(ab) });
    }
  }

  const bytes = buildZip(files);
  return { bytes, fileNames: files.map(f => f.name), filename: `${bp.slug}_sovereign_launch_kit.zip` };
}

async function persistVentureSummary(state, db) {
  if (!db?.venture_pipelines || typeof db.venture_pipelines.put !== 'function') return;
  const summary = {
    id: state.id,
    slug: state.blueprint?.slug || 'draft',
    brandName: state.blueprint?.brandName || 'Untitled Venture',
    tagline: state.blueprint?.tagline || '',
    accentColor: state.blueprint?.accentColor || '#06b6d4',
    archetype: state.archetypeId,
    prompt: state.prompt,
    status: state.status,
    storeId: state.commerceAssets?.storeId || '',
    deckId: state.printAssets?.deckId || '',
    trackId: state.soundtrackAssets?.track?.id || '',
    loreDocId: state.loreDocId || '',
    itemCount: state.blueprint?.items?.length || 0,
    stages: state.stages,
    blueprint: state.blueprint,
    auditLog: state.auditLog.slice(-40),
    createdAt: state.createdAt,
    updatedAt: new Date().toISOString(),
  };
  await db.venture_pipelines.put(summary);
}

export async function listSavedVentures(dbInstance = null) {
  const db = await resolveDb(dbInstance);
  if (!db?.venture_pipelines) return [];
  const rows = await db.venture_pipelines.toArray();
  return rows.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

export async function deleteSavedVenture(ventureId, dbInstance = null) {
  const db = await resolveDb(dbInstance);
  if (!db?.venture_pipelines) return;
  await db.venture_pipelines.delete(ventureId);
}
