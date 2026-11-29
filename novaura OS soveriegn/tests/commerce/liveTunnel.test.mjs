import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { db } from '../../src/database/sovereignDatabase.js';
import {
  createBlankStore,
  saveStore,
  saveProduct,
  listStoreOrders,
  listLedgerEntries,
  processOrderThroughGuardrails,
  refundStoreOrder,
  releaseHeldStoreOrder,
} from '../../src/services/commerce/commerceStoreService.js';
import {
  buildTunnelStorePayload,
  startCommerceTunnel,
  syncStoreToRunningTunnel,
  getCommerceTunnelStatus,
  syncIncomingTunnelOrders,
  buildMobileQrTargets,
  getTunnelPreferences,
  saveTunnelPreferences,
  isPublicTunnelMode,
  POS_SIGN_PAYMENT_METHODS,
} from '../../src/services/commerce/tunnelService.js';
import {
  buildStandaloneStorefrontHtml,
  isSafeCheckoutRedirectUrl,
  sanitizeStorefrontImageUrl,
} from '../../src/services/commerce/storefrontBuilder.js';
import { evaluateFulfillmentGuardrails } from '../../src/services/commerce/pricingEngine.js';
import {
  encodeQrMatrix,
  qrMatrixToSvgDataUrl,
  computeQrPenaltyScore,
} from '../../src/services/print/qrEncoder.js';
import { getSecurityPolicy, updateSecurityPolicy } from '../../src/services/security/complianceService.js';
import { createLiveCommerceServer } from '../../scripts/commerce-live-server.mjs';

function makeMemoryTable() {
  const map = new Map();
  let seq = 1;
  return {
    async put(rec) {
      const k = rec.id ?? `id_${seq++}`;
      map.set(k, rec);
      return k;
    },
    async get(k) { return map.get(k); },
    async delete(k) { map.delete(k); },
    async bulkDelete(keys) { for (const k of keys) map.delete(k); },
    async toArray() { return Array.from(map.values()); },
    where(field) {
      return {
        equals(val) {
          const matched = () => Array.from(map.entries()).filter(([, r]) => r?.[field] === val);
          return {
            async toArray() { return matched().map(([, r]) => r); },
            async primaryKeys() { return matched().map(([k]) => k); },
            async delete() { for (const [k] of matched()) map.delete(k); },
          };
        },
      };
    },
  };
}

function patchCommerceDb() {
  const names = ['commerce_stores', 'commerce_products', 'commerce_orders', 'commerce_ledger', 'commerce_campaigns', 'commerce_domains'];
  const saved = {};
  for (const n of names) {
    saved[n] = db[n];
    db[n] = makeMemoryTable();
  }
  return () => {
    for (const n of names) db[n] = saved[n];
  };
}

test('1. QR Encoder scales seamlessly across Versions 1-9 for long Cloudflare Quick Tunnel URLs', () => {
  const shortUrl = 'https://a.trycloudflare.com/s/tcg';
  const longUrl = 'https://crimson-nebula-orbital-9942.trycloudflare.com/neon-genesis-aether-collectibles/storefront/merchandise?ref=qr_pos_2026';

  const mShort = encodeQrMatrix(shortUrl);
  const mLong = encodeQrMatrix(longUrl);

  assert.ok(mShort.version >= 2 && mShort.version <= 5);
  assert.ok(mLong.version >= 7 && mLong.version <= 9, `Expected QR Version 7-9 for 124-byte URL, got v${mLong.version}`);
  assert.equal(mLong.size, 17 + mLong.version * 4);
  const svg = qrMatrixToSvgDataUrl(longUrl);
  assert.ok(svg.startsWith('data:image/svg+xml;charset=utf-8,'));
});

test('2. Air-Gap Lock blocks external Cloudflare Quick/Named tunnels while permitting Local/LAN mode', async () => {
  const prev = getSecurityPolicy();
  updateSecurityPolicy({ airGappedAiOnly: true });
  try {
    const store = createBlankStore({ name: 'Airgap Vault Merch' });
    await assert.rejects(
      () => startCommerceTunnel({ store, products: [], mode: 'quick' }),
      /Air-Gap Lock/i
    );
    await assert.rejects(
      () => startCommerceTunnel({ store, products: [], mode: 'named', namedToken: 'a'.repeat(48) }),
      /Air-Gap Lock/i
    );
  } finally {
    updateSecurityPolicy({ airGappedAiOnly: prev.airGappedAiOnly });
  }
});

test('3. buildTunnelStorePayload generates relative /api/stores/<slug> storefront HTML and Mobile QR targets', () => {
  const store = createBlankStore({ name: 'Solaris Cards' });
  const payload = buildTunnelStorePayload({
    store,
    products: [
      { id: 'p1', sku: 'SOL-1', title: 'Holo Booster', retailCents: 2999, supplierCostCents: 900, shippingCents: 499 },
    ],
  });
  assert.equal(payload.slug, 'solaris-cards');
  assert.ok(payload.html.includes('/api/stores/solaris-cards'), 'HTML should use same-origin relative API base');

  const targets = buildMobileQrTargets(
    {
      activeSlug: 'solaris-cards',
      publicUrl: 'https://solaris-drop-7.trycloudflare.com',
      lanUrl: 'http://192.168.1.44:8787',
      localUrl: 'http://127.0.0.1:8787',
    },
    store.slug
  );
  assert.equal(targets.length, 3);
  assert.equal(targets[0].id, 'public_https');
  assert.equal(targets[0].url, 'https://solaris-drop-7.trycloudflare.com/s/solaris-cards');
  assert.ok(targets[0].qrSvgDataUrl.startsWith('data:image/svg+xml'));
});

test('4. End-to-End Live HTTP Server: Storefront HTML, Authoritative Pricing, HMAC Webhook Auth & Dexie 5% Net-Profit Sync', async () => {
  const restoreDb = patchCommerceDb();
  const store = await saveStore(createBlankStore({ name: 'Aether Live Drop', primaryRail: 'stripe' }));
  const prod = await saveProduct({
    storeId: store.id,
    sku: 'AETH-FOIL-01',
    title: 'Mythic Foil Collector Slab',
    description: 'Graded GEM MT 10 Holographic Edition',
    retailCents: 4999,
    shippingCents: 500,
    supplierCostCents: 1400,
    supplierShippingCents: 300,
    supplier: 'unlinked',
    variants: ['First Edition', 'Alt Art'],
  });

  const stripeWebhookSecret = 'whsec_sovereign_live_test_991';
  const srv = createLiveCommerceServer({ host: '127.0.0.1', port: 0, adminToken: 'adm_test_tok' });
  const { url } = await srv.start();

  try {
    // 1. Publish store into live HTTP server via tunnelService
    const status = await startCommerceTunnel({
      store,
      products: [prod],
      mode: 'local',
      companionUrl: url,
      adminToken: 'adm_test_tok',
      allowLocalTestCheckout: true,
      webhookSecrets: { stripeWebhookSecret },
    });
    assert.equal(status.running, true);
    assert.equal(status.activeSlug, store.slug);

    // 2. Fetch live Storefront HTML & verify strict CSP + XSS-safe content + visitor counter
    const sfRes = await fetch(`${url}/s/${store.slug}`);
    assert.equal(sfRes.status, 200);
    const csp = sfRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("object-src 'none'") && !csp.includes('ipc.localhost'));
    const sfHtml = await sfRes.text();
    assert.ok(sfHtml.includes('Aether Live Drop'));

    // 3. Verify traversal attacks return 404
    const travRes = await fetch(`${url}/..%2f..%2f.env`);
    assert.equal(travRes.status, 404);

    // 4. Verify public catalog NEVER leaks supplier wholesale cost
    const catRes = await fetch(`${url}/api/stores/${store.slug}/catalog`);
    const catJson = await catRes.json();
    assert.equal(catJson.products.length, 1);
    assert.equal(catJson.products[0].supplierCostCents, undefined);

    // 5. Submit Checkout with TAMPERED client price ($0.01) — server MUST enforce authoritative $49.99!
    const coRes = await fetch(`${url}/api/stores/${store.slug}/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rail: 'stripe',
        shipping: {
          name: 'Alex Mercer',
          email: 'alex@example.com',
          address1: '742 Evergreen Terrace',
          city: 'Austin',
          state: 'TX',
          postalCode: '78701',
          country: 'US',
        },
        items: [{ id: prod.id, sku: prod.sku, quantity: 2, variant: 'First Edition', retailCents: 1 }],
      }),
    });
    assert.equal(coRes.status, 200);
    const coJson = await coRes.json();
    assert.equal(coJson.ok, true);
    assert.ok(coJson.checkoutUrl.startsWith('/checkout/review?order='));

    // 6. Unsigned / tampered Stripe webhook MUST fail with HTTP 401
    const rawWebhook = JSON.stringify({
      id: 'evt_stripe_verified_777',
      type: 'checkout.session.completed',
      data: { object: { client_reference_id: coJson.orderId, payment_status: 'paid', amount_total: 10998 } },
    });
    const badWh = await fetch(`${url}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': 't=123,v1=deadbeef' },
      body: rawWebhook,
    });
    assert.equal(badWh.status, 401);

    // 7. Cryptographically signed Stripe HMAC-SHA256 webhook MUST succeed (HTTP 200)
    const nowTs = Math.floor(Date.now() / 1000);
    const sigHex = crypto
      .createHmac('sha256', stripeWebhookSecret)
      .update(`${nowTs}.${rawWebhook}`)
      .digest('hex');
    const goodWh = await fetch(`${url}/api/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Stripe-Signature': `t=${nowTs},v1=${sigHex}`,
      },
      body: rawWebhook,
    });
    assert.equal(goodWh.status, 200);
    const goodWhJson = await goodWh.json();
    assert.equal(goodWhJson.verified, true);

    // 8. Pull pulse & stream verified order into Dexie commerce_orders + commerce_ledger (5% split!)
    const pulse = await getCommerceTunnelStatus({ companionUrl: url, adminToken: 'adm_test_tok' });
    assert.equal(pulse.telemetry.storefrontViews, 1);
    assert.equal(pulse.telemetry.webhooksRejected, 1);
    assert.equal(pulse.telemetry.webhooksVerified, 1);
    assert.equal(pulse.pendingOrders.length, 1);
    // Authoritative server total for 2x ($49.99 + $5.00 ship) = 10998 cents (NOT tampered 2 cents!)
    assert.equal(pulse.pendingOrders[0].subtotalCents, 9998);
    assert.equal(pulse.pendingOrders[0].grossCents, 10998);

    const syncRes = await syncIncomingTunnelOrders({
      store,
      pendingOrders: pulse.pendingOrders,
      companionUrl: url,
      adminToken: 'adm_test_tok',
    });
    assert.equal(syncRes.syncedCount, 1);

    const dbOrders = await listStoreOrders(store.id);
    const dbLedger = await listLedgerEntries(store.id);
    assert.equal(dbOrders.length, 1);
    assert.equal(dbOrders[0].status, 'PAID_READY_TO_FULFILL');
    const feeEntry = dbLedger.find((e) => e.type === 'platform_profit_fee_5pct');
    assert.ok(feeEntry && feeEntry.amountCents > 0, '5% net-profit platform split ledger entry must be written');

    // Verify order was ACKed so subsequent pulse returns 0 pendingOrders
    const pulseAfter = await getCommerceTunnelStatus({ companionUrl: url, adminToken: 'adm_test_tok' });
    assert.equal(pulseAfter.pendingOrders.length, 0);
    assert.equal(pulseAfter.telemetry.ordersSynced, 1);
  } finally {
    await srv.stop();
    restoreDb();
  }
});

// ── Adversarial Wave A Regression Suite (P3-C1..C7, P3-H1..H8, M1..M5) ───────

function signStripe(secret, rawBody, ts = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

function signSquare(sigKey, notificationUrl, rawBody) {
  return crypto.createHmac('sha256', sigKey).update(`${notificationUrl}${rawBody}`).digest('base64');
}

test('5. P3-C1: Non-paid Stripe webhooks ignored, underpaid rejected, duplicate & multi-event idempotent & non-destructive', async () => {
  const restoreDb = patchCommerceDb();
  const store = await saveStore(createBlankStore({ name: 'Idempotency Vault', primaryRail: 'stripe' }));
  const prod = await saveProduct({
    storeId: store.id,
    sku: 'IDEM-01',
    title: 'Obsidian Keycap Set',
    retailCents: 6000,
    shippingCents: 500,
    supplierCostCents: 1800,
    supplierShippingCents: 300,
    supplier: 'unlinked',
  });

  const whSecret = 'whsec_adversarial_c1_secret';
  const srv = createLiveCommerceServer({ host: '127.0.0.1', port: 0, adminToken: 'tok_c1' });
  const { url } = await srv.start();

  try {
    await startCommerceTunnel({
      store,
      products: [prod],
      mode: 'local',
      companionUrl: url,
      adminToken: 'tok_c1',
      allowLocalTestCheckout: true,
      webhookSecrets: { stripeWebhookSecret: whSecret },
    });

    // Create checkout ($65.00 gross)
    const coRes = await fetch(`${url}/api/stores/${store.slug}/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rail: 'stripe',
        shipping: { name: 'Dana', address1: '1 Main St', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' },
        items: [{ id: prod.id, quantity: 1 }],
      }),
    });
    const coJson = await coRes.json();
    const orderId = coJson.orderId;
    const reviewToken = new URL(coJson.checkoutUrl, url).searchParams.get('token');

    // Negative qty & non-integer qty MUST be rejected with 400
    const badQtyRes = await fetch(`${url}/api/stores/${store.slug}/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rail: 'stripe',
        shipping: { name: 'Dana', address1: '1 Main St', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' },
        items: [{ id: prod.id, quantity: -5 }],
      }),
    });
    assert.equal(badQtyRes.status, 400);

    // Every non-paid Stripe event MUST be ignored with 200 { ignored: true } and ZERO order mutation
    const hostileEvents = [
      { id: 'evt_exp', type: 'checkout.session.expired', data: { object: { client_reference_id: orderId } } },
      { id: 'evt_fail', type: 'payment_intent.payment_failed', data: { object: { client_reference_id: orderId } } },
      { id: 'evt_ref', type: 'charge.refunded', data: { object: { client_reference_id: orderId } } },
      { id: 'evt_disp', type: 'charge.dispute.created', data: { object: { client_reference_id: orderId } } },
      { id: 'evt_unpaid', type: 'checkout.session.completed', data: { object: { client_reference_id: orderId, payment_status: 'unpaid', amount_total: 6500 } } },
      { id: 'evt_underpaid', type: 'checkout.session.completed', data: { object: { client_reference_id: orderId, payment_status: 'paid', amount_total: 100 } } },
    ];

    for (const evt of hostileEvents) {
      const raw = JSON.stringify(evt);
      const r = await fetch(`${url}/api/webhooks/stripe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(whSecret, raw) },
        body: raw,
      });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.ignored, true, `Expected ${evt.id} to be ignored`);
    }

    let pulse = await getCommerceTunnelStatus({ companionUrl: url, adminToken: 'tok_c1' });
    assert.equal(pulse.telemetry.ordersCaptured, 0, 'Ignored/hostile events must never increment ordersCaptured');
    assert.equal(pulse.pendingOrders.length, 0, 'AWAITING_PAYMENT order must not appear in pendingOrders');

    // Now send authentic paid webhook
    const paidRaw = JSON.stringify({
      id: 'evt_paid_real_1',
      type: 'checkout.session.completed',
      data: { object: { client_reference_id: orderId, payment_status: 'paid', amount_total: 6500 } },
    });
    const paidRes = await fetch(`${url}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(whSecret, paidRaw) },
      body: paidRaw,
    });
    assert.equal(paidRes.status, 200);
    const paidJson = await paidRes.json();
    assert.equal(paidJson.matched, true);

    // Sync into Dexie
    pulse = await getCommerceTunnelStatus({ companionUrl: url, adminToken: 'tok_c1' });
    assert.equal(pulse.pendingOrders.length, 1);
    const synced = await syncIncomingTunnelOrders({
      store,
      pendingOrders: pulse.pendingOrders,
      companionUrl: url,
      adminToken: 'tok_c1',
    });
    assert.equal(synced.syncedCount, 1);

    // Replay EXACT SAME webhook -> duplicate: true, zero mutation, zero telemetry bump
    const dupRes = await fetch(`${url}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(whSecret, paidRaw) },
      body: paidRaw,
    });
    const dupJson = await dupRes.json();
    assert.equal(dupRes.status, 200);
    assert.equal(dupJson.duplicate, true);

    // Second DIFFERENT Stripe event (async_payment_succeeded) for SAME already-paid order -> monotonic duplicate: true!
    const multiEvtRaw = JSON.stringify({
      id: 'evt_paid_second_event_2',
      type: 'checkout.session.async_payment_succeeded',
      data: { object: { client_reference_id: orderId, amount_total: 6500 } },
    });
    const multiRes = await fetch(`${url}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(whSecret, multiEvtRaw) },
      body: multiEvtRaw,
    });
    const multiJson = await multiRes.json();
    assert.equal(multiRes.status, 200);
    assert.equal(multiJson.duplicate, true);

    // Attempting /confirm-local on an already-paid order MUST return 409 Conflict (cannot downgrade!)
    const downgradeRes = await fetch(`${url}/api/stores/${store.slug}/confirm-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, token: reviewToken }),
    });
    assert.equal(downgradeRes.status, 409);

    pulse = await getCommerceTunnelStatus({ companionUrl: url, adminToken: 'tok_c1' });
    assert.equal(pulse.telemetry.ordersCaptured, 1);
    assert.equal(pulse.pendingOrders.length, 0, 'Monotonic guard must not re-dirty synced paid order');

    // Non-destructive Dexie duplicate check: re-submitting duplicate directly to processOrderThroughGuardrails
    // MUST return DUPLICATE_IGNORED WITHOUT clobbering existing PAID_READY_TO_FULFILL order or settlement!
    const beforeOrders = await listStoreOrders(store.id);
    const replayCheck = await processOrderThroughGuardrails({
      store,
      order: { ...beforeOrders[0], externalPaymentId: 'evt_different_id_same_order' },
      settlementStatus: 'settled',
      autoSubmitSupplier: false,
    });
    assert.equal(replayCheck.check.status, 'DUPLICATE_IGNORED');
    assert.equal(replayCheck.ledgerEntries.length, 0);
    const afterOrders = await listStoreOrders(store.id);
    assert.equal(afterOrders.length, 1);
    assert.equal(afterOrders[0].status, 'PAID_READY_TO_FULFILL', 'Duplicate MUST NEVER clobber real paid order!');
    assert.ok(afterOrders[0].settlement?.platformProfitFeeCents > 0, 'Existing settlement MUST remain intact');
    const ledger = await listLedgerEntries(store.id);
    assert.equal(ledger.length, 5, 'Duplicate MUST NEVER add extra ledger rows');
  } finally {
    await srv.stop();
    restoreDb();
  }
});

test('6. P3-C2: Sandbox test order is unconditionally HELD under instant_float and NEVER books revenue or 5% fees', async () => {
  const restoreDb = patchCommerceDb();
  const store = await saveStore(createBlankStore({ name: 'Sandbox Guard Store', fundingMode: 'instant_float' }));
  const prod = await saveProduct({
    storeId: store.id,
    sku: 'SBX-1',
    title: 'Collector Hoodie',
    retailCents: 7500,
    shippingCents: 600,
    supplierCostCents: 2200,
    supplierShippingCents: 400,
    supplier: 'unlinked',
  });

  const srv = createLiveCommerceServer({ host: '127.0.0.1', port: 0, adminToken: 'tok_sbx' });
  const { url } = await srv.start();

  try {
    await startCommerceTunnel({
      store,
      products: [prod],
      mode: 'local',
      companionUrl: url,
      adminToken: 'tok_sbx',
      allowLocalTestCheckout: true,
    });

    const coRes = await fetch(`${url}/api/stores/${store.slug}/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rail: 'square',
        shipping: { name: 'Sam Tester', address1: '500 Test Ave', city: 'Denver', state: 'CO', postalCode: '80202', country: 'US' },
        items: [{ id: prod.id, quantity: 1 }],
      }),
    });
    const coJson = await coRes.json();
    const token = new URL(coJson.checkoutUrl, url).searchParams.get('token');

    // First confirm-local succeeds; second replay returns 409 Conflict!
    const c1 = await fetch(`${url}/api/stores/${store.slug}/confirm-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: coJson.orderId, token }),
    });
    assert.equal(c1.status, 200);
    const c2 = await fetch(`${url}/api/stores/${store.slug}/confirm-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: coJson.orderId, token }),
    });
    assert.equal(c2.status, 409);

    const pulse = await getCommerceTunnelStatus({ companionUrl: url, adminToken: 'tok_sbx' });
    assert.equal(pulse.pendingOrders.length, 1);

    await syncIncomingTunnelOrders({
      store,
      pendingOrders: pulse.pendingOrders,
      companionUrl: url,
      adminToken: 'tok_sbx',
    });

    const orders = await listStoreOrders(store.id);
    const ledger = await listLedgerEntries(store.id);
    assert.equal(orders.length, 1);
    assert.equal(orders[0].status, 'HOLD_SANDBOX_TEST');
    assert.equal(ledger.length, 0, 'Unpaid sandbox order MUST NEVER write sale_gross or 5% fee ledger rows!');

    // Even direct guardrail check with instant_float + settled on local_sandbox_hmac MUST STILL HOLD
    const directHold = evaluateFulfillmentGuardrails({
      order: orders[0],
      fundingMode: 'instant_float',
      settlementStatus: 'settled',
    });
    assert.equal(directHold.approved, false);
    assert.equal(directHold.status, 'HOLD_SANDBOX_TEST');

    // Refunding an unpaid HOLD_* order MUST throw!
    await assert.rejects(() => refundStoreOrder({ store, order: orders[0] }), /sandbox test order|Cannot refund held/i);
  } finally {
    await srv.stop();
    restoreDb();
  }
});

test('7. P3-C3: Concurrent syncIncomingTunnelOrders calls are serialized with deterministic ledger IDs (zero duplicates)', async () => {
  const restoreDb = patchCommerceDb();
  try {
    const store = await saveStore(createBlankStore({ name: 'Concurrency Test Store' }));
    const pending = [
      {
        id: 'ord_live_race_9001',
        storeId: store.id,
        storeSlug: store.slug,
        externalPaymentId: 'evt_race_9001',
        rail: 'stripe',
        paymentMode: 'live_gateway',
        status: 'PAID_WEBHOOK_VERIFIED',
        settlementStatus: 'settled',
        confirmedVia: 'stripe_hmac_verified',
        subtotalCents: 5000,
        shippingCollectedCents: 500,
        supplierCostCents: 1400,
        supplierShippingCents: 300,
        shipping: { name: 'Race Buyer', address1: '10 Fast Ln', city: 'Miami', state: 'FL', postalCode: '33101', country: 'US' },
        items: [{ id: 'p1', sku: 'RACE-1', title: 'Race Item', quantity: 1, unitRetailCents: 5000, supplier: 'unlinked' }],
      },
    ];

    const [r1, r2, r3] = await Promise.all([
      syncIncomingTunnelOrders({ store, pendingOrders: pending }),
      syncIncomingTunnelOrders({ store, pendingOrders: pending }),
      syncIncomingTunnelOrders({ store, pendingOrders: pending }),
    ]);

    assert.equal(r1.syncedCount + r2.syncedCount + r3.syncedCount, 1, 'In-flight lock must process order exactly once');
    const orders = await listStoreOrders(store.id);
    const ledger = await listLedgerEntries(store.id);
    assert.equal(orders.length, 1);
    assert.equal(ledger.length, 5);
    assert.ok(ledger.some((l) => l.id === 'ord_live_race_9001:platform_profit_fee_5pct'));
  } finally {
    restoreDb();
  }
});

test('8. P3-H3: Open redirect (//evil.com, /\\evil.com, javascript:, untrusted https) & unsafe image schemes blocked', () => {
  assert.equal(isSafeCheckoutRedirectUrl('/checkout/review?order=ord_1&token=abc'), true);
  assert.equal(isSafeCheckoutRedirectUrl('https://checkout.stripe.com/c/pay/cs_test_123'), true);
  assert.equal(isSafeCheckoutRedirectUrl('https://square.link/u/xyz123'), true);
  // M1: PayPal is not a live checkout rail, so its hosts are no longer an allowed redirect.
  assert.equal(isSafeCheckoutRedirectUrl('https://www.paypal.com/checkoutnow?token=123'), false);

  // Hostile open-redirect vectors MUST ALL be blocked
  assert.equal(isSafeCheckoutRedirectUrl('//evil.com/phish'), false);
  assert.equal(isSafeCheckoutRedirectUrl('/\\evil.com/phish'), false);
  assert.equal(isSafeCheckoutRedirectUrl('javascript:alert(1)'), false);
  assert.equal(isSafeCheckoutRedirectUrl('https://evil.com/checkout'), false);
  assert.equal(isSafeCheckoutRedirectUrl('https://checkout.stripe.com@evil.com/steal'), false);
  assert.equal(isSafeCheckoutRedirectUrl('http://checkout.stripe.com/insecure'), false);

  // Unsafe image URIs stripped
  assert.equal(sanitizeStorefrontImageUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeStorefrontImageUrl('data:image/svg+xml;base64,PHN2Zz4='), '');
  assert.equal(sanitizeStorefrontImageUrl('https://cdn.example.com/item.webp'), 'https://cdn.example.com/item.webp');

  // Built storefront HTML embeds strict redirect guard and safe JSON escaping
  const html = buildStandaloneStorefrontHtml({
    store: { id: 's1', slug: 'sec-shop', name: 'Sec\u2028Shop' },
    products: [{ id: 'p1', sku: 'S1', title: 'Item', retailCents: 1999, images: ['javascript:alert(1)'] }],
    mode: 'tunnel',
    apiBaseUrl: '/api/stores/sec-shop',
  });
  assert.ok(!html.includes('javascript:alert(1)'));
  assert.ok(html.includes("btn.closest('.card')?.querySelector('[data-var]')"));
  assert.ok(html.includes('!nextUrl.startsWith(\'//\')'));
});

test('9. P3-H1: Air-Gap Lock blocks mode aliases (quick_cloudflare, named_cloudflare) and remote companion URLs', async () => {
  const prev = getSecurityPolicy();
  updateSecurityPolicy({ airGappedAiOnly: true });
  try {
    const store = createBlankStore({ name: 'AirGap Alias Shop' });
    for (const mode of ['quick', 'quick_cloudflare', 'cloudflare_quick', 'named', 'named_cloudflare', 'cloudflare_named']) {
      await assert.rejects(
        () => startCommerceTunnel({ store, products: [], mode, namedToken: 'a'.repeat(48) }),
        /Air-Gap Lock/i,
        `Expected mode '${mode}' to be blocked under Air-Gap Lock`
      );
    }
    await assert.rejects(
      () => startCommerceTunnel({ store, products: [], mode: 'local', companionUrl: 'https://remote-attacker.example.com' }),
      /Air-Gap Lock/i
    );
  } finally {
    updateSecurityPolicy({ airGappedAiOnly: prev.airGappedAiOnly });
  }
});

test('10. P3-C7 & P3-C4 & P3-H8: Companion server random adminToken, loopback-only CORS, 400/413 crash resistance, 503 stop/restart, secret preservation & Square freshness', async () => {
  const restoreDb = patchCommerceDb();
  const store = await saveStore(createBlankStore({ name: 'Hardened Companion Store', primaryRail: 'square' }));
  const prod = await saveProduct({
    storeId: store.id,
    sku: 'HC-1',
    title: 'Titanium Pen',
    retailCents: 3500,
    shippingCents: 400,
    supplierCostCents: 1000,
    supplierShippingCents: 200,
    supplier: 'unlinked',
  });

  // Omit adminToken -> server MUST generate a strong random ephemeral token (NEVER open unauthenticated admin!)
  const srv = createLiveCommerceServer({ host: '127.0.0.1', port: 0 });
  const { url, adminToken } = await srv.start();
  assert.ok(adminToken && adminToken.length >= 32, 'Must generate strong ephemeral adminToken when unset');

  try {
    // 1. Unauthenticated admin sync rejected with 401
    const unauth = await fetch(`${url}/api/admin/sync`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    // 2. Evil cross-origin admin request rejected with 403 and Origin NOT reflected
    const evilCors = await fetch(`${url}/api/admin/pulse`, {
      headers: { Origin: 'https://evil.attacker.com', 'X-Admin-Sync-Token': adminToken },
    });
    assert.equal(evilCors.status, 403);
    assert.equal(evilCors.headers.get('access-control-allow-origin'), null);

    // 3. Malformed JSON returns clean 400 (zero crash)
    const badJson = await fetch(`${url}/api/admin/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Sync-Token': adminToken },
      body: '{invalid json',
    });
    assert.equal(badJson.status, 400);

    // 4. Sync with webhook secrets, then hot-sync with empty secrets -> secrets MUST be preserved (P3-C4)!
    const sqKey = 'sq_live_sig_key_99';
    const sqUrl = `${url}/api/webhooks/square`;
    await startCommerceTunnel({
      store,
      products: [prod],
      mode: 'local',
      companionUrl: url,
      adminToken,
      webhookSecrets: { squareSignatureKey: sqKey, squareNotificationUrl: sqUrl },
    });
    await syncStoreToRunningTunnel({
      store,
      products: [prod],
      companionUrl: url,
      adminToken,
      webhookSecrets: {}, // empty on hot-sync MUST preserve sqKey!
    });

    // 5. Stop -> public storefront returns 503; Sync -> resumes 200!
    const stopRes = await fetch(`${url}/api/admin/stop`, {
      method: 'POST',
      headers: { 'X-Admin-Sync-Token': adminToken },
    });
    assert.equal(stopRes.status, 200);
    const downRes = await fetch(`${url}/s/${store.slug}`);
    assert.equal(downRes.status, 503);

    // M4: Stop cleared the published store (and its in-memory secrets), so Go Live sends them again.
    await syncStoreToRunningTunnel({ store, products: [prod], companionUrl: url, adminToken, webhookSecrets: { squareSignatureKey: sqKey, squareNotificationUrl: sqUrl } });
    const upRes = await fetch(`${url}/s/${store.slug}`);
    assert.equal(upRes.status, 200);

    // 6. N1: a signed Square event created 10 min ago (a Square retry) is VERIFIED, not rejected
    //    (it also proves the signature key survived the empty hot-sync). No order matches here.
    const staleSqBody = JSON.stringify({
      event_id: 'sq_stale_1',
      type: 'payment.updated',
      created_at: new Date(Date.now() - 600_000).toISOString(),
      data: { object: { payment: { status: 'COMPLETED', reference_id: 'ord_missing' } } },
    });
    const staleRes = await fetch(sqUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-square-hmacsha256-signature': signSquare(sqKey, sqUrl, staleSqBody),
      },
      body: staleSqBody,
    });
    assert.equal(staleRes.status, 200);
    const staleJson = await staleRes.json();
    assert.equal(staleJson.verified, true);
    assert.equal(staleJson.matched, false);

    // 7. Square webhook with fresh created_at & PENDING status is ignored (200 { ignored: true })
    const pendSqBody = JSON.stringify({
      event_id: 'sq_pend_1',
      type: 'payment.updated',
      created_at: new Date().toISOString(),
      data: { object: { payment: { status: 'PENDING', reference_id: 'ord_missing' } } },
    });
    const pendRes = await fetch(sqUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-square-hmacsha256-signature': signSquare(sqKey, sqUrl, pendSqBody),
      },
      body: pendSqBody,
    });
    assert.equal(pendRes.status, 200);
    assert.equal((await pendRes.json()).ignored, true);
  } finally {
    await srv.stop();
    restoreDb();
  }
});

test('11. M1: QR encoder enforces ISO quiet=4 default, Mask Penalty Rule N3, and safe UTF-8 boundary handling', () => {
  const qr = encodeQrMatrix('https://novaura.life');
  const svg = decodeURIComponent(qrMatrixToSvgDataUrl('https://novaura.life'));
  const expectedViewBox = qr.size + 8; // quiet = 4 on both sides -> +8
  assert.ok(svg.includes(`viewBox="0 0 ${expectedViewBox} ${expectedViewBox}"`), `Expected ISO quiet=4 viewBox ${expectedViewBox}`);

  // Rule N3: embedding finder-like 1:1:3:1:1 + 4 light modules MUST add +40 penalty
  const base = Array.from({ length: 15 }, (_, r) =>
    Uint8Array.from({ length: 15 }, (_, c) => (r + c) % 2)
  );
  const withN3 = base.map((row) => Uint8Array.from(row));
  const pat = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  for (let k = 0; k < pat.length; k++) withN3[7][k] = pat[k];
  assert.ok(computeQrPenaltyScore(withN3) >= computeQrPenaltyScore(base) + 40, 'Rule N3 must penalize 1:1:3:1:1 finder-like pattern by +40');

  // Strict mode throws RangeError when >180 UTF-8 bytes; non-strict flags truncated cleanly at UTF-8 boundary
  const emojiOverload = '🚀'.repeat(60); // 240 UTF-8 bytes (4 bytes each)
  const clamped = encodeQrMatrix(emojiOverload);
  assert.equal(clamped.truncated, true);
  assert.equal(clamped.byteLength, 240);
  assert.throws(() => encodeQrMatrix(emojiOverload, { strict: true }), RangeError);
});

// ── Pillar 3 fix wave (2026-11-27 re-verification findings) ───────────────────

const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('12. I3.3: `node scripts/commerce-live-server.mjs` starts and serves /health from a path with spaces', async () => {
  assert.ok(PROJECT_DIR.includes(' '), `test must run from a path with spaces (got ${PROJECT_DIR})`);
  const child = spawn(process.execPath, ['scripts/commerce-live-server.mjs'], {
    cwd: PROJECT_DIR,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ADMIN_SYNC_TOKEN: 'tok_direct_run_test' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  let exited = null;
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });
  child.on('exit', (code) => { exited = code; });
  try {
    let listenUrl = '';
    for (let i = 0; i < 100 && !listenUrl && exited === null; i++) {
      const m = out.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (m) listenUrl = m[1];
      else await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(listenUrl, `server never reported listening (exit=${exited}, output=${JSON.stringify(out)})`);
    const health = await fetch(`${listenUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
  } finally {
    child.kill();
  }
});

async function startCompanionStore({ name, rail = 'square', webhookSecrets = {}, allowLocalTestCheckout = false, product = {} }) {
  const restoreDb = patchCommerceDb();
  const store = await saveStore(createBlankStore({ name, primaryRail: rail }));
  const prod = await saveProduct({
    storeId: store.id,
    sku: 'FIX-1',
    title: 'Walnut Desk Tray',
    retailCents: 4999,
    shippingCents: 500,
    supplierCostCents: 1400,
    supplierShippingCents: 300,
    supplier: 'unlinked',
    ...product,
  });
  const srv = createLiveCommerceServer({ host: '127.0.0.1', port: 0 });
  const { url, adminToken } = await srv.start();
  await startCommerceTunnel({
    store,
    products: [prod],
    mode: 'local',
    companionUrl: url,
    adminToken,
    allowLocalTestCheckout,
    webhookSecrets,
  });
  const stop = async () => {
    await srv.stop();
    restoreDb();
  };
  return { store, prod, srv, url, adminToken, stop };
}

const TEST_SHIPPING = { name: 'Rowan Hale', email: 'rowan@example.com', address1: '18 Birch Row', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' };

async function createCheckout(url, slug, prodId, { rail = 'square', headers = {} } = {}) {
  const res = await fetch(`${url}/api/stores/${slug}/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ rail, shipping: TEST_SHIPPING, items: [{ id: prodId, quantity: 1 }] }),
  });
  const body = await res.json().catch(() => ({}));
  return { res, body };
}

test('13. N1/M2: a 71-hour-old signed Square retry marks the order paid; Square\'s own order id is never taken as ours', async () => {
  const sqKey = 'sq_sig_key_fix_wave';
  const ctx = await startCompanionStore({ name: 'Square Retry Store', webhookSecrets: { squareSignatureKey: sqKey } });
  try {
    const sqUrl = `${ctx.url}/api/webhooks/square`;
    const { body: co } = await createCheckout(ctx.url, ctx.store.slug, ctx.prod.id);
    assert.ok(co.orderId);

    // Square's order id that happens to equal our order id string must NOT match by our id.
    const spoofBody = JSON.stringify({
      event_id: 'sq_evt_gw_only',
      type: 'payment.updated',
      created_at: new Date().toISOString(),
      data: { object: { payment: { status: 'COMPLETED', order_id: co.orderId, amount_money: { amount: 5499 } } } },
    });
    const spoof = await fetch(sqUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-square-hmacsha256-signature': signSquare(sqKey, sqUrl, spoofBody) },
      body: spoofBody,
    });
    assert.equal(spoof.status, 200);
    assert.equal((await spoof.json()).matched, false, 'payment.order_id is Square\'s id and must never match our order id');

    // A retry delivered ~71 h after the event was created (Square keeps created_at) with our reference_id.
    const retryBody = JSON.stringify({
      event_id: 'sq_evt_retry_71h',
      type: 'payment.updated',
      created_at: new Date(Date.now() - 71 * 3600 * 1000).toISOString(),
      data: { object: { payment: { status: 'COMPLETED', reference_id: co.orderId, amount_money: { amount: 5499 } } } },
    });
    const retry = await fetch(sqUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-square-hmacsha256-signature': signSquare(sqKey, sqUrl, retryBody) },
      body: retryBody,
    });
    assert.equal(retry.status, 200, 'a signed Square retry must not be rejected for its age');
    assert.equal((await retry.json()).matched, true);
    const pulse = await getCommerceTunnelStatus({ companionUrl: ctx.url, adminToken: ctx.adminToken });
    const paid = pulse.pendingOrders.find((o) => o.id === co.orderId);
    assert.equal(paid?.status, 'PAID_WEBHOOK_VERIFIED');
  } finally {
    await ctx.stop();
  }
});

test('14. I4: public routes send no CORS grants; cross-site JSON POSTs are refused; only same-origin JSON checkouts are accepted', async () => {
  const ctx = await startCompanionStore({ name: 'Cors Guard Store', allowLocalTestCheckout: true });
  try {
    const evil = 'https://evil.example';
    const health = await fetch(`${ctx.url}/health`, { headers: { Origin: evil } });
    assert.equal(health.headers.get('access-control-allow-origin'), null, '/health must not grant CORS');

    const pre = await fetch(`${ctx.url}/api/stores/${ctx.store.slug}/checkout`, {
      method: 'OPTIONS',
      headers: { Origin: evil, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
    });
    assert.equal(pre.headers.get('access-control-allow-origin'), null, 'preflight must not allow the origin');
    assert.equal(pre.headers.get('access-control-allow-headers'), null, 'preflight must not allow headers');
    assert.equal(pre.headers.get('access-control-allow-methods'), null, 'preflight must not allow methods');

    const cross = await createCheckout(ctx.url, ctx.store.slug, ctx.prod.id, { headers: { Origin: evil } });
    assert.equal(cross.res.status, 403, 'cross-site checkout must be refused');
    assert.equal(cross.res.headers.get('access-control-allow-origin'), null);

    // A no-preflight "simple" request (text/plain) is refused before any order exists.
    const simple = await fetch(`${ctx.url}/api/stores/${ctx.store.slug}/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ rail: 'square', shipping: TEST_SHIPPING, items: [{ id: ctx.prod.id }] }),
    });
    assert.equal(simple.status, 415);

    // Same-origin page (the storefront itself) still checks out and confirms.
    const own = await createCheckout(ctx.url, ctx.store.slug, ctx.prod.id, { headers: { Origin: ctx.url } });
    assert.equal(own.res.status, 200);
    const token = new URL(own.body.checkoutUrl, ctx.url).searchParams.get('token');
    const crossConfirm = await fetch(`${ctx.url}/api/stores/${ctx.store.slug}/confirm-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: evil },
      body: JSON.stringify({ orderId: own.body.orderId, token }),
    });
    assert.equal(crossConfirm.status, 403, 'cross-site sandbox confirm must be refused');
    const pulse = await getCommerceTunnelStatus({ companionUrl: ctx.url, adminToken: ctx.adminToken });
    assert.equal(pulse.telemetry.checkoutsStarted, 1, 'only the same-origin checkout created an order');
    assert.equal(pulse.pendingOrders.length, 0, 'nothing was confirmed cross-site');
  } finally {
    await ctx.stop();
  }
});

test('15. C1b: a no-charge sandbox order can never be released, booked as a sale, or sent to a supplier', async () => {
  const restoreDb = patchCommerceDb();
  try {
    const store = await saveStore(createBlankStore({ name: 'Release Guard Store', fundingMode: 'instant_float' }));
    const sandboxIncoming = {
      id: 'ord_live_sbx_release_1',
      storeId: store.id,
      storeSlug: store.slug,
      externalPaymentId: 'sandbox_ord_live_sbx_release_1',
      rail: 'stripe',
      paymentMode: 'local_sandbox_test',
      status: 'HOLD_SANDBOX_TEST',
      settlementStatus: 'pending',
      confirmedVia: 'local_sandbox_hmac',
      subtotalCents: 2499,
      shippingCollectedCents: 499,
      supplierCostCents: 900,
      supplierShippingCents: 250,
      shipping: TEST_SHIPPING,
      // A real supplier id: if anything tried to buy, it would fail with FAILED_SUPPLIER_ERROR (no creds).
      items: [{ id: 'p1', sku: 'T-1', title: 'Studio Tee', quantity: 1, unitRetailCents: 2499, supplier: 'printful' }],
    };
    await syncIncomingTunnelOrders({ store, pendingOrders: [sandboxIncoming] });
    let [held] = await listStoreOrders(store.id);
    assert.equal(held.status, 'HOLD_SANDBOX_TEST');
    assert.equal(held.paymentMode, 'local_sandbox_test');

    // The guard is keyed on paymentMode: relabelling confirmedVia/settlement (what "Verify & Release" did) changes nothing.
    const relabelled = { ...held, confirmedVia: 'operator_manual_verified', settlementStatus: 'settled' };
    const verdict = evaluateFulfillmentGuardrails({ order: relabelled, fundingMode: 'instant_float', settlementStatus: 'settled' });
    assert.equal(verdict.approved, false);
    assert.equal(verdict.status, 'HOLD_SANDBOX_TEST');

    // The exact call the old Release button made must still hold the order and write nothing.
    const forced = await processOrderThroughGuardrails({
      store,
      order: relabelled,
      settlementStatus: 'settled',
      autoSubmitSupplier: true,
      allowHeldReeval: true,
    });
    assert.equal(forced.order.status, 'HOLD_SANDBOX_TEST');
    assert.equal(forced.ledgerEntries.length, 0);

    // The release action itself refuses sandbox orders outright.
    await assert.rejects(() => releaseHeldStoreOrder({ store, order: held }), /sandbox/i);
    [held] = await listStoreOrders(store.id);
    assert.equal(held.status, 'HOLD_SANDBOX_TEST', 'never PAID_READY_TO_FULFILL / ORDERED_WITH_SUPPLIER / FAILED_SUPPLIER_ERROR');
    assert.ok(!held.supplierOrderId);
    assert.equal((await listLedgerEntries(store.id)).length, 0, 'no sale_gross / fee / supplier rows');
    await assert.rejects(() => refundStoreOrder({ store, order: held }), /sandbox|held/i);

    // A real held order (e.g. bad address on a verified payment) can still be released by the operator.
    const realHeld = await processOrderThroughGuardrails({
      store,
      order: { ...sandboxIncoming, id: 'ord_live_real_hold_1', externalPaymentId: 'evt_real_1', paymentMode: 'live_gateway', confirmedVia: 'stripe_hmac_verified', settlementStatus: 'settled', items: [{ ...sandboxIncoming.items[0], supplier: 'unlinked' }], shipping: { ...TEST_SHIPPING, country: '' } },
      settlementStatus: 'settled',
      autoSubmitSupplier: false,
    });
    assert.equal(realHeld.order.status, 'HOLD_ADDRESS_INVALID');
    const released = await releaseHeldStoreOrder({ store, order: { ...realHeld.order, shipping: TEST_SHIPPING } });
    assert.equal(released.order.status, 'PAID_READY_TO_FULFILL');
  } finally {
    restoreDb();
  }
});

function withMemoryLocalStorage(seed = {}) {
  const prev = globalThis.localStorage;
  const map = new Map(Object.entries(seed));
  globalThis.localStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => map.clear(),
  };
  return { map, restore: () => { if (prev === undefined) delete globalThis.localStorage; else globalThis.localStorage = prev; } };
}

test('16. I1: fresh-profile defaults are Local, LAN off, sandbox off; older saved prefs never keep the unsafe defaults', () => {
  // No storage at all (fresh profile in a non-browser context)
  const bare = getTunnelPreferences();
  assert.equal(bare.mode, 'local');
  assert.equal(bare.allowLan, false);
  assert.equal(bare.allowLocalTestCheckout, false);

  // Fresh browser profile
  let ls = withMemoryLocalStorage();
  try {
    const fresh = getTunnelPreferences();
    assert.deepEqual(
      { mode: fresh.mode, allowLan: fresh.allowLan, allowLocalTestCheckout: fresh.allowLocalTestCheckout },
      { mode: 'local', allowLan: false, allowLocalTestCheckout: false }
    );
  } finally {
    ls.restore();
  }

  // A profile that saved the OLD unsafe defaults (quick + LAN + sandbox) keeps only harmless fields.
  ls = withMemoryLocalStorage({
    novaura_commerce_tunnel_prefs_v1: JSON.stringify({
      mode: 'quick', allowLan: true, allowLocalTestCheckout: true, port: 8790,
      companionUrl: 'http://127.0.0.1:8787', customPublicUrl: 'https://shop.my-own-vps.example',
    }),
  });
  try {
    const migrated = getTunnelPreferences();
    assert.equal(migrated.mode, 'local');
    assert.equal(migrated.allowLan, false);
    assert.equal(migrated.allowLocalTestCheckout, false);
    assert.equal(migrated.port, 8790);
    assert.equal(migrated.companionUrl, 'http://127.0.0.1:8787');
    assert.equal(migrated.customPublicUrl, 'https://shop.my-own-vps.example');
    // Choices made after the upgrade are kept.
    saveTunnelPreferences({ allowLan: true });
    assert.equal(getTunnelPreferences().allowLan, true);
  } finally {
    ls.restore();
  }
});

test('17. I1/N3: sandbox checkout is refused in public modes; Named needs its address; Quick refuses a stale own address', async () => {
  const store = createBlankStore({ name: 'Public Mode Guard' });
  await assert.rejects(() => startCommerceTunnel({ store, products: [], mode: 'quick', allowLocalTestCheckout: true }), /sandbox/i);
  await assert.rejects(
    () => startCommerceTunnel({ store, products: [], mode: 'named', namedToken: 'a'.repeat(48), customPublicUrl: 'https://shop.example.com', allowLocalTestCheckout: true }),
    /sandbox/i
  );
  await assert.rejects(
    () => startCommerceTunnel({ store, products: [], mode: 'local', customPublicUrl: 'https://shop.my-own-vps.example', allowLocalTestCheckout: true }),
    /sandbox/i
  );
  await assert.rejects(() => startCommerceTunnel({ store, products: [], mode: 'named', namedToken: 'a'.repeat(48) }), /public HTTPS address/i);
  await assert.rejects(
    () => startCommerceTunnel({ store, products: [], mode: 'quick', customPublicUrl: 'https://shop.example.com' }),
    /Quick Tunnel/i
  );
  assert.equal(isPublicTunnelMode('quick'), true);
  assert.equal(isPublicTunnelMode('named_cloudflare'), true);
  assert.equal(isPublicTunnelMode('local'), false);
});

test('18. I1: the Go Live defaults publish with sandbox OFF, so a buyer cannot confirm a no-charge order', async () => {
  const restoreDb = patchCommerceDb();
  const store = await saveStore(createBlankStore({ name: 'Default Off Store' }));
  const prod = await saveProduct({ storeId: store.id, sku: 'D-1', title: 'Linen Tote', retailCents: 3000, supplier: 'unlinked' });
  const srv = createLiveCommerceServer({ host: '127.0.0.1', port: 0 });
  const { url, adminToken } = await srv.start();
  try {
    // Only what the UI must pass; every other option at its default.
    await startCommerceTunnel({ store, products: [prod], companionUrl: url, adminToken });
    const { body: co } = await createCheckout(url, store.slug, prod.id);
    const token = new URL(co.checkoutUrl, url).searchParams.get('token');
    const cf = await fetch(`${url}/api/stores/${store.slug}/confirm-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: co.orderId, token }),
    });
    assert.equal(cf.status, 403, 'sandbox confirm must be off by default');
  } finally {
    await srv.stop();
    restoreDb();
  }
  // A companion with a public URL refuses a store that asks for sandbox checkout.
  const pub = createLiveCommerceServer({ host: '127.0.0.1', port: 0, publicUrl: 'https://shop.my-own-vps.example' });
  const p = await pub.start();
  try {
    const res = await fetch(`${p.url}/api/admin/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Sync-Token': p.adminToken },
      body: JSON.stringify({ slug: 'pub-store', name: 'Pub', html: '<p>x</p>', products: [], allowLocalTestCheckout: true }),
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /sandbox/i);
  } finally {
    await pub.stop();
  }
});

test('19. I2: companion rate-limits checkout creation per client with 429 + Retry-After', async () => {
  const ctx = await startCompanionStore({ name: 'Rate Limit Store' });
  try {
    const statuses = [];
    let retryAfter = null;
    for (let i = 0; i < 14; i++) {
      const { res } = await createCheckout(ctx.url, ctx.store.slug, ctx.prod.id);
      statuses.push(res.status);
      if (res.status === 429) retryAfter = res.headers.get('retry-after');
    }
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(200), 'a burst of 10 is allowed');
    assert.ok(statuses.slice(10).every((s) => s === 429), `then 429s, got ${statuses}`);
    assert.ok(Number(retryAfter) >= 1, 'Retry-After is sent');
    const pulse = await getCommerceTunnelStatus({ companionUrl: ctx.url, adminToken: ctx.adminToken });
    assert.equal(pulse.telemetry.checkoutsStarted, 10);
  } finally {
    await ctx.stop();
  }
});

test('20. I2: held sandbox orders have a small separate bound; eviction never drops a paid, unsynced order', async () => {
  const secret = 'whsec_fix_wave_queue';
  const srv = createLiveCommerceServer({
    host: '127.0.0.1', port: 0, maxStoredOrders: 4, maxPendingSandboxOrders: 2, checkoutRateBurst: 1000, confirmRateBurst: 1000,
  });
  const { url, adminToken } = await srv.start();
  const sync = (allowLocalTestCheckout) => fetch(`${url}/api/admin/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Sync-Token': adminToken },
    body: JSON.stringify({
      slug: 'queue-store', storeId: 'st_q', name: 'Queue Store', html: '<p>q</p>', allowLocalTestCheckout,
      products: [{ id: 'p1', title: 'Cedar Box', retailCents: 2000 }], webhookSecrets: { stripeWebhookSecret: secret },
    }),
  });
  const pulse = () => fetch(`${url}/api/admin/pulse`, { headers: { 'X-Admin-Sync-Token': adminToken } }).then((r) => r.json());
  try {
    await sync(true);
    // Sandbox bound: only 2 unsynced sandbox orders may wait.
    const sandboxResults = [];
    for (let i = 0; i < 3; i++) {
      const { body } = await createCheckout(url, 'queue-store', 'p1');
      const token = new URL(body.checkoutUrl, url).searchParams.get('token');
      const r = await fetch(`${url}/api/stores/queue-store/confirm-local`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: body.orderId, token }),
      });
      sandboxResults.push(r.status);
    }
    assert.deepEqual(sandboxResults, [200, 200, 429]);

    // Fill the queue with PAID unsynced orders: sandbox tests and unpaid orders are evicted first.
    await sync(false);
    const pay = async (orderId, i) => {
      const raw = JSON.stringify({ id: `evt_q_${i}`, type: 'checkout.session.completed', data: { object: { client_reference_id: orderId, payment_status: 'paid', amount_total: 2000 } } });
      return fetch(`${url}/api/webhooks/stripe`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signStripe(secret, raw) }, body: raw }).then((r) => r.json());
    };
    const paidIds = [];
    for (let i = 0; i < 4; i++) {
      const { res, body } = await createCheckout(url, 'queue-store', 'p1');
      assert.equal(res.status, 200, `checkout ${i} while evictable orders remain`);
      assert.equal((await pay(body.orderId, i)).matched, true);
      paidIds.push(body.orderId);
    }
    let p = await pulse();
    assert.deepEqual(p.pendingOrders.map((o) => o.id).sort(), [...paidIds].sort(), 'only the 4 paid orders remain');

    // Only paid, unsynced orders left: refuse the new checkout rather than drop money.
    const refused = await createCheckout(url, 'queue-store', 'p1');
    assert.equal(refused.res.status, 503);
    p = await pulse();
    assert.equal(p.pendingOrders.length, 4, 'no paid order was dropped');

    // After Commerce Studio syncs them, checkouts work again.
    await fetch(`${url}/api/admin/ack`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Sync-Token': adminToken }, body: JSON.stringify({ orderIds: paidIds }),
    });
    assert.equal((await createCheckout(url, 'queue-store', 'p1')).res.status, 200);
  } finally {
    await srv.stop();
  }
});

test('21. I2: sandbox test orders in Commerce Studio are capped per store and never touch real orders', async () => {
  const restoreDb = patchCommerceDb();
  try {
    const store = await saveStore(createBlankStore({ name: 'Sandbox Cap Store' }));
    const base = {
      storeId: store.id, storeSlug: store.slug, rail: 'stripe', subtotalCents: 2000, shippingCollectedCents: 0,
      supplierCostCents: 500, supplierShippingCents: 0, shipping: TEST_SHIPPING,
      items: [{ id: 'p1', sku: 'C-1', title: 'Cedar Box', quantity: 1, unitRetailCents: 2000, supplier: 'unlinked' }],
    };
    const real = {
      ...base, id: 'ord_live_real_keep', externalPaymentId: 'evt_keep', paymentMode: 'live_gateway',
      status: 'PAID_WEBHOOK_VERIFIED', settlementStatus: 'settled', confirmedVia: 'stripe_hmac_verified', createdAtMs: 1,
    };
    const sandbox = Array.from({ length: 60 }, (_, i) => ({
      ...base, id: `ord_live_sbx_${String(i).padStart(3, '0')}`, externalPaymentId: `sandbox_${i}`,
      paymentMode: 'local_sandbox_test', status: 'HOLD_SANDBOX_TEST', settlementStatus: 'pending',
      confirmedVia: 'local_sandbox_hmac', createdAtMs: 1000 + i,
    }));
    await syncIncomingTunnelOrders({ store, pendingOrders: [real, ...sandbox] });
    const orders = await listStoreOrders(store.id);
    const sbx = orders.filter((o) => o.paymentMode === 'local_sandbox_test');
    assert.equal(sbx.length, 50, 'only the newest 50 sandbox test orders are kept');
    assert.ok(!sbx.some((o) => o.id === 'ord_live_sbx_000'), 'oldest sandbox orders are pruned');
    assert.ok(orders.some((o) => o.id === 'ord_live_real_keep' && o.status === 'PAID_READY_TO_FULFILL'), 'real order untouched');
  } finally {
    restoreDb();
  }
});

test('22. M1: PayPal is not offered or accepted anywhere in live checkout until it is really implemented', async () => {
  const store = createBlankStore({ name: 'Rail Honesty Store', primaryRail: 'paypal' });
  const payload = buildTunnelStorePayload({
    store,
    products: [{ id: 'p1', sku: 'R-1', title: 'Clay Mug', retailCents: 1800 }],
    webhookSecrets: { paypalWebhookToken: 'x' },
  });
  assert.equal(payload.webhookSecrets.paypalWebhookToken, undefined, 'no made-up PayPal token is sent to the server');
  assert.notEqual(payload.primaryRail, 'paypal', 'an unsupported primary rail falls back to a real one');
  assert.ok(!/paypal|venmo/i.test(payload.html), 'storefront offers no PayPal / Venmo choice or badge');
  assert.equal(isSafeCheckoutRedirectUrl('https://www.paypal.com/checkoutnow?token=123'), false);
  assert.ok(!/paypal|venmo/i.test(POS_SIGN_PAYMENT_METHODS), POS_SIGN_PAYMENT_METHODS);

  const ctx = await startCompanionStore({ name: 'Rail Honesty Live', webhookSecrets: { paypalWebhookToken: 'tok' } });
  try {
    const { res } = await createCheckout(ctx.url, ctx.store.slug, ctx.prod.id, { rail: 'paypal' });
    assert.equal(res.status, 400, 'paypal rail refused');
    const wh = await fetch(`${ctx.url}/api/webhooks/paypal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Novaura-Paypal-Token': 'tok' },
      body: JSON.stringify({ id: 'WH-1', event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: { custom_id: 'x' } }),
    });
    assert.equal(wh.status, 404, 'no PayPal webhook route with a made-up header');
    const pulse = await getCommerceTunnelStatus({ companionUrl: ctx.url, adminToken: ctx.adminToken });
    assert.equal(pulse.webhookUrls.paypal, undefined);
  } finally {
    await ctx.stop();
  }
});

test('23. M3: the checkout return page only claims an order for a real, token-checked order', async () => {
  const ctx = await startCompanionStore({ name: 'Receipt Honesty Store', allowLocalTestCheckout: true });
  try {
    const fake = await (await fetch(`${ctx.url}/checkout/success?order=ord_fake_123`)).text();
    assert.ok(!/Order Received/i.test(fake), 'no claim for an unknown order');
    assert.ok(!fake.includes('ord_fake_123'), 'unverified ids are not echoed');
    assert.match(fake, /couldn.t confirm|could not confirm/i);

    const { body } = await createCheckout(ctx.url, ctx.store.slug, ctx.prod.id);
    const token = new URL(body.checkoutUrl, ctx.url).searchParams.get('token');
    const wrongToken = await (await fetch(`${ctx.url}/checkout/success?order=${body.orderId}&token=${'0'.repeat(32)}`)).text();
    assert.ok(!/Order Received|Payment confirmed/i.test(wrongToken));
    const pending = await (await fetch(`${ctx.url}/checkout/success?order=${body.orderId}&token=${token}`)).text();
    assert.match(pending, /Payment processing/i, 'an unpaid real order says processing, not received');

    await fetch(`${ctx.url}/api/stores/${ctx.store.slug}/confirm-local`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: body.orderId, token }),
    });
    const sandbox = await (await fetch(`${ctx.url}/checkout/success?order=${body.orderId}&token=${token}`)).text();
    assert.match(sandbox, /Sandbox test order recorded/i);
    assert.match(sandbox, /no payment/i);
  } finally {
    await ctx.stop();
  }
});

test('24. M4: Stop clears published stores, so an earlier store is not served after a restart', async () => {
  const ctx = await startCompanionStore({ name: 'First Store Stop' });
  try {
    assert.equal((await fetch(`${ctx.url}/s/${ctx.store.slug}`)).status, 200);
    await fetch(`${ctx.url}/api/admin/stop`, { method: 'POST', headers: { 'X-Admin-Sync-Token': ctx.adminToken } });
    await fetch(`${ctx.url}/api/admin/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Sync-Token': ctx.adminToken },
      body: JSON.stringify({ slug: 'second-store', name: 'Second', html: '<p>2</p>', products: [] }),
    });
    assert.equal((await fetch(`${ctx.url}/s/second-store`)).status, 200);
    assert.equal((await fetch(`${ctx.url}/s/${ctx.store.slug}`)).status, 404, 'stale store must not be served');
  } finally {
    await ctx.stop();
  }
});
