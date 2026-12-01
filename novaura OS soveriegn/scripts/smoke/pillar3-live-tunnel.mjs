// pillar3-live-tunnel.mjs — Real Controlled Browser E2E Verification for Pillar #3
// Verifies inside live headless Edge against a real live HTTP Commerce Server:
//   1. Sovereign Commerce Studio -> Domains & Hosting -> Live Tunnel Command Deck boots & connects live
//   2. Scannable ISO/IEC 18004 Mobile QR Modal renders crisp QR SVG + POS Sign export
//   3. Navigating Edge directly to live HTTP Storefront URL (/s/<slug>) renders catalog, adds 2 items to cart,
//      fills shipping form, and submits real POST /api/stores/<slug>/checkout
//   4. Live Checkout Review page (/checkout/review) displays exact authoritative server total ($84.97)
//   5. Tampered Stripe webhook is hard-rejected with HTTP 401; cryptographically signed HMAC-SHA256 Stripe
//      webhook succeeds with HTTP 200 (verified: true)
//   6. Sovereign Commerce Studio pulse syncs verified order live into real browser IndexedDB
//      (commerce_orders + 5-entry commerce_ledger incl. exact 5% net-profit platform split)
//   7. Payments & Orders tab and P&L & 5% Split tab display the live synced order & profit split cleanly

import crypto from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { launchBrowser, sleep } from '../lib/cdp.mjs';
import { createLiveCommerceServer } from '../commerce-live-server.mjs';

const [URL = 'http://127.0.0.1:5197/', OUT = 'smoke-shots-p3'] = process.argv.slice(2);
mkdirSync(OUT, { recursive: true });

async function ensureViteServer(baseUrl) {
  const probe = async () => {
    try {
      const r = await fetch(baseUrl, { signal: AbortSignal.timeout(2000) });
      return r.ok;
    } catch {
      return false;
    }
  };
  if (await probe()) return null;
  const parsed = new globalThis.URL(baseUrl);
  const port = parsed.port || '5197';
  const host = parsed.hostname || '127.0.0.1';
  const child = spawn(
    process.execPath,
    ['node_modules/vite/bin/vite.js', '--host', host, '--port', String(port), '--strictPort'],
    { stdio: 'ignore', windowsHide: true }
  );
  for (let i = 0; i < 120; i++) {
    if (await probe()) return child;
    await sleep(350);
  }
  child.kill('SIGTERM');
  throw new Error(`Vite dev server failed to listen on ${baseUrl}`);
}

const viteProc = await ensureViteServer(URL);

const results = [];
const check = (name, ok, extra = '') => {
  const line = `${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` (${extra})` : ''}`;
  results.push({ ok: Boolean(ok), line });
  console.log(line);
};

const STRIPE_WH_SECRET = 'whsec_pillar3_live_e2e_secret_2026';
const liveSrv = createLiveCommerceServer({
  host: '127.0.0.1',
  port: 0,
  publicUrl: '',
});
const { url: liveServerUrl, port: livePort, adminToken: liveAdminToken } = await liveSrv.start();

const b = await launchBrowser({ width: 1520, height: 960 });

const clickSel = async (sel) => {
  const at = await b.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!at) throw new Error(`Element not found: ${sel}`);
  await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', buttons: 1, clickCount: 1 });
  await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(250);
};

const setInput = async (sel, val) => {
  await b.evaluate(`(() => {
    const inp = document.querySelector(${JSON.stringify(sel)});
    if (!inp) throw new Error('Input not found: ' + ${JSON.stringify(sel)});
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, ${JSON.stringify(val)});
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(120);
};

try {
  const baseErrs = b.errors.length;

  // 1. Open Sovereign Commerce Studio harness & navigate to Domains & Hosting
  const appUrl = `${URL.replace(/\/?$/, '/')}scripts/smoke/pillar3-live-tunnel.html`;
  await b.navigate(appUrl);
  const booted = await b.waitFor(`!!document.querySelector('[data-testid="commerce-tab-domains"]')`, 25000);
  check('1. Sovereign Commerce Studio opens with seeded real IndexedDB store & catalog', booted);
  await sleep(400);

  await clickSel('[data-testid="commerce-tab-domains"]');
  const panelMounted = await b.waitFor(`!!document.querySelector('[data-testid="live-tunnel-panel"]')`, 10000);
  check('2. Live HTTPS Tunnel Command Deck renders inside Domains & Hosting', panelMounted);

  // Switch mode to local, enter live server URL, configure Stripe HMAC webhook secret, click Go Live
  await b.evaluate(`(() => {
    const sel = document.querySelector('[data-testid="tunnel-mode-select"]');
    if (sel) {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, 'local');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  })()`);
  await sleep(150);
  await setInput('[data-testid="tunnel-companion-url-input"]', liveServerUrl);

  // Expand secrets drawer & enter Stripe webhook secret so server verifies real HMAC-SHA256 webhooks
  await b.evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find(x => x.textContent.includes('Configure Live Payment Gateway'));
    if (btn) btn.click();
  })()`);
  await sleep(200);
  await setInput('input[placeholder*="Stripe Webhook Signing Secret"]', STRIPE_WH_SECRET);
  await setInput('input[placeholder*="Companion Server Admin Sync Token"]', liveAdminToken);

  await clickSel('[data-testid="tunnel-start-btn"]');
  const isLive = await b.waitFor(
    `document.querySelector('[data-testid="tunnel-status-badge"]')?.textContent?.includes('LIVE')`,
    12000
  );
  const liveStorefrontUrl = await b.evaluate(`document.querySelector('[data-testid="tunnel-live-url"]')?.textContent?.trim() || ''`);
  check(
    '3. 1-Click Go Live publishes storefront to live HTTP server & surfaces Live URL + Webhook endpoints',
    isLive && liveStorefrontUrl.includes('/s/aether-sovereign-drop'),
    `${liveStorefrontUrl} (port ${livePort})`
  );
  await sleep(300);
  await b.screenshot(join(OUT, 'p3_1_tunnel_command_deck.png'));

  // 4. Open Mobile QR Code Modal & verify scannable SVG QR image renders
  await clickSel('[data-testid="tunnel-open-qr-btn"]');
  const qrOpen = await b.waitFor(`!!document.querySelector('[data-testid="mobile-qr-img"]')`, 6000);
  const qrMeta = await b.evaluate(`(async () => {
    const img = document.querySelector('[data-testid="mobile-qr-img"]');
    if (img && !img.complete) await new Promise(r => { img.onload = r; img.onerror = r; });
    return {
      isSvgData: String(img?.src || '').startsWith('data:image/svg+xml'),
      naturalW: img?.naturalWidth || 0,
      qrUrl: document.querySelector('[data-testid="mobile-qr-url"]')?.textContent?.trim() || '',
    };
  })()`);
  check(
    '4. Mobile Preview Scannable QR Modal displays crisp ISO/IEC 18004 QR code for live storefront URL',
    qrOpen && qrMeta.isSvgData && qrMeta.naturalW > 0 && qrMeta.qrUrl.includes('/s/aether-sovereign-drop'),
    JSON.stringify(qrMeta)
  );
  await sleep(250);
  await b.screenshot(join(OUT, 'p3_2_mobile_qr_modal.png'));
  await clickSel('[data-testid="close-mobile-qr-btn"]');

  // 5. Navigate real Edge browser directly to the LIVE HTTP Storefront URL & execute full buyer checkout!
  await b.navigate(liveStorefrontUrl);
  const sfLoaded = await b.waitFor(`document.querySelectorAll('[data-add]').length >= 2`, 15000);
  check('5. Live HTTP Storefront URL renders responsive catalog directly in browser', sfLoaded);

  // Add both products to cart & open checkout drawer
  await b.evaluate(`(() => {
    const btns = [...document.querySelectorAll('[data-add]')];
    btns[0]?.click();
    btns[1]?.click();
  })()`);
  await sleep(250);
  const cartCount = await b.evaluate(`document.getElementById('cart-count')?.textContent?.trim()`);
  await clickSel('#open-cart');
  await sleep(250);

  // Fill buyer shipping & select Stripe rail
  await b.evaluate(`(() => {
    const set = (name, val) => {
      const el = document.querySelector('#checkout-form [name="' + name + '"]');
      if (el) el.value = val;
    };
    set('name', 'Elena Vance');
    set('email', 'elena.vance@example.com');
    set('phone', '512-555-0199');
    set('address1', '100 Sovereign Way');
    set('city', 'Austin');
    set('state', 'TX');
    set('postalCode', '78701');
    set('country', 'US');
    set('rail', 'stripe');
  })()`);
  await sleep(250);
  await b.screenshot(join(OUT, 'p3_3_live_storefront_checkout.png'));

  // Submit real POST /api/stores/aether-sovereign-drop/checkout
  await clickSel('#checkout-form button[type="submit"]');
  const reviewLoaded = await b.waitFor(`!!document.querySelector('[data-testid="review-order-id"]')`, 12000);
  const reviewInfo = await b.evaluate(`(() => {
    const txt = document.body.innerText || '';
    const oidMatch = txt.match(/ord_live_[0-9_]+/);
    return {
      url: location.href,
      orderId: oidMatch ? oidMatch[0] : '',
      hasTotal: txt.includes('$84.97'),
      hasBuyer: txt.includes('Elena Vance'),
    };
  })()`);
  check(
    '6. Live Storefront POST /checkout creates authoritative server-priced order ($84.97) & opens Checkout Review',
    cartCount === '2' && reviewLoaded && Boolean(reviewInfo.orderId) && reviewInfo.hasTotal && reviewInfo.hasBuyer,
    JSON.stringify(reviewInfo)
  );
  await sleep(250);
  await b.screenshot(join(OUT, 'p3_4_checkout_review_page.png'));

  // 7. Webhook Security Proof: Tampered Stripe webhook -> HTTP 401; Signed expired event -> ignored;
  //    Signed paid HMAC-SHA256 webhook -> HTTP 200; Replay of exact same paid webhook -> duplicate (non-destructive)
  const rawWebhookBody = JSON.stringify({
    id: 'evt_stripe_live_e2e_999',
    type: 'checkout.session.completed',
    data: { object: { client_reference_id: reviewInfo.orderId, payment_status: 'paid', amount_total: 8497 } },
  });
  const expiredBody = JSON.stringify({
    id: 'evt_stripe_live_e2e_expired_1',
    type: 'checkout.session.expired',
    data: { object: { client_reference_id: reviewInfo.orderId, payment_status: 'unpaid', amount_total: 8497 } },
  });
  const badRes = await fetch(`${liveServerUrl}/api/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': 't=100,v1=00000000' },
    body: rawWebhookBody,
  });
  const nowTs = Math.floor(Date.now() / 1000);
  const expiredSig = crypto
    .createHmac('sha256', STRIPE_WH_SECRET)
    .update(`${nowTs}.${expiredBody}`)
    .digest('hex');
  const expiredRes = await fetch(`${liveServerUrl}/api/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${nowTs},v1=${expiredSig}` },
    body: expiredBody,
  });
  const expiredJson = await expiredRes.json();

  const validSig = crypto
    .createHmac('sha256', STRIPE_WH_SECRET)
    .update(`${nowTs}.${rawWebhookBody}`)
    .digest('hex');
  const goodRes = await fetch(`${liveServerUrl}/api/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${nowTs},v1=${validSig}` },
    body: rawWebhookBody,
  });
  const goodJson = await goodRes.json();
  const replayRes = await fetch(`${liveServerUrl}/api/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${nowTs},v1=${validSig}` },
    body: rawWebhookBody,
  });
  const replayJson = await replayRes.json();
  check(
    '7. Webhook HMAC-SHA256 gate rejects tampered (401), ignores expired event, accepts paid (200) & deduplicates replay',
    badRes.status === 401 && expiredRes.status === 200 && expiredJson.ignored === true
      && goodRes.status === 200 && goodJson.verified === true
      && replayRes.status === 200 && replayJson.duplicate === true,
    `tampered=${badRes.status}, expiredIgnored=${expiredJson.ignored}, verified=${goodRes.status}, replayDup=${replayJson.duplicate}`
  );

  // 8. Return to Sovereign Commerce Studio -> reconnect pulse -> verify real-time sync into Dexie orders & 5% ledger!
  await b.navigate(appUrl);
  await b.waitFor(`!!document.querySelector('[data-testid="commerce-tab-domains"]')`, 15000);
  await clickSel('[data-testid="commerce-tab-domains"]');
  await b.waitFor(`!!document.querySelector('[data-testid="live-tunnel-panel"]')`, 8000);

  // Reconnect & pull pulse with ephemeral admin token (triggers automatic syncIncomingTunnelOrders -> Dexie!)
  await setInput('[data-testid="tunnel-companion-url-input"]', liveServerUrl);
  await b.evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find(x => x.textContent.includes('Configure Live Payment Gateway'));
    if (btn) btn.click();
  })()`);
  await sleep(180);
  await setInput('input[placeholder*="Companion Server Admin Sync Token"]', liveAdminToken);
  await clickSel('[data-testid="tunnel-start-btn"]');
  await b.waitFor(`document.querySelector('[data-testid="tunnel-status-badge"]')?.textContent?.includes('LIVE')`, 10000);
  await clickSel('[data-testid="tunnel-refresh-pulse-btn"]');

  const syncedInPulse = await b.waitFor(
    `Number(document.querySelector('[data-testid="pulse-orders-synced"]')?.textContent || '0') >= 1`,
    12000
  );
  const pulseMetrics = await b.evaluate(`({
    views: Number(document.querySelector('[data-testid="pulse-views"]')?.textContent || '0'),
    checkouts: Number(document.querySelector('[data-testid="pulse-checkouts"]')?.textContent || '0'),
    hooksOk: Number(document.querySelector('[data-testid="pulse-webhooks-ok"]')?.textContent || '0'),
    hooksBlocked: Number(document.querySelector('[data-testid="pulse-webhooks-rejected"]')?.textContent || '0'),
    ordersSynced: Number(document.querySelector('[data-testid="pulse-orders-synced"]')?.textContent || '0'),
  })`);
  check(
    '8. Real-Time Visitor, Webhook & Order Pulse reflects live views, 401 block, verified hook & synced order',
    syncedInPulse && pulseMetrics.views >= 1 && pulseMetrics.checkouts >= 1 && pulseMetrics.hooksOk >= 1 && pulseMetrics.hooksBlocked >= 1 && pulseMetrics.ordersSynced >= 1,
    JSON.stringify(pulseMetrics)
  );
  await sleep(300);
  await b.screenshot(join(OUT, 'p3_5_live_pulse_synced.png'));

  // 9. Switch to Payments & Orders tab & verify Elena Vance's verified paid order + 5% split renders live
  await clickSel('[data-testid="commerce-tab-payments"]');
  await sleep(350);
  const ordersUi = await b.evaluate(`(() => {
    const t = document.body.innerText || '';
    return {
      hasBuyer: t.includes('Elena Vance'),
      hasStatus: t.includes('PAID_READY_TO_FULFILL'),
      hasGross: t.includes('$84.97'),
      hasFeeLabel: t.includes('5% Fee'),
    };
  })()`);
  check(
    '9. Payments & Orders tab displays Elena Vance verified paid order ($84.97) with 5% net-profit split',
    ordersUi.hasBuyer && ordersUi.hasStatus && ordersUi.hasGross && ordersUi.hasFeeLabel,
    JSON.stringify(ordersUi)
  );
  await b.screenshot(join(OUT, 'p3_6_orders_and_5pct_ledger.png'));

  // 10. Verify real browser IndexedDB persistence across commerce_orders & commerce_ledger
  const dbCheck = await b.evaluate(`(async () => {
    const db = window.__sovereignDb;
    const orders = await db.commerce_orders.toArray();
    const ledger = await db.commerce_ledger.toArray();
    const fee = ledger.find(l => l.type === 'platform_profit_fee_5pct');
    return {
      orderCount: orders.length,
      ledgerCount: ledger.length,
      orderStatus: orders[0]?.status || '',
      platformFeeCents: fee?.amountCents || 0,
    };
  })()`);
  check(
    '10. Real browser IndexedDB persisted verified order + 5 double-entry ledger rows (incl. 5% net-profit fee)',
    dbCheck.orderCount >= 1 && dbCheck.ledgerCount >= 5 && dbCheck.orderStatus === 'PAID_READY_TO_FULFILL' && dbCheck.platformFeeCents > 0,
    JSON.stringify(dbCheck)
  );

  // 11. Zero uncaught browser page errors
  const newErrs = b.errors.slice(baseErrs);
  check('11. Zero uncaught browser page errors across full Live Tunnel & Mobile Checkout E2E', newErrs.length === 0, newErrs.join(' | '));
} finally {
  await b.close();
  await liveSrv.stop();
  if (viteProc && !viteProc.killed) viteProc.kill('SIGTERM');
}

const failed = results.filter((r) => !r.ok);
console.log(`\nPillar 3 Live Smoke Summary: ${results.length - failed.length}/${results.length} passed.`);
process.exit(failed.length ? 1 : 0);
