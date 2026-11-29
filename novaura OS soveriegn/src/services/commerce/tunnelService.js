/**
 * NovAura Sovereign Commerce — 1-Click Live HTTPS Tunnel, Mobile QR & Real-Time Order Sync Service
 *
 * Bridges Sovereign Commerce Studio to:
 *  1) Native Rust Tauri Tunnel Supervisor (`src-tauri/src/tunnel.rs`: embedded Tokio HTTP/1.1
 *     checkout & verified HMAC webhook server + zero-config `cloudflared` Quick/Named HTTPS tunnel).
 *  2) Browser / Companion Live HTTP Server Mode (for browser previews, remote 24/7 servers, and
 *     end-to-end live checkout verification).
 *
 * Enforces Sovereign Air-Gap Lock before opening any external Cloudflare tunnel and feeds every
 * verified incoming order through `processOrderThroughGuardrails` into Dexie `commerce_orders` &
 * double-entry `commerce_ledger` (5% net-profit platform split).
 */

import { buildStandaloneStorefrontHtml, liveCheckoutRail } from './storefrontBuilder.js';
import {
  listStores,
  processOrderThroughGuardrails,
  pruneSandboxTestOrders,
  savePaymentRailSettings,
  saveStore,
} from './commerceStoreService.js';
import { isSandboxTestOrder } from './pricingEngine.js';
import { getSecurityPolicy } from '../security/complianceService.js';
import { qrMatrixToSvgDataUrl, drawQrOnCanvas } from '../print/qrEncoder.js';

const TUNNEL_PREFS_KEY = 'novaura_commerce_tunnel_prefs_v2';
const LEGACY_TUNNEL_PREFS_KEY = 'novaura_commerce_tunnel_prefs_v1';
const inFlightOrderIds = new Set();

const EXTERNAL_TUNNEL_MODES = new Set([
  'quick',
  'quick_cloudflare',
  'cloudflare_quick',
  'named',
  'named_cloudflare',
  'cloudflare_named',
]);

export function normalizeTunnelMode(mode = 'local') {
  const m = String(mode || 'local').trim().toLowerCase();
  if (m === 'quick_cloudflare' || m === 'cloudflare_quick') return 'quick';
  if (m === 'named_cloudflare' || m === 'cloudflare_named') return 'named';
  if (m === 'local_only' || m === 'lan') return 'local';
  return m;
}

/** Cloudflare Quick / Named: third-party relays that make the storefront public. */
export function isPublicTunnelMode(mode) {
  const raw = String(mode || '').trim().toLowerCase();
  return EXTERNAL_TUNNEL_MODES.has(raw) || EXTERNAL_TUNNEL_MODES.has(normalizeTunnelMode(raw));
}

export function isLocalOrLanUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) {
      return true;
    }
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!ipv4) return false;
    const [a, b, c, d] = ipv4.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return false;
  } catch {
    return false;
  }
}

export function isSafeCustomPublicUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return true;
  if (!trimmed.startsWith('https://')) return false;
  if (/[\s"'<>\\@]/.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      (u.pathname === '/' || u.pathname === '') &&
      !u.search &&
      !u.hash &&
      u.hostname.includes('.')
    );
  } catch {
    return false;
  }
}

function assertCompanionAllowedUnderAirGap(companionUrl) {
  const clean = String(companionUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('Companion server URL must be a valid http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Companion server URL must use http:// or https://.');
  }
  if (getSecurityPolicy()?.airGappedAiOnly && !isLocalOrLanUrl(clean)) {
    throw new Error(
      'Air-Gap Lock is active: remote Companion Live Server URLs are blocked. Use a loopback (127.0.0.1) or local LAN address.'
    );
  }
  return clean;
}

function isPersistentPublicBackendUrl(url) {
  const clean = String(url || '').trim();
  if (!clean.startsWith('https://')) return false;
  try {
    const host = new URL(clean).hostname.toLowerCase();
    return !host.endsWith('.trycloudflare.com') && host !== 'localhost' && host !== '127.0.0.1';
  } catch {
    return false;
  }
}

function isTauriRuntime() {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__);
}

async function tauriInvoke(cmd, args = {}) {
  const mod = await import('@tauri-apps/api/core');
  return mod.invoke(cmd, args);
}

/**
 * Fresh-profile defaults (I1): Local mode (loopback only), LAN exposure OFF, sandbox checkout OFF.
 * Cloudflare Quick/Named are third-party relays and strictly opt-in.
 */
export const DEFAULT_TUNNEL_PREFS = Object.freeze({
  mode: 'local',
  allowLan: false,
  port: 0,
  allowLocalTestCheckout: false,
  companionUrl: '',
  customPublicUrl: '',
});

/**
 * Prefs saved under the v1 key carried the old unsafe defaults (quick + LAN + sandbox) for every
 * profile that ever touched a setting, so only the harmless fields are carried over from it.
 */
function readLegacyTunnelPrefs() {
  try {
    const raw = localStorage.getItem(LEGACY_TUNNEL_PREFS_KEY);
    if (!raw) return {};
    const old = JSON.parse(raw) || {};
    const carried = {};
    if (Number.isInteger(old.port) && old.port >= 0 && old.port <= 65535) carried.port = old.port;
    if (typeof old.companionUrl === 'string') carried.companionUrl = old.companionUrl;
    if (typeof old.customPublicUrl === 'string') carried.customPublicUrl = old.customPublicUrl;
    return carried;
  } catch {
    return {};
  }
}

export function getTunnelPreferences() {
  if (typeof localStorage === 'undefined') {
    return { ...DEFAULT_TUNNEL_PREFS };
  }
  try {
    const raw = localStorage.getItem(TUNNEL_PREFS_KEY);
    const saved = raw ? JSON.parse(raw) : readLegacyTunnelPrefs();
    return { ...DEFAULT_TUNNEL_PREFS, ...(saved && typeof saved === 'object' ? saved : {}) };
  } catch {
    return { ...DEFAULT_TUNNEL_PREFS };
  }
}

export function saveTunnelPreferences(patch) {
  const next = { ...getTunnelPreferences(), ...(patch || {}) };
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(TUNNEL_PREFS_KEY, JSON.stringify(next));
    } catch {}
  }
  return next;
}

/**
 * Sandbox test checkout (no charge) is for local testing only. It is refused whenever the
 * storefront is public: Cloudflare Quick/Named, or an own public HTTPS address in Local mode.
 */
export function isSandboxCheckoutAllowed({ mode = 'local', customPublicUrl = '' } = {}) {
  return !isPublicTunnelMode(mode) && !String(customPublicUrl || '').trim();
}

/**
 * Build the authoritative store snapshot sent to the embedded Commerce HTTP server.
 * Uses relative `/api/stores/<slug>` inside rendered HTML so the storefront works identically
 * over `https://*.trycloudflare.com`, custom TLDs, LAN IPv4, and `127.0.0.1` with zero CORS issues.
 */
export function buildTunnelStorePayload({
  store,
  products = [],
  allowLocalTestCheckout = false,
  webhookSecrets = {},
  gatewayCreds = {},
  clearSecrets = false,
}) {
  if (!store?.slug) throw new Error('Active store with a valid slug is required.');
  const apiBaseUrl = `/api/stores/${store.slug}`;
  const html = buildStandaloneStorefrontHtml({
    store,
    products,
    mode: 'tunnel',
    apiBaseUrl,
  });

  return {
    storeId: String(store.id || ''),
    slug: String(store.slug),
    name: String(store.name || 'Sovereign Store'),
    primaryRail: liveCheckoutRail(store.primaryRail),
    fundingMode: String(store.fundingMode || 'instant_float'),
    html,
    products: (Array.isArray(products) ? products : []).map((p) => ({
      id: String(p.id || p.sku || ''),
      sku: String(p.sku || ''),
      title: String(p.title || 'Product'),
      category: String(p.category || store.niche || 'Featured'),
      description: String(p.description || ''),
      retailCents: Math.max(100, Math.round(Number(p.retailCents) || 1999)),
      shippingCents: Math.max(0, Math.round(Number(p.shippingCents) || 0)),
      supplierCostCents: Math.max(0, Math.round(Number(p.supplierCostCents) || 0)),
      supplierShippingCents: Math.max(0, Math.round(Number(p.supplierShippingCents) || 0)),
      supplier: String(p.supplier || 'unlinked'),
      variants: Array.isArray(p.variants) && p.variants.length ? p.variants.map(String) : ['Standard'],
      image: Array.isArray(p.images) && p.images[0] ? String(p.images[0]) : '',
    })),
    allowLocalTestCheckout: Boolean(allowLocalTestCheckout),
    clearSecrets: Boolean(clearSecrets),
    webhookSecrets: {
      stripeWebhookSecret: String(webhookSecrets.stripeWebhookSecret || ''),
      squareSignatureKey: String(webhookSecrets.squareSignatureKey || ''),
      squareNotificationUrl: String(webhookSecrets.squareNotificationUrl || ''),
    },
    gatewayCreds: {
      stripeSecretKey: String(gatewayCreds.stripeSecretKey || ''),
      stripeConnectAccountId: String(gatewayCreds.stripeConnectAccountId || ''),
      squareAccessToken: String(gatewayCreds.squareAccessToken || ''),
      squareLocationId: String(gatewayCreds.squareLocationId || ''),
      squareSandbox: Boolean(gatewayCreds.squareSandbox),
    },
  };
}

/**
 * Detect `cloudflared` binary availability, active LAN IPv4 address, and Air-Gap status.
 */
export async function detectTunnelEnvironment() {
  const airgapped = Boolean(getSecurityPolicy()?.airGappedAiOnly);
  if (isTauriRuntime()) {
    const native = await tauriInvoke('commerce_tunnel_detect');
    return {
      runtime: 'tauri',
      cloudflaredAvailable: Boolean(native?.cloudflaredAvailable),
      cloudflaredPath: native?.cloudflaredPath || '',
      cloudflaredVersion: native?.cloudflaredVersion || '',
      lanIp: native?.lanIp || '',
      airgapped: Boolean(native?.airgapped || airgapped),
    };
  }
  return {
    runtime: 'browser',
    cloudflaredAvailable: false,
    cloudflaredPath: '',
    cloudflaredVersion: '',
    lanIp: '',
    airgapped,
  };
}

/**
 * Start the live Commerce HTTP Server + optional Cloudflare Quick/Named HTTPS Tunnel.
 * Enforces Sovereign Air-Gap Lock before opening any external public tunnel or remote companion URL.
 */
export async function startCommerceTunnel({
  store,
  products = [],
  mode = DEFAULT_TUNNEL_PREFS.mode,
  port = 0,
  allowLan = DEFAULT_TUNNEL_PREFS.allowLan,
  namedToken = '',
  customPublicUrl = '',
  allowLocalTestCheckout = DEFAULT_TUNNEL_PREFS.allowLocalTestCheckout,
  webhookSecrets = {},
  gatewayCreds = {},
  companionUrl = '',
  adminToken = '',
  clearSecrets = false,
} = {}) {
  const policy = getSecurityPolicy();
  const rawModeLower = String(mode || 'local').trim().toLowerCase();
  const normalizedMode = normalizeTunnelMode(rawModeLower);
  const isExternalMode =
    EXTERNAL_TUNNEL_MODES.has(rawModeLower) || EXTERNAL_TUNNEL_MODES.has(normalizedMode);

  if (policy?.airGappedAiOnly && isExternalMode) {
    throw new Error(
      'Air-Gap Lock is active: external Cloudflare HTTPS tunnel is blocked. Use Local / LAN mode or disable Air-Gap Lock in Security & SOC 2.'
    );
  }
  if (!['local', 'quick', 'named'].includes(normalizedMode)) {
    throw new Error(`Unsupported tunnel mode '${mode}'. Expected 'quick', 'named', or 'local'.`);
  }
  if (customPublicUrl && !isSafeCustomPublicUrl(customPublicUrl)) {
    throw new Error('Custom public URL must be a valid https:// origin (e.g. https://shop.yourdomain.com).');
  }
  // Same rules as tunnel_rules.rs validate_public_origin_for_mode / validate_sandbox_checkout.
  const cleanPublicUrl = String(customPublicUrl || '').trim().replace(/\/+$/, '');
  if (normalizedMode === 'quick' && cleanPublicUrl) {
    throw new Error(
      'Cloudflare Quick Tunnel makes its own random address. Clear "Your own public HTTPS address", or use Local mode (your own server) or Named mode.'
    );
  }
  if (normalizedMode === 'named' && !cleanPublicUrl) {
    throw new Error('A Cloudflare Named Tunnel needs its public HTTPS address (the hostname you routed to the tunnel).');
  }
  if (allowLocalTestCheckout && !isSandboxCheckoutAllowed({ mode: normalizedMode, customPublicUrl: cleanPublicUrl })) {
    throw new Error(
      'Sandbox test checkout is only available in Local mode without a public address. Turn it off before going public.'
    );
  }

  const storePayload = buildTunnelStorePayload({
    store,
    products,
    allowLocalTestCheckout,
    webhookSecrets,
    gatewayCreds,
    clearSecrets,
  });

  if (isTauriRuntime()) {
    const status = await tauriInvoke('commerce_tunnel_start', {
      req: {
        mode: normalizedMode,
        port: Number(port) || 0,
        allowLan: Boolean(allowLan),
        namedToken: namedToken ? String(namedToken).trim() : null,
        customPublicUrl: cleanPublicUrl || null,
        store: storePayload,
      },
    });
    // Keep ephemeral trycloudflare.com URLs strictly separate from persistent railSettings.liveBackendUrl
    if (isPersistentPublicBackendUrl(status?.publicUrl)) {
      savePaymentRailSettings({ liveBackendUrl: status.publicUrl });
    }
    if (status?.running) {
      await saveStore({ ...store, status: 'live' }).catch(() => {});
    }
    return { runtime: 'tauri', ...status };
  }

  // Browser / Companion Live Server path (connects to local/remote Node Commerce HTTP server)
  const cleanCompanion = assertCompanionAllowedUnderAirGap(companionUrl);
  if (!cleanCompanion) {
    throw new Error(
      'Desktop Tauri runtime is required to spawn native Rust HTTP + cloudflared processes directly, or enter a Companion Live Server URL (e.g. http://127.0.0.1:8787).'
    );
  }
  const headers = { 'Content-Type': 'application/json' };
  if (adminToken) headers['X-Admin-Sync-Token'] = adminToken;

  const res = await fetch(`${cleanCompanion}/api/admin/sync`, {
    method: 'POST',
    headers,
    body: JSON.stringify(storePayload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Companion commerce server returned HTTP ${res.status}`);
  }
  const status = await fetchCompanionStatus(cleanCompanion, adminToken);
  if (isPersistentPublicBackendUrl(status?.publicUrl)) {
    savePaymentRailSettings({ liveBackendUrl: status.publicUrl });
  }
  return { runtime: 'companion', ...status };
}

/**
 * Hot-sync updated storefront HTML, catalog prices, or webhook secrets into the running server
 * without dropping the live HTTPS tunnel URL. Preserves existing non-empty server secrets unless `clearSecrets: true`.
 */
export async function syncStoreToRunningTunnel({
  store,
  products = [],
  allowLocalTestCheckout = DEFAULT_TUNNEL_PREFS.allowLocalTestCheckout,
  webhookSecrets = {},
  gatewayCreds = {},
  companionUrl = '',
  adminToken = '',
  clearSecrets = false,
} = {}) {
  const storePayload = buildTunnelStorePayload({
    store,
    products,
    allowLocalTestCheckout,
    webhookSecrets,
    gatewayCreds,
    clearSecrets,
  });

  if (isTauriRuntime()) {
    const status = await tauriInvoke('commerce_tunnel_sync_store', { store: storePayload });
    return { runtime: 'tauri', ...status };
  }

  const cleanCompanion = assertCompanionAllowedUnderAirGap(companionUrl);
  if (!cleanCompanion) return null;
  const headers = { 'Content-Type': 'application/json' };
  if (adminToken) headers['X-Admin-Sync-Token'] = adminToken;
  const res = await fetch(`${cleanCompanion}/api/admin/sync`, {
    method: 'POST',
    headers,
    body: JSON.stringify(storePayload),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.error || `Companion sync failed (HTTP ${res.status})`);
  }
  return fetchCompanionStatus(cleanCompanion, adminToken);
}

async function fetchCompanionStatus(companionUrl, adminToken = '') {
  const clean = assertCompanionAllowedUnderAirGap(companionUrl);
  const headers = adminToken ? { 'X-Admin-Sync-Token': adminToken } : {};
  const res = await fetch(`${clean}/api/admin/pulse`, { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Companion pulse failed (HTTP ${res.status})`);
  return { runtime: 'companion', ...data };
}

/**
 * Query live server/tunnel status, visitor telemetry, recent activity events, and unsynced orders.
 */
export async function getCommerceTunnelStatus({ companionUrl = '', adminToken = '' } = {}) {
  if (isTauriRuntime()) {
    const status = await tauriInvoke('commerce_tunnel_status');
    return { runtime: 'tauri', ...status };
  }
  const clean = String(companionUrl || '').trim().replace(/\/+$/, '');
  if (!clean) {
    return {
      runtime: 'browser',
      running: false,
      mode: 'stopped',
      port: 0,
      localUrl: '',
      lanUrl: '',
      publicUrl: '',
      storefrontUrl: '',
      shortQrUrl: '',
      apiBaseUrl: '',
      webhookUrls: {},
      cloudflaredRunning: false,
      tunnelError: '',
      telemetry: {
        storefrontViews: 0,
        catalogRequests: 0,
        checkoutsStarted: 0,
        webhooksVerified: 0,
        webhooksRejected: 0,
        ordersCaptured: 0,
        ordersSynced: 0,
      },
      recentEvents: [],
      pendingOrders: [],
    };
  }
  return fetchCompanionStatus(clean, adminToken);
}

/**
 * Stop the running Commerce HTTP server and cleanly terminate any `cloudflared` child process.
 */
export async function stopCommerceTunnel({ companionUrl = '', adminToken = '' } = {}) {
  if (isTauriRuntime()) {
    const status = await tauriInvoke('commerce_tunnel_stop');
    return { runtime: 'tauri', ...status };
  }
  const clean = assertCompanionAllowedUnderAirGap(companionUrl);
  if (clean) {
    const headers = adminToken ? { 'X-Admin-Sync-Token': adminToken } : {};
    await fetch(`${clean}/api/admin/stop`, { method: 'POST', headers }).catch(() => {});
  }
  return { runtime: 'browser', running: false, mode: 'stopped', pendingOrders: [], recentEvents: [] };
}

/**
 * Acknowledge synced orders back to the live HTTP server so they are never double-imported.
 */
export async function ackSyncedTunnelOrders(orderIds, { companionUrl = '', adminToken = '' } = {}) {
  if (!Array.isArray(orderIds) || !orderIds.length) return null;
  if (isTauriRuntime()) {
    return tauriInvoke('commerce_tunnel_ack_orders', { orderIds });
  }
  const clean = assertCompanionAllowedUnderAirGap(companionUrl);
  if (!clean) return null;
  const headers = { 'Content-Type': 'application/json' };
  if (adminToken) headers['X-Admin-Sync-Token'] = adminToken;
  const res = await fetch(`${clean}/api/admin/ack`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ orderIds }),
  });
  return res.ok ? res.json().catch(() => null) : null;
}

/**
 * Stream unsynced incoming tunnel orders through Sovereign Commerce's 7-gate fulfillment guardrails
 * and double-entry ledger (5% net-profit platform split) into IndexedDB/Dexie.
 * Guards every order ID with an in-flight lock and resolves orders across ALL Dexie stores so
 * switching active store in the UI never drops incoming paid orders.
 */
export async function syncIncomingTunnelOrders({
  store = null,
  stores = null,
  pendingOrders = [],
  companionUrl = '',
  adminToken = '',
} = {}) {
  if (!Array.isArray(pendingOrders) || !pendingOrders.length) {
    return { syncedCount: 0, orders: [] };
  }

  // Build lookup across active store + all stores persisted in Dexie so multi-store orders are never dropped
  const storePool = [];
  if (store) storePool.push(store);
  if (Array.isArray(stores)) {
    for (const s of stores) {
      if (s && !storePool.some((x) => x.id === s.id)) storePool.push(s);
    }
  } else {
    try {
      const dbStores = await listStores();
      for (const s of dbStores || []) {
        if (s && !storePool.some((x) => x.id === s.id)) storePool.push(s);
      }
    } catch {
      // Fall back to explicitly provided store only
    }
  }

  if (!storePool.length) {
    return { syncedCount: 0, orders: [] };
  }

  const syncedIds = [];
  const committed = [];
  const sandboxStoreIds = new Set();

  for (const incoming of pendingOrders) {
    if (!incoming?.id || incoming.status === 'AWAITING_PAYMENT') {
      continue;
    }
    if (inFlightOrderIds.has(incoming.id)) {
      continue;
    }

    const targetStore =
      storePool.find((s) => (incoming.storeId && s.id === incoming.storeId) || (incoming.storeSlug && s.slug === incoming.storeSlug)) ||
      (!incoming.storeId && !incoming.storeSlug ? store : null);

    if (!targetStore) {
      continue;
    }

    inFlightOrderIds.add(incoming.id);
    try {
      // C1b: a sandbox test order took no payment; it is saved held (never settled, never sent to
      // a supplier) and the guardrails key on its paymentMode, so nothing downstream can book it.
      const isSandboxOrder = isSandboxTestOrder(incoming);
      const isVerifiedSettled =
        !isSandboxOrder &&
        incoming.status === 'PAID_WEBHOOK_VERIFIED' &&
        incoming.settlementStatus === 'settled';

      const normalizedOrder = {
        id: incoming.id,
        storeId: targetStore.id,
        externalPaymentId: incoming.externalPaymentId || '',
        rail: incoming.rail || targetStore.primaryRail || 'square',
        subtotalCents: Number(incoming.subtotalCents) || 0,
        shippingCollectedCents: Number(incoming.shippingCollectedCents) || 0,
        taxCollectedCents: 0,
        supplierCostCents: Number(incoming.supplierCostCents) || 0,
        supplierShippingCents: Number(incoming.supplierShippingCents) || 0,
        shipping: incoming.shipping || {},
        items: (incoming.items || []).map((it) => ({
          id: it.id,
          sku: it.sku,
          title: it.title,
          variant: it.variant || 'Standard',
          quantity: Number(it.quantity) || 1,
          unitRetailCents: Number(it.unitRetailCents) || 0,
          supplierCostCents: Number(it.supplierCostCents) || 0,
          supplierShippingCents: Number(it.supplierShippingCents) || 0,
          supplier: it.supplier || 'unlinked',
        })),
        paymentMode: incoming.paymentMode || 'hosted_review',
        confirmedVia: incoming.confirmedVia || '',
        settlementStatus: isVerifiedSettled ? 'settled' : 'pending',
        createdAt: incoming.createdAtMs ? new Date(incoming.createdAtMs).toISOString() : new Date().toISOString(),
      };

      const result = await processOrderThroughGuardrails({
        store: targetStore,
        order: normalizedOrder,
        settlementStatus: isVerifiedSettled ? 'settled' : 'pending',
        autoSubmitSupplier: isVerifiedSettled && !isSandboxOrder,
      });
      committed.push(result.order);
      syncedIds.push(incoming.id);
      if (isSandboxOrder) sandboxStoreIds.add(targetStore.id);
    } finally {
      inFlightOrderIds.delete(incoming.id);
    }
  }

  // I2: sandbox test orders are capped per store so they can never flood Commerce Studio.
  for (const storeId of sandboxStoreIds) {
    await pruneSandboxTestOrders(storeId).catch(() => 0);
  }

  if (syncedIds.length > 0) {
    await ackSyncedTunnelOrders(syncedIds, { companionUrl, adminToken }).catch(() => {});
  }

  return { syncedCount: syncedIds.length, orders: committed };
}

/**
 * Build crisp scannable ISO/IEC 18004 QR targets (mandatory 4-module quiet zone) for Public HTTPS, Same-Wi-Fi LAN, and Localhost.
 */
export function buildMobileQrTargets(status, storeSlug = '') {
  const slug = status?.activeSlug || storeSlug || 'store';
  const targets = [];

  if (status?.publicUrl) {
    const url = `${String(status.publicUrl).replace(/\/+$/, '')}/s/${slug}`;
    targets.push({
      id: 'public_https',
      label: status.publicUrlSource === 'self_hosted' ? 'Public HTTPS — your own server (Any Phone / 5G)' : 'Public HTTPS via Cloudflare relay (Any Phone / 5G)',
      badge: 'HTTPS LIVE',
      url,
      fullUrl: `${String(status.publicUrl).replace(/\/+$/, '')}/${slug}/storefront/merchandise`,
      qrSvgDataUrl: qrMatrixToSvgDataUrl(url, { dark: '#020617', light: '#ffffff', quiet: 4 }),
    });
  }

  if (status?.lanUrl) {
    const url = `${String(status.lanUrl).replace(/\/+$/, '')}/s/${slug}`;
    targets.push({
      id: 'lan_wifi',
      label: 'Same Wi-Fi LAN (Zero Cloud / Air-Gap Safe)',
      badge: 'LOCAL WI-FI',
      url,
      fullUrl: `${String(status.lanUrl).replace(/\/+$/, '')}/${slug}/storefront/merchandise`,
      qrSvgDataUrl: qrMatrixToSvgDataUrl(url, { dark: '#020617', light: '#ffffff', quiet: 4 }),
    });
  }

  if (status?.localUrl) {
    const url = `${String(status.localUrl).replace(/\/+$/, '')}/s/${slug}`;
    targets.push({
      id: 'localhost',
      label: 'This PC Loopback (127.0.0.1)',
      badge: 'LOOPBACK',
      url,
      fullUrl: `${String(status.localUrl).replace(/\/+$/, '')}/${slug}/storefront/merchandise`,
      qrSvgDataUrl: qrMatrixToSvgDataUrl(url, { dark: '#020617', light: '#ffffff', quiet: 4 }),
    });
  }

  return targets;
}

/**
 * Render a high-resolution 1024×1200 printable POS / Flyer QR card PNG for a live storefront URL.
 */
// M1: PayPal / Venmo are not offered until PayPal checkout is really implemented.
export const POS_SIGN_PAYMENT_METHODS = 'Cards • Apple Pay • Google Pay • Cash App Pay';

export function renderPrintableQrSignPng({ storeName, url, badge = 'SCAN TO SHOP LIVE' }) {
  if (typeof document === 'undefined') return '';
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 1220;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#020617';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Subtle accent border
  ctx.strokeStyle = '#06b6d4';
  ctx.lineWidth = 6;
  ctx.strokeRect(28, 28, canvas.width - 56, canvas.height - 56);

  ctx.fillStyle = '#22d3ee';
  ctx.font = '700 28px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(String(badge).toUpperCase(), canvas.width / 2, 108);

  ctx.fillStyle = '#f8fafc';
  ctx.font = '800 44px system-ui, sans-serif';
  ctx.fillText(String(storeName || 'NovAura Sovereign Store').slice(0, 32), canvas.width / 2, 168);

  // White QR frame
  const qrSize = 720;
  const qrX = (canvas.width - qrSize) / 2;
  const qrY = 220;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(qrX - 24, qrY - 24, qrSize + 48, qrSize + 48);
  drawQrOnCanvas(ctx, url, qrX, qrY, qrSize, { dark: '#020617', light: '#ffffff', quiet: 4 });

  ctx.fillStyle = '#94a3b8';
  ctx.font = '600 24px monospace';
  ctx.fillText(String(url).slice(0, 56), canvas.width / 2, 1045);

  ctx.fillStyle = '#64748b';
  ctx.font = '600 22px system-ui, sans-serif';
  ctx.fillText(POS_SIGN_PAYMENT_METHODS, canvas.width / 2, 1105);

  return canvas.toDataURL('image/png');
}
