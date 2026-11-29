// commerce-live-server.mjs — Zero-dependency Node.js Live Commerce Storefront, Checkout & HMAC Webhook Server.
// Mirrors the exact routes, security headers, authoritative server-side pricing, strict paid-event allowlist,
// idempotency, and constant-time HMAC-SHA256 webhook verification of native Rust `src-tauri/src/tunnel.rs`.

import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_PUBLIC_BODY_BYTES = 256 * 1024;
const MAX_ADMIN_SYNC_BYTES = 2 * 1024 * 1024;
const STRIPE_TOLERANCE_SECS = 300;
const MAX_EVENTS = 200;
const MAX_STORED_ORDERS = 2000;
const MAX_SEEN_WEBHOOK_EVENTS = 2000;
// Status of a sandbox test order (no payment taken); mirrors pricingEngine.js SANDBOX_HOLD_STATUS.
const SANDBOX_HOLD_STATUS = 'HOLD_SANDBOX_TEST';

const STOREFRONT_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob: https:; font-src 'self' data: https:; connect-src 'self' https:; " +
  "form-action 'self' https:; frame-ancestors 'self'; object-src 'none'; base-uri 'self'";

const LOOPBACK_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeTimingEqual(aBuf, bBuf) {
  if (!Buffer.isBuffer(aBuf) || !Buffer.isBuffer(bBuf) || aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function isLoopbackOrigin(origin) {
  return typeof origin === 'string' && LOOPBACK_ORIGIN_RE.test(origin.trim());
}

// Same rules as tunnel_rules.rs `is_json_content_type` / `is_allowed_request_origin`.
export function isJsonContentType(raw) {
  if (typeof raw !== 'string') return false;
  return raw.split(';')[0].trim().toLowerCase() === 'application/json';
}

function originAuthority(raw) {
  const lower = String(raw || '').toLowerCase();
  let rest;
  let defaultPort;
  if (lower.startsWith('https://')) {
    rest = lower.slice(8);
    defaultPort = '443';
  } else if (lower.startsWith('http://')) {
    rest = lower.slice(7);
    defaultPort = '80';
  } else {
    return null;
  }
  // The strict authority regex below also rules out control characters.
  if (!rest || /[/@\s\\?#"'<>]/.test(rest)) return null;
  const m = rest.match(/^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/);
  if (!m) return null;
  const [, hostPart, port] = m;
  if (!hostPart.startsWith('[') && (hostPart.startsWith('.') || hostPart.endsWith('.') || hostPart.startsWith('-') || hostPart.endsWith('-') || hostPart.includes('..'))) {
    return null;
  }
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
  return port === undefined || port === defaultPort ? hostPart : `${hostPart}:${Number(port)}`;
}

function hostAuthority(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return originAuthority(`http://${raw.trim()}`);
}

export function isAllowedRequestOrigin(origin, hostHeader, ownOrigins = []) {
  if (origin === undefined || origin === null) return true;
  const originAuth = originAuthority(origin);
  if (!originAuth) return false;
  if (ownOrigins.map(originAuthority).some((own) => own && own === originAuth)) return true;
  const hostAuth = hostAuthority(hostHeader);
  if (!hostAuth || hostAuth !== originAuth) return false;
  // Only an IP-literal Host may vouch for itself: a hostname equal to the Origin is what a
  // DNS-rebinding page produces.
  const hostOnly = hostAuth.startsWith('[') ? hostAuth : hostAuth.replace(/:\d+$/, '');
  return hostOnly.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostOnly);
}

function detectLanIp() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
  }
  return '';
}

function verifyStripeSig(secret, rawBodyBuf, header, nowSecs = Math.floor(Date.now() / 1000)) {
  if (!secret || !String(secret).trim()) {
    return { ok: false, error: 'Stripe webhook secret is not configured.' };
  }
  const parts = String(header || '').split(',');
  let ts = null;
  const sigs = [];
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') ts = Number(v);
    if (k === 'v1' && v && /^[0-9a-f]+$/i.test(v) && v.length % 2 === 0) {
      sigs.push(Buffer.from(v, 'hex'));
    }
  }
  if (!Number.isFinite(ts) || !sigs.length) return { ok: false, error: 'Missing Stripe signature fields.' };
  if (Math.abs(nowSecs - ts) > STRIPE_TOLERANCE_SECS) {
    return { ok: false, error: 'Stripe webhook timestamp outside replay tolerance window.' };
  }
  const signedBuf = Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), rawBodyBuf]);
  const expected = crypto.createHmac('sha256', String(secret)).update(signedBuf).digest();
  return sigs.some((s) => safeTimingEqual(s, expected))
    ? { ok: true }
    : { ok: false, error: 'Stripe webhook HMAC-SHA256 verification failed.' };
}

function verifySquareSig(sigKey, notificationUrl, rawBodyBuf, headerB64) {
  if (!sigKey || !String(sigKey).trim()) {
    return { ok: false, error: 'Square webhook signature key is not configured.' };
  }
  const cleaned = String(headerB64 || '').trim();
  if (!cleaned) return { ok: false, error: 'Missing Square signature header.' };
  const provided = Buffer.from(cleaned, 'base64');
  const payloadBuf = Buffer.concat([Buffer.from(String(notificationUrl || ''), 'utf8'), rawBodyBuf]);
  const expected = crypto.createHmac('sha256', String(sigKey)).update(payloadBuf).digest();
  return safeTimingEqual(provided, expected)
    ? { ok: true }
    : { ok: false, error: 'Square webhook HMAC-SHA256 verification failed.' };
}

// No event-age window (mirrors tunnel_rules.rs): Square keeps the original created_at and
// redelivers failed webhooks for up to 72 h. The signature plus the bounded event-id dedup stop
// replays, and an order that is already paid never changes.
function classifyWebhookEvent(rail, evt) {
  if (rail === 'stripe') {
    const eventId = String(evt?.id || '').trim();
    const type = String(evt?.type || '');
    const obj = evt?.data?.object || {};
    const paymentStatus = String(obj.payment_status || '');
    const isPaid =
      (type === 'checkout.session.completed' && paymentStatus === 'paid') ||
      type === 'checkout.session.async_payment_succeeded';
    if (!isPaid) {
      return {
        ok: true,
        action: 'ignore',
        eventId,
        reason: `Ignored non-paid Stripe event (type='${type}', payment_status='${paymentStatus}').`,
      };
    }
    const matchedOrderId = String(obj.client_reference_id || obj.metadata?.orderId || '').trim();
    const gatewayRef = String(obj.id || '').trim();
    const amountCents = typeof obj.amount_total === 'number' && Number.isFinite(obj.amount_total)
      ? Math.round(obj.amount_total)
      : null;
    return { ok: true, action: 'mark_paid', eventId, matchedOrderId, gatewayRef, amountCents };
  }

  if (rail === 'square') {
    const eventId = String(evt?.event_id || evt?.id || '').trim();
    const type = String(evt?.type || '');
    const pay = evt?.data?.object?.payment || {};
    const status = String(pay.status || '');
    const isPaid = (type === 'payment.updated' || type === 'payment.created') && status === 'COMPLETED';
    if (!isPaid) {
      return {
        ok: true,
        action: 'ignore',
        eventId,
        reason: `Ignored non-completed Square event (type='${type}', status='${status}').`,
      };
    }
    // Our own id arrives only as reference_id; payment.order_id is SQUARE's order id and is
    // matched against the gateway ref stored at checkout, never against our order ids.
    const matchedOrderId = String(pay.reference_id || '').trim();
    const gatewayRef = String(pay.order_id || '').trim();
    const rawAmt = pay?.amount_money?.amount;
    const amountCents = typeof rawAmt === 'number' && Number.isFinite(rawAmt) ? Math.round(rawAmt) : null;
    return { ok: true, action: 'mark_paid', eventId, matchedOrderId, gatewayRef, amountCents };
  }

  return { ok: false, error: `Unsupported webhook rail '${rail}'.` };
}

function readRawBodyBuffer(req, maxBytes = MAX_PUBLIC_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(new HttpError(413, `Payload exceeds maximum size (${maxBytes} bytes).`));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('aborted', () => fail(new HttpError(400, 'Request stream aborted before completion.')));
    req.on('error', (err) => fail(new HttpError(400, err?.message || 'Stream read error.')));
  });
}

function parseJsonBody(buf) {
  const text = buf.toString('utf8');
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object') {
      throw new HttpError(400, 'JSON body must be an object.');
    }
    return parsed;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Malformed JSON request body.');
  }
}

function mergeSecretMap(incoming = {}, existing = {}, clearSecrets = false) {
  if (clearSecrets) return { ...incoming };
  const merged = { ...existing, ...incoming };
  for (const [k, prevVal] of Object.entries(existing || {})) {
    const nextVal = incoming?.[k];
    if (typeof prevVal === 'string' && prevVal.trim() !== '' && (!nextVal || !String(nextVal).trim())) {
      merged[k] = prevVal;
    }
  }
  return merged;
}

function renderCheckoutReviewHtml(storeName, order, token, allowLocalConfirm) {
  const fmt = (c) => `$${(c / 100).toFixed(2)}`;
  const itemsHtml = order.items
    .map(
      (it) =>
        `<div class="row"><div><strong>${escapeHtml(it.title)}</strong><div class="muted">${escapeHtml(it.variant)} &times; ${it.quantity}</div></div><div class="mono">${fmt(it.unitRetailCents * it.quantity)}</div></div>`
    )
    .join('');

  const confirmBlock = allowLocalConfirm
    ? `<button id="confirm-btn" data-testid="confirm-sandbox-order-btn" class="btn" type="button">Confirm Sandbox Test Order (No Card Charged)</button>
<div id="msg" class="note">Sandbox test checkout: no card is charged and no payment is taken. The store receives this as a test order, separate from real orders; it is never shipped.</div>
<script>
document.getElementById('confirm-btn').onclick = async () => {
  const btn = document.getElementById('confirm-btn');
  const msg = document.getElementById('msg');
  btn.disabled = true; btn.textContent = 'Submitting verified sandbox order...';
  try {
    const res = await fetch('/api/stores/${escapeHtml(order.storeSlug)}/confirm-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: '${escapeHtml(order.id)}', token: '${escapeHtml(token)}' })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Confirmation failed');
    window.location.href = '/checkout/success?order=' + encodeURIComponent('${escapeHtml(order.id)}') + '&token=' + encodeURIComponent('${escapeHtml(token)}');
  } catch (e) {
    btn.disabled = false; btn.textContent = 'Confirm Sandbox Test Order (No Card Charged)';
    msg.textContent = e.message || 'Could not confirm order.';
  }
};
</script>`
    : `<div class="note">Add your live Stripe / Square credentials in Sovereign Commerce Studio to accept live charges.</div>`;

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Checkout Review — ${escapeHtml(storeName)}</title>
<style>
body{font-family:system-ui,sans-serif;background:#020617;color:#f8fafc;margin:0;padding:24px;display:flex;justify-content:center}
.card{max-width:480px;width:100%;background:#0f172a;border:1px solid #1e293b;border-radius:18px;padding:24px;display:flex;flex-direction:column;gap:14px}
.badge{display:inline-block;font-size:11px;font-family:monospace;padding:4px 10px;border-radius:999px;background:rgba(6,182,212,.15);color:#22d3ee;border:1px solid rgba(6,182,212,.35)}
.row{display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid #1e293b;font-size:14px}
.muted{color:#94a3b8;font-size:12px}.mono{font-family:monospace;font-weight:700}
.btn{width:100%;padding:13px;border-radius:12px;border:none;background:#06b6d4;color:#020617;font-weight:800;font-size:14px;cursor:pointer}
.note{font-size:12px;line-height:1.5;color:#fcd34d;background:rgba(245,158,11,.1);border:1px solid rgba(245,158,11,.35);border-radius:10px;padding:10px 12px}
</style></head><body>
<div class="card">
  <div><span class="badge">SOVEREIGN LIVE CHECKOUT REVIEW</span></div>
  <h1 style="margin:0;font-size:20px">${escapeHtml(storeName)}</h1>
  <div class="muted mono" data-testid="review-order-id">Order ${escapeHtml(order.id)} &bull; Rail: ${escapeHtml(order.rail.toUpperCase())}</div>
  <div>${itemsHtml}</div>
  <div class="row"><span>Shipping</span><span class="mono">${fmt(order.shippingCollectedCents)}</span></div>
  <div class="row" style="font-size:16px;font-weight:800"><span>Total</span><span class="mono" style="color:#22d3ee">${fmt(order.grossCents)}</span></div>
  <div class="muted">Ship to: ${escapeHtml(order.shipping.name)}, ${escapeHtml(order.shipping.address1)}, ${escapeHtml(order.shipping.city)} ${escapeHtml(order.shipping.state)} ${escapeHtml(order.shipping.postalCode)} (${escapeHtml(order.shipping.country)})</div>
  ${confirmBlock}
</div></body></html>`;
}

// M3 (mirrors tunnel_rules.rs checkout_return_view): only a real order whose HMAC token checks out
// gets a status; anything else gets a neutral page that claims nothing and echoes no id.
export function checkoutReturnView(isSuccessRoute, order) {
  if (!isSuccessRoute) return 'cancelled';
  if (!order) return 'unverified';
  if (order.status === 'PAID_WEBHOOK_VERIFIED') return 'payment_confirmed';
  if (order.paymentMode === 'local_sandbox_test' || order.status === SANDBOX_HOLD_STATUS) return 'sandbox_recorded';
  return 'payment_processing';
}

const RETURN_VIEWS = {
  payment_confirmed: ['Payment confirmed — order received', 'Thank you. The store has your paid order and will email shipping updates.', '#10b981'],
  payment_processing: ['Payment processing', 'The payment provider has not confirmed this payment yet. You will get an email from the store once it does. Nothing more to do here.', '#f59e0b'],
  sandbox_recorded: ['Sandbox test order recorded', 'This was a test checkout: no card was charged, no payment was taken and nothing will ship.', '#94a3b8'],
  cancelled: ['Checkout cancelled', 'You left checkout before paying. You can return to the store whenever you are ready.', '#f59e0b'],
  unverified: ['Checkout status unavailable', 'We could not confirm an order from this link. If you paid, the store will email your confirmation.', '#94a3b8'],
};

function renderReturnHtml(view, orderId) {
  const [title, text, accent] = RETURN_VIEWS[view] || RETURN_VIEWS.unverified;
  const pill = view === 'unverified' || view === 'cancelled' || !orderId ? 'SOVEREIGN COMMERCE' : orderId;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;background:#020617;color:#f8fafc;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;padding:24px}.box{max-width:440px;background:#0f172a;border:1px solid #1e293b;border-radius:18px;padding:28px;text-align:center}.pill{display:inline-block;padding:4px 12px;border-radius:999px;font-family:monospace;font-size:12px;border:1px solid ${accent};color:${accent};margin-bottom:10px}</style>
</head><body><div class="box"><div class="pill" data-testid="receipt-order-id">${escapeHtml(pill)}</div><h1>${escapeHtml(title)}</h1><p style="color:#94a3b8;font-size:14px">${escapeHtml(text)}</p></div></body></html>`;
}


// Token bucket per client (mirrors tunnel_rules.rs RateLimiter): `check` returns 0 when allowed,
// otherwise the Retry-After seconds. The table is bounded to `maxKeys` clients.
export function createRateLimiter({ burst = 10, perMinute = 10, maxKeys = 4096 } = {}) {
  const capacity = Math.max(1, burst);
  const refillPerMs = Math.max(1, perMinute) / 60_000;
  const buckets = new Map();
  const refilled = (b, now) => Math.min(capacity, b.tokens + Math.max(0, now - b.last) * refillPerMs);
  return {
    size: () => buckets.size,
    check(key, now = Date.now()) {
      if (!buckets.has(key) && buckets.size >= maxKeys) {
        for (const [k, b] of buckets) if (refilled(b, now) >= capacity) buckets.delete(k);
        while (buckets.size >= maxKeys) {
          let oldestKey = null;
          let oldest = Infinity;
          for (const [k, b] of buckets) if (b.last < oldest) { oldest = b.last; oldestKey = k; }
          buckets.delete(oldestKey);
        }
      }
      const b = buckets.get(key) || { tokens: capacity, last: now };
      const available = refilled(b, now);
      if (available >= 1) {
        buckets.set(key, { tokens: available - 1, last: now });
        return 0;
      }
      buckets.set(key, { tokens: available, last: now });
      return Math.max(1, Math.ceil((1 - available) / refillPerMs / 1000));
    },
  };
}

const isIpLiteral = (v) => typeof v === 'string' && (/^\d{1,3}(\.\d{1,3}){3}$/.test(v) || (/^[0-9a-f:]+$/i.test(v) && v.includes(':')));

// Forwarded-client headers are trusted only from a loopback peer (cloudflared / own reverse proxy).
export function rateLimitClientKey(remoteAddress, headers = {}) {
  const peer = String(remoteAddress || '').replace(/^::ffff:/, '');
  const loopback = peer === '127.0.0.1' || peer === '::1' || peer.startsWith('127.');
  if (loopback) {
    const cfIp = String(headers['cf-connecting-ip'] || '').trim();
    if (isIpLiteral(cfIp)) return cfIp;
    const xff = String(headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (isIpLiteral(xff)) return xff;
  }
  return peer || 'unknown';
}

// Mirrors tunnel_rules.rs choose_order_to_evict: synced -> unpaid review-page -> sandbox tests ->
// unpaid gateway sessions. A paid order that has not synced yet is never chosen (-1).
export function chooseOrderToEvict(orders) {
  const classes = [
    (o) => o.synced,
    (o) => o.status === 'AWAITING_PAYMENT' && o.paymentMode !== 'live_gateway',
    (o) => o.paymentMode === 'local_sandbox_test' && o.status !== 'PAID_WEBHOOK_VERIFIED',
    (o) => o.status === 'AWAITING_PAYMENT',
  ];
  for (const cls of classes) {
    const idx = orders.findIndex(cls);
    if (idx !== -1) return idx;
  }
  return -1;
}

const QUEUE_FULL_ERROR = 'This store is not taking new checkouts right now: paid orders are waiting to sync to Commerce Studio.';

export function createLiveCommerceServer({
  host = '127.0.0.1',
  port = 0,
  adminToken = '',
  publicUrl = '',
  maxStoredOrders = MAX_STORED_ORDERS,
  maxPendingSandboxOrders = 25,
  checkoutRateBurst = 10,
  confirmRateBurst = 5,
} = {}) {
  const checkoutLimiter = createRateLimiter({ burst: checkoutRateBurst, perMinute: 10 });
  const confirmLimiter = createRateLimiter({ burst: confirmRateBurst, perMinute: 5 });
  // Always require a strong admin token — generate a 48-hex ephemeral token if unset (never open unauthenticated admin)
  const resolvedAdminToken =
    String(adminToken || process.env.ADMIN_SYNC_TOKEN || '').trim() ||
    crypto.randomBytes(24).toString('hex');

  const sessionSecret = crypto.randomBytes(32);
  let orderSeq = 1;
  const seenWebhookEvents = new Set();
  const seenWebhookQueue = [];

  const state = {
    running: true,
    activeSlug: '',
    stores: new Map(),
    orders: [],
    events: [],
    startedAtMs: Date.now(),
    telemetry: {
      storefrontViews: 0,
      catalogRequests: 0,
      checkoutsStarted: 0,
      webhooksVerified: 0,
      webhooksRejected: 0,
      ordersCaptured: 0,
      ordersSynced: 0,
    },
  };

  const recordSeenEvent = (dedupKey) => {
    if (!dedupKey || seenWebhookEvents.has(dedupKey)) return;
    while (seenWebhookQueue.length >= MAX_SEEN_WEBHOOK_EVENTS) {
      const oldest = seenWebhookQueue.shift();
      if (oldest) seenWebhookEvents.delete(oldest);
    }
    seenWebhookEvents.add(dedupKey);
    seenWebhookQueue.push(dedupKey);
  };

  const orderQueueHasRoom = () => state.orders.length < maxStoredOrders || chooseOrderToEvict(state.orders) !== -1;

  // Never drops a paid, unsynced order: when only those remain, the new order is refused (false).
  const pushOrderBounded = (order) => {
    while (state.orders.length >= maxStoredOrders) {
      const idx = chooseOrderToEvict(state.orders);
      if (idx === -1) return false;
      state.orders.splice(idx, 1);
    }
    state.orders.push(order);
    return true;
  };

  const pendingSandboxOrders = () =>
    state.orders.filter((o) => !o.synced && o.paymentMode === 'local_sandbox_test' && o.status === SANDBOX_HOLD_STATUS).length;

  const sendRateLimited = (res, retryAfter, what) => {
    if (res.headersSent) return;
    const buf = Buffer.from(JSON.stringify({ error: `Too many ${what} from this address. Try again in ${retryAfter} s.`, retryAfterSecs: retryAfter }), 'utf8');
    res.writeHead(429, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(buf.length),
      'Retry-After': String(retryAfter),
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
  };

  const orderToken = (id) =>
    crypto.createHmac('sha256', sessionSecret).update(`novaura:order:${id}`).digest('hex').slice(0, 32);

  const pushEvent = (kind, method, p, status, detail) => {
    if (state.events.length >= MAX_EVENTS) state.events.shift();
    state.events.push({ tsMs: Date.now(), kind, method, path: p, status, detail });
  };

  const checkAdmin = (req) => {
    const hdr = String(req.headers['x-admin-sync-token'] || '');
    return safeTimingEqual(Buffer.from(hdr, 'utf8'), Buffer.from(resolvedAdminToken, 'utf8'));
  };

  // CORS is granted ONLY on /api/admin/* and only to loopback origins (Commerce Studio running in a
  // local browser tab). Public routes grant nothing (I4, mirrors tunnel.rs): the storefront calls
  // relative /api/... on its own origin and webhooks are server-to-server.
  const resolveCorsHeaders = (req, isAdminRoute) => {
    if (!isAdminRoute) return {};
    const reqOrigin = req.headers.origin ? String(req.headers.origin).trim() : '';
    if (isLoopbackOrigin(reqOrigin)) {
      return {
        'Access-Control-Allow-Origin': reqOrigin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Sync-Token',
        Vary: 'Origin',
      };
    }
    // Never reflect non-loopback origins on /api/admin/*
    return { Vary: 'Origin' };
  };

  const sandboxForbidden = () => Boolean(String(publicUrl || '').trim());

  const ownOrigins = () => {
    const list = [`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`, `http://[::1]:${boundPort}`];
    if (host === '0.0.0.0' && lanIp) list.push(`http://${lanIp}:${boundPort}`);
    const pub = String(publicUrl || '').replace(/\/+$/, '');
    if (pub) list.push(pub);
    return list;
  };

  // Browser POSTs (checkout, sandbox confirm) must be JSON (forces a preflight cross-site, which
  // allows nothing) and come from this server's own origin.
  const assertSameOriginJsonPost = (req) => {
    if (!isJsonContentType(req.headers['content-type'])) {
      throw new HttpError(415, 'Send the request body as application/json.');
    }
    if (!isAllowedRequestOrigin(req.headers.origin, req.headers.host, ownOrigins())) {
      pushEvent('cross_origin_refused', req.method, String(req.url || ''), 403, 'Cross-site request refused');
      throw new HttpError(403, 'Cross-site requests are not accepted.');
    }
  };

  const sendJson = (res, status, data, corsHeaders = {}, headOnly = false) => {
    if (res.headersSent) return;
    const body = JSON.stringify(data);
    const buf = Buffer.from(body, 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(buf.length),
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      ...corsHeaders,
    });
    res.end(headOnly ? undefined : buf);
  };

  const sendHtml = (res, status, markup, headOnly = false) => {
    if (res.headersSent) return;
    const buf = Buffer.from(String(markup || ''), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(buf.length),
      'Content-Security-Policy': STOREFRONT_CSP,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    });
    res.end(headOnly ? undefined : buf);
  };

  let boundPort = port;
  const lanIp = detectLanIp();

  const buildPulse = () => {
    const slug = state.activeSlug;
    const store = state.stores.get(slug);
    const localUrl = `http://127.0.0.1:${boundPort}`;
    const lanUrl = host === '0.0.0.0' && lanIp ? `http://${lanIp}:${boundPort}` : '';
    const pub = String(publicUrl || '').replace(/\/+$/, '');
    const base = pub || lanUrl || localUrl;
    return {
      running: state.running,
      mode: !state.running ? 'stopped' : lanUrl ? 'lan' : 'local',
      // The companion's PUBLIC_URL is the operator's own HTTPS server in front of it (never a relay).
      publicUrlSource: pub ? 'self_hosted' : '',
      port: boundPort,
      bindHost: host,
      activeSlug: slug,
      activeStoreId: store?.storeId || '',
      activeStoreName: store?.name || '',
      localUrl,
      lanUrl,
      publicUrl: pub,
      storefrontUrl: slug ? `${base}/${slug}/storefront/merchandise` : '',
      shortQrUrl: slug ? `${base}/s/${slug}` : '',
      apiBaseUrl: slug ? `${base}/api/stores/${slug}` : '',
      webhookUrls: {
        stripe: `${base}/api/webhooks/stripe`,
        square: `${base}/api/webhooks/square`,
      },
      cloudflaredRunning: Boolean(pub && state.running),
      tunnelError: '',
      startedAtMs: state.startedAtMs,
      telemetry: { ...state.telemetry },
      recentEvents: [...state.events],
      pendingOrders: state.orders.filter((o) => !o.synced && o.status !== 'AWAITING_PAYMENT'),
    };
  };

  const server = http.createServer(async (req, res) => {
    const rawUrl = String(req.url || '/');
    const isAdminRoute = rawUrl.startsWith('/api/admin');
    const corsHeaders = resolveCorsHeaders(req, isAdminRoute);

    try {
      const lowerUrl = rawUrl.toLowerCase();
      if (rawUrl.includes('..') || lowerUrl.includes('%2e') || rawUrl.includes('\\') || rawUrl.includes('\0')) {
        return sendJson(res, 404, { error: 'Not found' }, corsHeaders);
      }

      let u;
      try {
        u = new URL(rawUrl, 'http://127.0.0.1');
      } catch {
        return sendJson(res, 400, { error: 'Malformed request URL.' }, corsHeaders);
      }
      const pathname = u.pathname.replace(/\/+$/, '') || '/';
      const method = (req.method || 'GET').toUpperCase();
      const isHead = method === 'HEAD';
      const isAdminPath = pathname.startsWith('/api/admin');

      if (isAdminPath && req.headers.origin && !isLoopbackOrigin(String(req.headers.origin))) {
        return sendJson(res, 403, { error: 'Cross-origin admin requests are restricted to loopback origins.' }, corsHeaders);
      }

      if (method === 'OPTIONS') {
        res.writeHead(204, corsHeaders);
        return res.end();
      }

      if ((method === 'GET' || isHead) && (pathname === '/health' || pathname === '/api/health')) {
        return sendJson(
          res,
          200,
          { ok: true, running: state.running, activeSlug: state.activeSlug, views: state.telemetry.storefrontViews },
          corsHeaders,
          isHead
        );
      }

      // Admin Sync / Pulse / Ack / Stop endpoints (strictly authenticated + loopback CORS only)
      if (pathname === '/api/admin/sync' && method === 'POST') {
        if (!checkAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized admin sync token' }, corsHeaders);
        const rawBuf = await readRawBodyBuffer(req, MAX_ADMIN_SYNC_BYTES);
        const payload = parseJsonBody(rawBuf);
        const slug = String(payload.slug || '').trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]?$/.test(slug)) {
          return sendJson(res, 400, { error: 'Invalid store slug' }, corsHeaders);
        }
        // I1: sandbox test checkout (no charge) is for local testing only — never on a public storefront.
        if (payload.allowLocalTestCheckout && sandboxForbidden()) {
          return sendJson(res, 400, { error: 'Sandbox test checkout is only available without a public address. Turn it off before going public.' }, corsHeaders);
        }
        const prev = state.stores.get(slug);
        const clearSecrets = Boolean(payload.clearSecrets);
        const mergedStore = {
          ...payload,
          slug,
          webhookSecrets: mergeSecretMap(payload.webhookSecrets || {}, prev?.webhookSecrets || {}, clearSecrets),
          gatewayCreds: mergeSecretMap(payload.gatewayCreds || {}, prev?.gatewayCreds || {}, clearSecrets),
        };
        state.running = true;
        state.activeSlug = slug;
        state.stores.set(slug, mergedStore);
        pushEvent('store_synced', 'POST', `/s/${slug}`, 200, `Storefront synced (${slug})`);
        return sendJson(res, 200, { ok: true, slug, running: true }, corsHeaders);
      }

      if (pathname === '/api/admin/pulse' && method === 'GET') {
        if (!checkAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized' }, corsHeaders);
        return sendJson(res, 200, buildPulse(), corsHeaders);
      }

      if (pathname === '/api/admin/ack' && method === 'POST') {
        if (!checkAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized' }, corsHeaders);
        const body = parseJsonBody(await readRawBodyBuffer(req, MAX_PUBLIC_BODY_BYTES));
        const ids = new Set(Array.isArray(body.orderIds) ? body.orderIds : []);
        let syncedNow = 0;
        for (const ord of state.orders) {
          if (!ord.synced && ids.has(ord.id)) {
            ord.synced = true;
            syncedNow += 1;
          }
        }
        state.telemetry.ordersSynced += syncedNow;
        return sendJson(res, 200, buildPulse(), corsHeaders);
      }

      if (pathname === '/api/admin/stop' && method === 'POST') {
        if (!checkAdmin(req)) return sendJson(res, 401, { error: 'Unauthorized' }, corsHeaders);
        state.running = false;
        // M4: a later start must not keep serving stores published before Stop. Orders stay, so
        // paid orders that have not synced yet are never lost.
        state.stores.clear();
        state.activeSlug = '';
        return sendJson(res, 200, { ok: true, running: false }, corsHeaders);
      }

      // Public routes must return 503 whenever server is stopped
      if (!state.running) {
        return sendJson(res, 503, { error: 'Commerce server is currently stopped.' }, corsHeaders, isHead);
      }

      // Storefront HTML routes: /, /s/<slug>, /<slug>/storefront/merchandise
      if (method === 'GET' || isHead) {
        const mShort = pathname.match(/^\/s\/([a-z0-9-]+)$/);
        const mSub = pathname.match(/^\/([a-z0-9-]+)\/storefront(?:\/merchandise)?$/);
        const targetSlug =
          pathname === '/' ? state.activeSlug : mShort ? mShort[1] : mSub ? mSub[1] : null;
        if (targetSlug && state.stores.has(targetSlug)) {
          if (!isHead) {
            state.telemetry.storefrontViews += 1;
            pushEvent('view', method, pathname, 200, `Storefront served (${targetSlug})`);
          }
          return sendHtml(res, 200, state.stores.get(targetSlug).html, isHead);
        }
      }

      if (method === 'GET') {
        const mCat = pathname.match(/^\/api\/stores\/([a-z0-9-]+)\/catalog$/);
        if (mCat && state.stores.has(mCat[1])) {
          const st = state.stores.get(mCat[1]);
          state.telemetry.catalogRequests += 1;
          pushEvent('catalog', 'GET', pathname, 200, `Catalog JSON (${st.slug})`);
          return sendJson(
            res,
            200,
            {
              slug: st.slug,
              name: st.name,
              primaryRail: st.primaryRail,
              products: (st.products || []).map((p) => ({
                id: p.id,
                sku: p.sku,
                title: p.title,
                category: p.category,
                description: p.description,
                retailCents: p.retailCents,
                shippingCents: p.shippingCents,
                variants: p.variants,
                image: p.image,
              })),
            },
            corsHeaders
          );
        }

        if (pathname === '/checkout/review') {
          const oid = u.searchParams.get('order') || '';
          const tok = u.searchParams.get('token') || '';
          const expected = orderToken(oid);
          const ord = state.orders.find((o) => o.id === oid);
          if (!ord || !safeTimingEqual(Buffer.from(expected, 'utf8'), Buffer.from(tok, 'utf8'))) {
            return sendJson(res, 403, { error: 'Invalid or expired checkout review link.' }, corsHeaders);
          }
          const st = state.stores.get(ord.storeSlug);
          return sendHtml(
            res,
            200,
            renderCheckoutReviewHtml(st?.name || 'Sovereign Store', ord, tok, Boolean(st?.allowLocalTestCheckout))
          );
        }

        if (pathname === '/checkout/success' || pathname === '/checkout/cancel') {
          const oid = u.searchParams.get('order') || '';
          const tok = u.searchParams.get('token') || '';
          const found = state.orders.find((o) => o.id === oid);
          const verified =
            found && tok && safeTimingEqual(Buffer.from(orderToken(oid), 'utf8'), Buffer.from(tok, 'utf8')) ? found : null;
          const view = checkoutReturnView(pathname === '/checkout/success', verified);
          return sendHtml(res, 200, renderReturnHtml(view, verified ? verified.id : ''));
        }
      }

      // Checkout Creation (authoritative server-side pricing)
      const mCheckout = pathname.match(/^\/api\/stores\/([a-z0-9-]+)\/checkout$/);
      if (method === 'POST' && mCheckout) {
        assertSameOriginJsonPost(req);
        const checkoutRetry = checkoutLimiter.check(rateLimitClientKey(req.socket?.remoteAddress, req.headers));
        if (checkoutRetry) {
          pushEvent('rate_limited', 'POST', pathname, 429, 'Checkout rate limit');
          return sendRateLimited(res, checkoutRetry, 'checkouts');
        }
        if (!orderQueueHasRoom()) return sendJson(res, 503, { error: QUEUE_FULL_ERROR }, corsHeaders);
        const store = state.stores.get(mCheckout[1]);
        if (!store) return sendJson(res, 404, { error: 'Store not found' }, corsHeaders);
        const body = parseJsonBody(await readRawBodyBuffer(req, MAX_PUBLIC_BODY_BYTES));
        const rail = String(body.rail || store.primaryRail || 'square').toLowerCase();
        if (!['square', 'stripe'].includes(rail)) {
          return sendJson(res, 400, { error: 'Unsupported payment rail. Choose Square or Stripe.' }, corsHeaders);
        }
        const rawShip = body.shipping && typeof body.shipping === 'object' ? body.shipping : {};
        const shipping = {
          name: String(rawShip.name || '').trim().slice(0, 120),
          email: String(rawShip.email || '').trim().slice(0, 160),
          phone: String(rawShip.phone || '').trim().slice(0, 40),
          address1: String(rawShip.address1 || '').trim().slice(0, 200),
          city: String(rawShip.city || '').trim().slice(0, 100),
          state: String(rawShip.state || '').trim().slice(0, 80),
          postalCode: String(rawShip.postalCode || '').trim().slice(0, 32),
          country: String(rawShip.country || 'US').trim().toUpperCase(),
        };
        const reqItems = Array.isArray(body.items) ? body.items : [];
        if (!shipping.name || !shipping.address1 || !shipping.city || !shipping.postalCode) {
          return sendJson(res, 400, { error: 'Complete shipping address is required.' }, corsHeaders);
        }
        if (!/^[A-Z]{2}$/.test(shipping.country)) {
          return sendJson(res, 400, { error: 'Shipping country must be a 2-letter ISO code.' }, corsHeaders);
        }
        if (!reqItems.length || reqItems.length > 50) {
          return sendJson(res, 400, { error: 'Checkout requires 1..50 cart items.' }, corsHeaders);
        }

        let subtotalCents = 0;
        let shippingCollectedCents = 0;
        let supplierCostCents = 0;
        let supplierShippingCents = 0;
        const pricedItems = [];

        for (const rawIt of reqItems) {
          if (!rawIt || typeof rawIt !== 'object') {
            return sendJson(res, 400, { error: 'Invalid cart item.' }, corsHeaders);
          }
          const cat = (store.products || []).find((p) => p.id === rawIt.id || (rawIt.sku && p.sku === rawIt.sku));
          if (!cat) return sendJson(res, 400, { error: 'Cart contains an unrecognized product ID.' }, corsHeaders);
          const rawQty = rawIt.quantity === undefined ? 1 : rawIt.quantity;
          if (typeof rawQty !== 'number' || !Number.isInteger(rawQty) || rawQty < 1 || rawQty > 99) {
            return sendJson(res, 400, { error: 'Item quantity must be an integer between 1 and 99.' }, corsHeaders);
          }
          const qty = rawQty;
          const unitRetail = Math.max(100, Math.round(Number(cat.retailCents) || 100));
          const unitShip = Math.max(0, Math.round(Number(cat.shippingCents) || 0));
          const unitSupCost = Math.max(0, Math.round(Number(cat.supplierCostCents) || 0));
          const unitSupShip = Math.max(0, Math.round(Number(cat.supplierShippingCents) || 0));
          subtotalCents += unitRetail * qty;
          shippingCollectedCents += unitShip * qty;
          supplierCostCents += unitSupCost * qty;
          supplierShippingCents += unitSupShip * qty;
          pricedItems.push({
            id: cat.id,
            sku: cat.sku,
            title: cat.title,
            variant: String(rawIt.variant || 'Standard').slice(0, 64),
            quantity: qty,
            unitRetailCents: unitRetail,
            supplierCostCents: unitSupCost,
            supplierShippingCents: unitSupShip,
            supplier: cat.supplier || 'unlinked',
          });
        }

        const grossCents = subtotalCents + shippingCollectedCents;
        const orderId = `ord_live_${Date.now()}_${orderSeq++}`;
        const tok = orderToken(orderId);
        const order = {
          id: orderId,
          storeId: store.storeId,
          storeSlug: store.slug,
          externalPaymentId: '',
          rail,
          paymentMode: 'hosted_review',
          status: 'AWAITING_PAYMENT',
          settlementStatus: 'pending',
          shipping,
          items: pricedItems,
          subtotalCents,
          shippingCollectedCents,
          grossCents,
          supplierCostCents,
          supplierShippingCents,
          createdAtMs: Date.now(),
          confirmedVia: 'checkout_initiated',
          synced: false,
        };
        if (!pushOrderBounded(order)) return sendJson(res, 503, { error: QUEUE_FULL_ERROR }, corsHeaders);
        state.telemetry.checkoutsStarted += 1;
        pushEvent('checkout', 'POST', pathname, 200, `Checkout ${orderId} (${rail}, $${(grossCents / 100).toFixed(2)})`);
        return sendJson(
          res,
          200,
          { ok: true, mode: 'hosted_review', orderId, checkoutUrl: `/checkout/review?order=${orderId}&token=${tok}` },
          corsHeaders
        );
      }

      // Single-use monotonic Local Sandbox Review Confirmation
      const mConfirm = pathname.match(/^\/api\/stores\/([a-z0-9-]+)\/confirm-local$/);
      if (method === 'POST' && mConfirm) {
        assertSameOriginJsonPost(req);
        const confirmRetry = confirmLimiter.check(rateLimitClientKey(req.socket?.remoteAddress, req.headers));
        if (confirmRetry) return sendRateLimited(res, confirmRetry, 'sandbox confirmations');
        const store = state.stores.get(mConfirm[1]);
        if (!store?.allowLocalTestCheckout || sandboxForbidden()) {
          return sendJson(res, 403, { error: 'Local sandbox test confirmation is disabled.' }, corsHeaders);
        }
        const body = parseJsonBody(await readRawBodyBuffer(req, MAX_PUBLIC_BODY_BYTES));
        const ord = state.orders.find((o) => o.id === body.orderId && o.storeSlug === store.slug);
        const expected = orderToken(body.orderId || '');
        if (!ord || !safeTimingEqual(Buffer.from(expected, 'utf8'), Buffer.from(String(body.token || ''), 'utf8'))) {
          return sendJson(res, 401, { error: 'Invalid checkout confirmation token.' }, corsHeaders);
        }
        if (ord.status !== 'AWAITING_PAYMENT') {
          return sendJson(
            res,
            409,
            { error: 'Order has already been confirmed or paid; confirmation token is single-use.' },
            corsHeaders
          );
        }
        if (pendingSandboxOrders() >= maxPendingSandboxOrders) {
          return sendJson(
            res,
            429,
            { error: 'Too many sandbox test orders are waiting to sync. Open Commerce Studio to sync them first.' },
            corsHeaders
          );
        }
        ord.paymentMode = 'local_sandbox_test';
        ord.status = SANDBOX_HOLD_STATUS;
        ord.settlementStatus = 'pending';
        ord.confirmedVia = 'local_sandbox_hmac';
        ord.externalPaymentId = `sandbox_${ord.id}`;
        ord.synced = false;
        state.telemetry.ordersCaptured += 1;
        pushEvent('order_sandbox', 'POST', pathname, 200, `Sandbox test order ${ord.id} recorded (no payment)`);
        return sendJson(res, 200, { ok: true, orderId: ord.id, status: ord.status }, corsHeaders);
      }

      // Verified Payment Webhooks (Stripe / Square) with strict paid-event allowlist & idempotency.
      // M1: no PayPal route until PayPal is really implemented (no made-up token header).
      const mWh = pathname.match(/^\/api\/webhooks\/(stripe|square)$/);
      if (method === 'POST' && mWh) {
        const rail = mWh[1];
        const rawBuf = await readRawBodyBuffer(req, MAX_PUBLIC_BODY_BYTES);
        const nowSecs = Math.floor(Date.now() / 1000);

        // Multi-store signature verification: active store first, then any other store in state.stores
        const candidateSecrets = [];
        const activeStore = state.stores.get(state.activeSlug);
        if (activeStore) candidateSecrets.push(activeStore.webhookSecrets || {});
        for (const [slugKey, st] of state.stores.entries()) {
          if (slugKey !== state.activeSlug) candidateSecrets.push(st.webhookSecrets || {});
        }
        if (!candidateSecrets.length) candidateSecrets.push({});

        let verifiedCheck = { ok: false, error: `${rail} webhook secret is not configured.` };
        for (const secrets of candidateSecrets) {
          let check;
          if (rail === 'stripe') {
            check = verifyStripeSig(secrets.stripeWebhookSecret, rawBuf, req.headers['stripe-signature'], nowSecs);
          } else if (rail === 'square') {
            const url =
              secrets.squareNotificationUrl ||
              `${publicUrl || `http://127.0.0.1:${boundPort}`}/api/webhooks/square`;
            check = verifySquareSig(
              secrets.squareSignatureKey,
              url,
              rawBuf,
              req.headers['x-square-hmacsha256-signature']
            );
          }
          if (check?.ok) {
            verifiedCheck = check;
            break;
          }
          if (check) verifiedCheck = check;
        }

        if (!verifiedCheck.ok) {
          state.telemetry.webhooksRejected += 1;
          pushEvent('webhook_rejected', 'POST', pathname, 401, `${rail}: ${verifiedCheck.error}`);
          return sendJson(res, 401, { error: verifiedCheck.error }, corsHeaders);
        }

        const evt = parseJsonBody(rawBuf);
        const classified = classifyWebhookEvent(rail, evt);
        if (!classified.ok) {
          state.telemetry.webhooksRejected += 1;
          pushEvent('webhook_rejected', 'POST', pathname, 401, `${rail}: ${classified.error}`);
          return sendJson(res, 401, { error: classified.error }, corsHeaders);
        }

        if (classified.action === 'ignore') {
          pushEvent('webhook_ignored', 'POST', pathname, 200, `${rail}: ${classified.reason}`);
          return sendJson(
            res,
            200,
            { ok: true, verified: true, ignored: true, rail, eventId: classified.eventId, reason: classified.reason },
            corsHeaders
          );
        }

        const effectiveEventId =
          classified.eventId ||
          `evt_${crypto.createHmac('sha256', sessionSecret).update(rawBuf).digest('hex').slice(0, 24)}`;
        const dedupKey = `${rail}:${effectiveEventId}`;
        if (seenWebhookEvents.has(dedupKey)) {
          return sendJson(
            res,
            200,
            { ok: true, verified: true, duplicate: true, rail, eventId: effectiveEventId },
            corsHeaders
          );
        }
        recordSeenEvent(dedupKey);

        const ord =
          (classified.matchedOrderId && state.orders.find((o) => o.id === classified.matchedOrderId)) ||
          (classified.gatewayRef &&
            state.orders.find((o) => o.rail === rail && o.gatewayRef && o.gatewayRef === classified.gatewayRef)) ||
          null;

        if (!ord) {
          state.telemetry.webhooksVerified += 1;
          pushEvent('webhook_verified', 'POST', pathname, 200, `${rail} HMAC verified (no matching order: ${effectiveEventId})`);
          return sendJson(
            res,
            200,
            { ok: true, verified: true, matched: false, rail, eventId: effectiveEventId },
            corsHeaders
          );
        }

        // Monotonic guard: NEVER overwrite an order already PAID_WEBHOOK_VERIFIED
        if (ord.status === 'PAID_WEBHOOK_VERIFIED') {
          return sendJson(
            res,
            200,
            { ok: true, verified: true, duplicate: true, rail, eventId: effectiveEventId },
            corsHeaders
          );
        }

        // Verify paid amount covers authoritative server grossCents when reported
        if (classified.amountCents !== null && classified.amountCents < ord.grossCents) {
          const reason = `Paid amount (${classified.amountCents}) is below authoritative order total (${ord.grossCents}).`;
          pushEvent('webhook_amount_mismatch', 'POST', pathname, 200, `${rail}: ${reason}`);
          return sendJson(
            res,
            200,
            { ok: true, verified: true, ignored: true, rail, eventId: effectiveEventId, reason },
            corsHeaders
          );
        }

        ord.externalPaymentId = effectiveEventId;
        ord.paymentMode = 'live_gateway';
        ord.status = 'PAID_WEBHOOK_VERIFIED';
        ord.settlementStatus = 'settled';
        ord.confirmedVia = `${rail}_hmac_verified`;
        ord.synced = false;
        state.telemetry.webhooksVerified += 1;
        state.telemetry.ordersCaptured += 1;
        pushEvent('webhook_verified', 'POST', pathname, 200, `${rail} HMAC verified (${effectiveEventId})`);
        return sendJson(
          res,
          200,
          { ok: true, verified: true, matched: true, rail, eventId: effectiveEventId },
          corsHeaders
        );
      }

      return sendJson(res, 404, { error: 'Not found' }, corsHeaders);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      const msg = err instanceof HttpError ? err.message : 'Internal server error';
      if (!res.headersSent) {
        return sendJson(res, status, { error: msg }, corsHeaders);
      }
      res.end();
    }
  });

  return {
    server,
    state,
    adminToken: resolvedAdminToken,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          boundPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve({
            port: boundPort,
            url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${boundPort}`,
            adminToken: resolvedAdminToken,
          });
        });
      });
    },
    stop() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// Run standalone if invoked directly via `node scripts/commerce-live-server.mjs`.
// Compare file URLs, not raw paths: the URL form percent-encodes spaces, so a raw-path
// suffix check never matches from a folder like "novaura OS soveriegn".
export function isInvokedDirectly(moduleUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const invoked = pathToFileURL(path.resolve(argv1)).href;
    return process.platform === 'win32'
      ? invoked.toLowerCase() === String(moduleUrl).toLowerCase()
      : invoked === moduleUrl;
  } catch {
    return false;
  }
}

if (isInvokedDirectly()) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '127.0.0.1';
  const srv = createLiveCommerceServer({
    host,
    port,
    adminToken: process.env.ADMIN_SYNC_TOKEN || '',
    publicUrl: process.env.PUBLIC_URL || '',
  });
  const info = await srv.start();
  console.log(`NovAura Sovereign Live Commerce Companion Server listening on ${info.url}`);
  console.log(`Admin Sync Token (X-Admin-Sync-Token): ${info.adminToken}`);
}
