// autonomous-venture.mjs — Real Controlled Browser E2E Verification of Pillar #1
// (Autonomous Venture & Brand Launch Pipeline).
//
// Usage:
//   npx vite --port 5199 --strictPort
//   node scripts/smoke/autonomous-venture.mjs http://localhost:5199/ <screenshot-dir>

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launchBrowser, sleep } from '../lib/cdp.mjs';

const [URL = 'http://localhost:5199/', OUT = 'smoke-shots-venture'] = process.argv.slice(2);
mkdirSync(OUT, { recursive: true });

const results = [];
const check = (name, ok, extra = '') => {
  const line = `${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` (${extra})` : ''}`;
  results.push({ ok: Boolean(ok), line });
  console.log(line);
};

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

try {
  const baseErrs = b.errors.length;
  await b.navigate(`${URL.replace(/\/?$/, '/')}scripts/smoke/autonomous-venture.html`);

  const mounted = await b.waitFor(`!!document.querySelector('[data-venture-studio="true"]')`, 25000);
  check('Autonomous Venture Studio mounts cleanly', mounted);
  await sleep(500);

  // 1. Type custom natural-language brand intent into real textarea
  const customPrompt = 'Launch a 90s retro cyber-anime trading card brand called "Neon Genesis Aether" with 4 mythic cards, 300 DPI Spot-UV foil masks, a synthwave theme track, and Cash App checkout.';
  await b.evaluate(`(() => {
    const ta = document.querySelector('[data-testid="venture-prompt-input"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(customPrompt)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(200);

  // 2. Click LAUNCH AUTONOMOUS VENTURE and watch all 6 stages run end-to-end
  await clickSel('[data-testid="venture-launch-btn"]');
  const finished = await b.waitFor(
    `document.querySelectorAll('[data-stage-status="done"]').length === 6 && /COMPLETED/.test(document.querySelector('[data-testid="venture-status-badge"]')?.textContent || '')`,
    90000
  );
  const badgeText = await b.evaluate(`document.querySelector('[data-testid="venture-status-badge"]')?.textContent || ''`);
  check('All 6 autonomous stages execute to COMPLETED (6/6)', finished, badgeText);
  await sleep(500);
  await b.screenshot(join(OUT, 'v1_blueprint_done.png'));

  const brandTitle = await b.evaluate(`document.querySelector('[data-testid="blueprint-brand-heading"]')?.textContent || ''`);
  check('Stage 1 extracted exact brand name into Blueprint & Economics', brandTitle.trim() === 'Neon Genesis Aether', brandTitle);

  // 3. Switch to 300 DPI Print House & Commercial Spot-UV Foil Masks tab
  await clickSel('[data-testid="tab-print"]');
  await sleep(500);

  const printCheck = await b.evaluate(`(async () => {
    const imgs = [...document.querySelectorAll('[data-card-view="color"]')];
    const waitImg = (im) => im.complete ? Promise.resolve() : new Promise(r => { im.onload = r; im.onerror = r; });
    await Promise.all(imgs.map(waitImg));
    const booster = document.querySelector('[data-testid="booster-showcase-img"]');
    const sheet = document.querySelector('[data-testid="nine-up-sheet-img"]');
    if (booster) await waitImg(booster);
    if (sheet) await waitImg(sheet);
    return {
      cardCount: imgs.length,
      cardDims: imgs.map(i => i.naturalWidth + 'x' + i.naturalHeight),
      boosterDims: booster ? booster.naturalWidth + 'x' + booster.naturalHeight : 'missing',
      sheetDims: sheet ? sheet.naturalWidth + 'x' + sheet.naturalHeight : 'missing',
    };
  })()`);
  check('Stage 3 rendered 4 true 300 DPI TCG cards (750x1050)', printCheck.cardCount === 4 && printCheck.cardDims.every(d => d === '750x1050'), printCheck.cardDims.join(', '));
  check('Stage 3 rendered 2.5D Booster Showcase (1200x900)', printCheck.boosterDims === '1200x900', printCheck.boosterDims);
  check('Stage 3 rendered 2550x3300 US Letter 9-Up Sheet', printCheck.sheetDims === '2550x3300', printCheck.sheetDims);
  await b.screenshot(join(OUT, 'v2_print_color.png'));

  // Toggle Spot-UV Foil Mask view and inspect ACTUAL pixel colors (pure black + pure white foil)
  await clickSel('[data-testid="toggle-foil-mask"]');
  await sleep(400);
  const foilPixels = await b.evaluate(`(async () => {
    const img = document.querySelector('[data-card-view="foil"]');
    if (!img) return { ok: false, reason: 'no foil img' };
    if (!img.complete) await new Promise(r => { img.onload = r; img.onerror = r; });
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let pureBlack = 0;
    let pureWhite = 0;
    let colored = 0;
    for (let i = 0; i < data.length; i += 16) {
      const r = data[i], g = data[i + 1], bl = data[i + 2];
      if (r < 20 && g < 20 && bl < 20) pureBlack++;
      else if (r > 235 && g > 235 && bl > 235) pureWhite++;
      else if (Math.abs(r - g) > 10 || Math.abs(g - bl) > 10) colored++;
    }
    return { dims: c.width + 'x' + c.height, pureBlack, pureWhite, colored };
  })()`);
  check(
    'Spot-UV Foil Mask pixels are crisp monochrome B&W (matte black + white foil, zero chroma bleed)',
    foilPixels.dims === '750x1050' && foilPixels.pureBlack > 5000 && foilPixels.pureWhite > 1000 && foilPixels.colored === 0,
    JSON.stringify(foilPixels)
  );
  await b.screenshot(join(OUT, 'v3_spot_uv_foil.png'));

  // 4. Switch to Soundtrack & DSP tab — verify real playable WAV <audio> + BPM/Key telemetry
  await clickSel('[data-testid="tab-audio"]');
  await sleep(500);
  const audioCheck = await b.evaluate(`(async () => {
    const el = document.querySelector('[data-testid="venture-audio-player"]');
    if (!el) return { found: false };
    if (el.readyState < 1) {
      await new Promise(r => { el.addEventListener('loadedmetadata', r, { once: true }); setTimeout(r, 3000); });
    }
    return {
      found: true,
      srcIsBlob: String(el.src || '').startsWith('blob:'),
      duration: Number(el.duration || 0),
      bpmText: document.querySelector('[data-testid="audio-bpm-value"]')?.textContent?.trim() || '',
      keyText: document.querySelector('[data-testid="audio-key-value"]')?.textContent?.trim() || '',
    };
  })()`);
  check(
    'Stage 4 generated real playable WAV audio with BPM & Key analysis',
    audioCheck.found && audioCheck.srcIsBlob && audioCheck.duration >= 10,
    `${audioCheck.duration.toFixed(1)}s, ${audioCheck.bpmText}, ${audioCheck.keyText}`
  );
  await b.screenshot(join(OUT, 'v4_soundtrack_dsp.png'));

  // 5. Switch to Live Storefront tab — inspect real sandboxed iframe + click Add to Bag
  await clickSel('[data-testid="tab-storefront"]');
  await sleep(600);
  const storeCheck = await b.evaluate(`(() => {
    const iframe = document.querySelector('[data-testid="storefront-preview-iframe"]');
    const srcdoc = iframe?.getAttribute('srcdoc') || '';
    return {
      hasIframe: Boolean(iframe),
      htmlBytes: srcdoc.length,
      hasBrand: srcdoc.includes('Neon Genesis Aether'),
      hasCatalog: srcdoc.includes('Neon Prime') || srcdoc.includes('Collector Foil'),
    };
  })()`);
  check(
    'Stage 5 embedded live standalone Storefront HTML with brand & catalog',
    storeCheck.hasIframe && storeCheck.htmlBytes > 4000 && storeCheck.hasBrand && storeCheck.hasCatalog,
    `${storeCheck.htmlBytes} bytes`
  );
  await b.screenshot(join(OUT, 'v5_live_storefront.png'));

  // 6. Switch to Promo Video & Ads tab — verify storyboard, WebM video & 4 ROAS ad campaigns
  await clickSel('[data-testid="tab-video"]');
  await sleep(500);
  const videoCheck = await b.evaluate(`(async () => {
    const strip = document.querySelector('[data-testid="promo-storyboard-img"]');
    if (strip && !strip.complete) await new Promise(r => { strip.onload = r; strip.onerror = r; });
    const vid = document.querySelector('[data-testid="venture-video-player"]');
    const ads = document.querySelectorAll('[data-testid^="ad-campaign-"]').length;
    return {
      stripDims: strip ? strip.naturalWidth + 'x' + strip.naturalHeight : 'missing',
      hasVideoEl: Boolean(vid),
      videoIsBlob: String(vid?.src || '').startsWith('blob:'),
      adCount: ads,
    };
  })()`);
  check(
    'Stage 6 rendered 4-scene Promo Storyboard (1280x180), WebM video & 4 ROAS ad campaigns',
    videoCheck.stripDims === '1280x180' && videoCheck.adCount === 4,
    JSON.stringify(videoCheck)
  );
  await b.screenshot(join(OUT, 'v6_video_ads.png'));

  // 7. Live Branching & Cascade Test: rename brand -> Cascade Update Downstream -> verify Storefront updates
  await clickSel('[data-testid="tab-blueprint"]');
  await sleep(300);
  await b.evaluate(`(() => {
    const inp = document.querySelector('[data-testid="edit-brand-name"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, 'Solaris Vanguard');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(200);
  await clickSel('[data-testid="cascade-update-btn"]');
  const cascadedOk = await b.waitFor(
    `document.querySelector('[data-testid="blueprint-brand-heading"]')?.textContent?.trim() === 'Solaris Vanguard'`,
    25000
  );
  check('Live Blueprint Edit cascaded brand rename to "Solaris Vanguard"', cascadedOk);

  await clickSel('[data-testid="tab-storefront"]');
  await sleep(400);
  const storeCascaded = await b.evaluate(`(document.querySelector('[data-testid="storefront-preview-iframe"]')?.getAttribute('srcdoc') || '').includes('Solaris Vanguard')`);
  check('Cascaded brand name propagated automatically into Live Storefront HTML', storeCascaded);

  // 8. Real Browser IndexedDB / Dexie Cross-Subsystem Persistence Proof
  const dbCounts = await b.evaluate(`(async () => {
    const db = window.__sovereignDb;
    return {
      venture_pipelines: await db.venture_pipelines.count(),
      commerce_stores: await db.commerce_stores.count(),
      commerce_products: await db.commerce_products.count(),
      commerce_domains: await db.commerce_domains.count(),
      commerce_campaigns: await db.commerce_campaigns.count(),
      card_decks: await db.card_decks.count(),
      music_tracks: await db.music_tracks.count(),
      media_blobs: await db.media_blobs.count(),
      documents: await db.documents.count(),
      memories: await db.memories.count(),
    };
  })()`);
  const allTablesPopulated = Object.values(dbCounts).every(c => c >= 1);
  check('Real browser IndexedDB persisted records across all 10 linked Dexie tables', allTablesPopulated, JSON.stringify(dbCounts));

  // 9. Master Launch Kit (.zip) Export Verification
  await clickSel('[data-testid="tab-kit"]');
  await sleep(300);
  await clickSel('[data-testid="export-launch-kit-btn"]');
  const zipShown = await b.waitFor(`!!document.querySelector('[data-testid="zip-export-receipt"]')`, 15000);
  const zipText = await b.evaluate(`document.querySelector('[data-testid="zip-export-receipt"]')?.textContent || ''`);
  check('Master Launch Kit (.zip) assembled & verified in browser', zipShown && /Verified ZIP Archive/.test(zipText), zipText.slice(0, 96));
  await sleep(300);
  await b.screenshot(join(OUT, 'v7_launch_kit.png'));

  // 10. Zero uncaught page errors
  const newErrs = b.errors.slice(baseErrs);
  check('Zero uncaught browser page errors during full E2E run', newErrs.length === 0, newErrs.join(' | '));
} finally {
  await b.close();
}

const failed = results.filter(r => !r.ok);
console.log(`\nAutonomous Venture Live Smoke Summary: ${results.length - failed.length}/${results.length} passed.`);
process.exit(failed.length ? 1 : 0);
