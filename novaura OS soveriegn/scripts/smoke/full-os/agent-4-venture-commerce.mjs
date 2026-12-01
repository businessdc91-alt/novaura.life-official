// agent-4-venture-commerce.mjs — Venture Studio + Sovereign Commerce Studio QA + Real Products

import crypto from 'node:crypto';
import { join } from 'node:path';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { launchBrowser, sleep } from '../../lib/cdp.mjs';
import { createLiveCommerceServer } from '../../commerce-live-server.mjs';
import {
  DEFAULT_BASE_URL,
  bootDesktop,
  crawlAppWindow,
  ensureViteServer,
  openAppClean,
  verifySavedProduct,
  writeAgentReport,
} from './harness.mjs';

const AGENT_ID = 'agent-4-venture-commerce';
const [
  BASE_URL = DEFAULT_BASE_URL,
  OUT_DIR = 'scratch/full-os-products',
  PORT_ARG = '9614',
] = process.argv.slice(2);

const APPS = ['venture_studio', 'commerce_studio'];
const STRIPE_WH_SECRET = 'whsec_full_os_e2e_stripe_2026';

const ownVite = process.argv.length <= 2 ? await ensureViteServer(BASE_URL) : null;
const productDir = join(OUT_DIR, 'products', AGENT_ID);
rmSync(productDir, { recursive: true, force: true });
mkdirSync(productDir, { recursive: true });

const liveSrv = createLiveCommerceServer({ host: '127.0.0.1', port: 0, publicUrl: '' });
const { url: liveServerUrl, adminToken: liveAdminToken } = await liveSrv.start();

const b = await launchBrowser({
  width: 1560,
  height: 960,
  debugPort: Number(PORT_ARG) || 9614,
  downloadDir: productDir,
  stubPrint: true,
});

const appResults = [];
const products = [];
const checks = [];

async function captureDownload(beforeSet, targetName, meta) {
  const dlPath = await b.waitForNewDownload(beforeSet, 20000).catch(() => null);
  if (!dlPath) {
    products.push({ ...meta, filePath: join(productDir, targetName), bytes: 0, magicValid: false, ok: false, error: 'Download timeout' });
    return null;
  }
  const finalPath = join(productDir, targetName);
  if (dlPath !== finalPath) {
    try {
      if (existsSync(finalPath)) rmSync(finalPath, { force: true });
      renameSync(dlPath, finalPath);
    } catch {}
  }
  const actual = existsSync(finalPath) ? finalPath : dlPath;
  const verified = verifySavedProduct(actual, meta);
  products.push(verified);
  return verified;
}

try {
  await bootDesktop(b, BASE_URL, OUT_DIR);

  // ── 1. Autonomous Venture Studio (6-Stage Brand + Print + Audio + Store + ZIP) ─
  const venRes = await crawlAppWindow(b, 'venture_studio', OUT_DIR, { maxTabs: 6 });
  await openAppClean(b, 'venture_studio');

  const customPrompt =
    'Launch a 90s retro cyber-anime trading card brand called "Neon Genesis Aether" with 4 mythic cards, 300 DPI Spot-UV foil masks, a synthwave theme track, and Stripe checkout.';
  await b.setInput('[data-testid="venture-prompt-input"]', customPrompt).catch(() => {});
  await b.clickSelector('[data-testid="venture-launch-btn"]').catch(() => {});
  const ventureDone = await b.waitFor(
    `document.querySelectorAll('[data-stage-status="done"]').length === 6 && /COMPLETED/.test(document.querySelector('[data-testid="venture-status-badge"]')?.textContent || '')`,
    90000
  );
  checks.push({ name: 'Venture Studio executed all 6 autonomous stages to COMPLETED', ok: ventureDone });

  for (const tabSel of ['[data-testid="tab-print"]', '[data-testid="tab-audio"]', '[data-testid="tab-storefront"]', '[data-testid="tab-video"]', '[data-testid="tab-kit"]']) {
    await b.clickSelector(tabSel).catch(() => {});
    await sleep(350);
  }
  const beforeKitZip = b.snapshotDownloadNames();
  await b.clickSelector('[data-testid="export-launch-kit-btn"]').catch(() => {});
  await captureDownload(beforeKitZip, 'venture-master-launch-kit.zip', {
    name: 'Venture Studio Master Launch Kit (22-File .zip)',
    appId: 'venture_studio',
    expectedFormat: 'zip',
    minBytes: 10000,
    dexieTable: 'venture_pipelines',
  });
  await b.screenshot(join(OUT_DIR, 'screenshots', 'venture_studio_kit.png'));
  appResults.push(venRes);
  console.log(`[${AGENT_ID}] ${venRes.status.toUpperCase()} venture_studio`);

  // ── 2. Sovereign Commerce Studio (Live HTTP Checkout, Webhook HMAC, QR & Server ZIP) ─
  const comRes = await crawlAppWindow(b, 'commerce_studio', OUT_DIR, { maxTabs: 8 });
  await openAppClean(b, 'commerce_studio');
  await b.clickSelector('[data-testid="commerce-tab-domains"]').catch(() => {});
  await b.waitFor(`!!document.querySelector('[data-testid="live-tunnel-panel"]')`, 10000);

  // Download 24/7 Deployable Multi-Tenant Node Server ZIP
  const beforeSrvZip = b.snapshotDownloadNames();
  await b.clickButton('Export 24/7 Multi-Tenant Server').catch(() => {});
  await captureDownload(beforeSrvZip, 'commerce-deployable-server.zip', {
    name: 'Commerce Deployable 24/7 Server (.zip)',
    appId: 'commerce_studio',
    expectedFormat: 'zip',
    minBytes: 4000,
    dexieTable: 'commerce_stores',
  });

  // Connect live tunnel server in Local mode & Go Live
  await b.evaluate(`(() => {
    const sel = document.querySelector('[data-testid="tunnel-mode-select"]');
    if (sel) {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'local');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  })()`);
  await sleep(150);
  await b.setInput('[data-testid="tunnel-companion-url-input"]', liveServerUrl).catch(() => {});
  await b.evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find(x => (x.textContent || '').includes('Configure Live Payment Gateway'));
    btn?.click();
  })()`);
  await sleep(200);
  await b.setInput('input[placeholder*="Stripe Webhook Signing Secret"]', STRIPE_WH_SECRET).catch(() => {});
  await b.setInput('input[placeholder*="Companion Server Admin Sync Token"]', liveAdminToken).catch(() => {});
  await b.clickSelector('[data-testid="tunnel-start-btn"]').catch(() => {});
  const isLive = await b.waitFor(`document.querySelector('[data-testid="tunnel-status-badge"]')?.textContent?.includes('LIVE')`, 12000);
  const liveStorefrontUrl = await b.evaluate(`document.querySelector('[data-testid="tunnel-live-url"]')?.textContent?.trim() || ''`);
  checks.push({ name: 'Commerce Live Tunnel connected to live HTTP server', ok: Boolean(isLive && liveStorefrontUrl), detail: liveStorefrontUrl });

  // Open Mobile QR Modal & Export 1024px POS QR Sign PNG
  await b.clickSelector('[data-testid="tunnel-open-qr-btn"]').catch(() => {});
  await b.waitFor(`!!document.querySelector('[data-testid="mobile-qr-img"]')`, 6000);
  const beforeQrPng = b.snapshotDownloadNames();
  await b.clickButton('POS QR Sign (PNG)').catch(() => {});
  await captureDownload(beforeQrPng, 'commerce-pos-qr-sign-1024px.png', {
    name: 'Commerce Printable Mobile POS QR Sign (.png)',
    appId: 'commerce_studio',
    expectedFormat: 'png',
    minBytes: 4000,
    dexieTable: 'commerce_stores',
  });
  await b.clickSelector('[data-testid="close-mobile-qr-btn"]').catch(() => {});

  // Test real buyer storefront checkout + HMAC webhook security against liveServerUrl
  let checkoutWebhookOk = false;
  let checkoutDetail = '';
  if (liveStorefrontUrl) {
    const storeRes = await fetch(liveStorefrontUrl);
    const storeHtml = await storeRes.text();
    const slugMatch = liveStorefrontUrl.match(/\/s\/([^/?#]+)/);
    const slug = slugMatch ? slugMatch[1] : '';
    const storeRow = await b.evaluate(`window.__SOVEREIGN_QA__.db.commerce_stores.where('slug').equals(${JSON.stringify(slug)}).first()`);
    const catRes = slug ? await fetch(`${liveServerUrl}/api/stores/${slug}/catalog`) : null;
    const catJson = catRes?.ok ? await catRes.json() : null;
    const firstProd = catJson?.products?.[0] || null;
    if (storeRes.ok && storeHtml.length > 1000 && storeRow && slug && firstProd) {
      const ckRes = await fetch(`${liveServerUrl}/api/stores/${slug}/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ id: firstProd.id, quantity: 1 }],
          shipping: { name: 'Elena Vance', email: 'elena@example.com', phone: '512-555-0199', address1: '100 Sovereign Way', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' },
          rail: 'stripe',
        }),
      });
      const ckJson = await ckRes.json();
      const orderId = ckJson.orderId;
      const expectedTotal = Math.max(100, Math.round(Number(firstProd.retailCents) || 100)) + Math.max(0, Math.round(Number(firstProd.shippingCents) || 0));
      const bodyStr = JSON.stringify({
        id: 'evt_full_os_paid_1',
        type: 'checkout.session.completed',
        data: { object: { client_reference_id: orderId, payment_status: 'paid', amount_total: expectedTotal } },
      });
      const badHook = await fetch(`${liveServerUrl}/api/webhooks/stripe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': 't=1,v1=deadbeef' },
        body: bodyStr,
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = crypto.createHmac('sha256', STRIPE_WH_SECRET).update(`${ts}.${bodyStr}`).digest('hex');
      const goodHook = await fetch(`${liveServerUrl}/api/webhooks/stripe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${sig}` },
        body: bodyStr,
      });
      checkoutWebhookOk = Boolean(ckRes.ok && orderId && badHook.status === 401 && goodHook.status === 200);
      checkoutDetail = `order=${orderId || 'none'} ck=${ckRes.status} bad=${badHook.status} good=${goodHook.status}`;
    } else {
      checkoutDetail = `storeRes=${storeRes?.status} catOk=${catRes?.ok} prods=${catJson?.products?.length || 0}`;
    }
  }
  checks.push({ name: 'Live HTTP storefront checkout + HMAC webhook security (401 tampered / 200 signed)', ok: checkoutWebhookOk, detail: checkoutDetail });

  await b.screenshot(join(OUT_DIR, 'screenshots', 'commerce_studio_live.png'));
  appResults.push(comRes);
  console.log(`[${AGENT_ID}] ${comRes.status.toUpperCase()} commerce_studio`);

  // Reload persistence verification
  await bootDesktop(b, BASE_URL, OUT_DIR);
  const persisted = await b.evaluate(`(async () => ({
    venture_pipelines: await window.__SOVEREIGN_QA__.db.venture_pipelines.count(),
    commerce_stores: await window.__SOVEREIGN_QA__.db.commerce_stores.count(),
    commerce_products: await window.__SOVEREIGN_QA__.db.commerce_products.count(),
  }))()`);
  for (const p of products) {
    if (p.dexieTable && persisted[p.dexieTable] !== undefined) p.persistedCount = persisted[p.dexieTable];
  }
  await openAppClean(b, 'venture_studio');
} finally {
  await b.close();
  await liveSrv.stop().catch(() => {});
  if (ownVite && !ownVite.killed) ownVite.kill('SIGTERM');
}

const ok =
  appResults.length === APPS.length &&
  appResults.every(r => r.status === 'pass') &&
  checks.every(c => c.ok) &&
  products.length >= 3 &&
  products.every(p => p.ok);

const report = {
  agent: AGENT_ID,
  ok,
  appsExpected: APPS,
  appResults,
  checks,
  products,
};
writeAgentReport(OUT_DIR, AGENT_ID, report);
console.log(`[${AGENT_ID}] Done: ${appResults.filter(r => r.status === 'pass').length}/${APPS.length} apps, ${products.filter(p => p.ok).length}/${products.length} products.`);
process.exit(ok ? 0 : 1);
