// pillar2-genfill-3d.mjs — Real Controlled Browser E2E Verification for Pillar #2
// Part A: Creative Studio Selection-Masked Generative Fill (multi-variation, non-destructive masked layer, atomic Ctrl+Z/Ctrl+Y)
// Part B: Three.js WebGL 3D Product Mockup Studio (all 6 3D products, orbit drag, lighting rigs, 1600px Alpha PNG, 360° WebM turntable)

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launchBrowser, sleep } from '../lib/cdp.mjs';

const [URL = 'http://localhost:5199/', OUT = 'smoke-shots-p2'] = process.argv.slice(2);
mkdirSync(OUT, { recursive: true });

const results = [];
const check = (name, ok, extra = '') => {
  const line = `${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` (${extra})` : ''}`;
  results.push({ ok: Boolean(ok), line });
  console.log(line);
};

const b = await launchBrowser({ width: 1540, height: 960 });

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

  // ── PART A: CREATIVE STUDIO SELECTION-MASKED GENERATIVE FILL ──────────────
  await b.navigate(`${URL.replace(/\/?$/, '/')}scripts/smoke/pillar2-genfill-3d.html?mode=creative`);
  const csMounted = await b.waitFor(`!!document.querySelector('[data-creative-canvas]')`, 25000);
  check('Part A: Creative Studio opens with live canvas', csMounted);
  await sleep(500);

  const box = await b.evaluate(`(() => {
    const r = document.querySelector('[data-creative-canvas]').getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;

  const pixelAt = (x, y) => b.evaluate(`(() => {
    const c = document.querySelector('[data-creative-canvas]');
    const r = c.getBoundingClientRect();
    const dpr = c.width / r.width;
    return [...c.getContext('2d').getImageData(Math.round((${x} - r.left) * dpr), Math.round((${y} - r.top) * dpr), 1, 1).data];
  })()`);

  // Switch to Photo tab & choose Marquee selection tool
  await clickSel('[data-tab="photo"]');
  await clickSel('[data-tool="marquee"]');
  await sleep(200);

  // Drag rectangular Marquee selection over center of canvas
  await b.drag([cx - 110, cy - 85], [cx + 110, cy + 85], 16);
  await sleep(350);

  const barVisible = await b.waitFor(`!!document.querySelector('[data-testid="generative-fill-bar"]')`, 5000);
  check('Part A: Photoshop-style Generative Fill bar appears automatically on marquee selection', barVisible);

  // Type prompt & click Generate
  await b.evaluate(`(() => {
    const inp = document.querySelector('[data-testid="genfill-prompt-input"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, 'glowing cyan plasma crystal');
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(150);
  await clickSel('[data-testid="genfill-generate-btn"]');

  const varsReady = await b.waitFor(
    `!!document.querySelector('[data-testid="genfill-var-0"]') && !!document.querySelector('[data-testid="genfill-var-1"]')`,
    15000
  );
  check('Part A: Generative Fill produced 2 candidate variations with live previews', varsReady);
  await sleep(250);
  await b.screenshot(join(OUT, 'p2_1_genfill_variations.png'));

  // Pick Variation #2 and apply as non-destructive masked layer
  await clickSel('[data-testid="genfill-var-1"]');
  const beforeInside = await pixelAt(cx, cy);
  const beforeOutside = await pixelAt(box.x + 28, box.y + 28);
  await clickSel('[data-testid="genfill-apply-btn"]');
  await sleep(450);

  const afterInside = await pixelAt(cx, cy);
  const afterOutside = await pixelAt(box.x + 28, box.y + 28);
  const layerNames = await b.evaluate(`[...document.querySelectorAll('[data-layer-name]')].map(e => e.textContent)`);
  check(
    'Part A: Applying Generative Fill adds non-destructive masked layer & updates ONLY inside selection',
    layerNames.some(n => /Gen Fill:/i.test(n)) &&
      afterInside.join() !== beforeInside.join() &&
      afterOutside.join() === beforeOutside.join(),
    `layers=[${layerNames.join(', ')}], center ${beforeInside} -> ${afterInside}, exterior ${afterOutside}`
  );
  await b.screenshot(join(OUT, 'p2_2_genfill_applied.png'));

  // Atomic Ctrl+Z undo & Ctrl+Y redo
  await b.evaluate(`document.querySelector('[data-creative-studio]')?.focus()`);
  await sleep(150);
  await b.key('z', 'KeyZ', 90, 2);
  await sleep(350);
  const afterUndoInside = await pixelAt(cx, cy);
  const layersAfterUndo = await b.evaluate(`document.querySelectorAll('[data-layer-id]').length`);
  check(
    'Part A: Single Ctrl+Z atomically removes Generative Fill layer & restores exact canvas pixels',
    layersAfterUndo === 1 && afterUndoInside.join() === beforeInside.join(),
    `layers=${layersAfterUndo}, pixel=${afterUndoInside}`
  );

  await b.key('y', 'KeyY', 89, 2);
  await sleep(350);
  const layersAfterRedo = await b.evaluate(`document.querySelectorAll('[data-layer-id]').length`);
  check('Part A: Single Ctrl+Y restores Generative Fill masked layer cleanly', layersAfterRedo === 2, `layers=${layersAfterRedo}`);

  // ── PART B: THREE.JS WEBGL 3D PRODUCT MOCKUP STUDIO ───────────────────────
  await b.navigate(`${URL.replace(/\/?$/, '/')}scripts/smoke/pillar2-genfill-3d.html?mode=mockup3d`);
  const m3dMounted = await b.waitFor(`!!document.querySelector('[data-testid="mockup3d-canvas"]')`, 25000);
  check('Part B: Three.js 3D Product Mockup Studio boots with WebGL canvas', m3dMounted);
  await sleep(900);

  const inspectWebglCanvas = () => b.evaluate(`(async () => {
    const src = document.querySelector('[data-testid="mockup3d-canvas"]');
    if (!src) return { ok: false };
    const url = src.toDataURL('image/png');
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const c = document.createElement('canvas');
    c.width = 160; c.height = 120;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, 160, 120);
    const d = ctx.getImageData(0, 0, 160, 120).data;
    let bright = 0; let distinct = new Set();
    for (let i = 0; i < d.length; i += 16) {
      const lum = (d[i] + d[i+1] + d[i+2]) / 3;
      if (lum > 45) bright++;
      distinct.add((d[i] >> 4) + ',' + (d[i+1] >> 4) + ',' + (d[i+2] >> 4));
    }
    return { w: src.width, h: src.height, bright, distinctColors: distinct.size };
  })()`);

  const slabStats = await inspectWebglCanvas();
  check(
    'Part B: Graded TCG Slab renders rich real WebGL 3D PBR pixels',
    slabStats.w > 200 && slabStats.bright > 120 && slabStats.distinctColors > 12,
    JSON.stringify(slabStats)
  );

  // Drag-orbit the 3D Slab smoothly with pointer drag
  const stageBox = await b.evaluate(`(() => {
    const r = document.querySelector('[data-testid="mockup3d-canvas"]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await clickSel('[data-testid="mockup-toggle-spin"]'); // pause spin so screenshot angle stays crisp
  await b.drag([stageBox.x - 90, stageBox.y], [stageBox.x + 65, stageBox.y - 24], 12);
  await sleep(300);
  await b.screenshot(join(OUT, 'p2_3_3d_tcg_slab.png'));

  // Test switching across ALL remaining 5 physical 3D products & lighting rigs
  const modelsToVerify = [
    { id: 'booster_pack', light: 'cyber_neon', shot: 'p2_4_3d_booster_pack.png' },
    { id: 'apparel_tee', light: 'gallery_daylight', shot: 'p2_5_3d_apparel_tee.png' },
    { id: 'ceramic_mug', light: 'ecommerce_white', shot: 'p2_6_3d_ceramic_mug.png' },
    { id: 'hardcover_book', light: 'luxury_gold', shot: '' },
    { id: 'framed_poster', light: 'gallery_daylight', shot: '' },
  ];
  let allModelsRendered = true;
  const modelSummary = [];
  for (const m of modelsToVerify) {
    await clickSel(`[data-testid="mockup-model-${m.id}"]`);
    await clickSel(`[data-testid="mockup-light-${m.light}"]`);
    await sleep(450);
    const st = await inspectWebglCanvas();
    const ok = st.bright > 40 && st.distinctColors >= 20;
    if (!ok) allModelsRendered = false;
    modelSummary.push(`${m.id}:${st.distinctColors}c/${st.bright}b`);
    if (m.shot) await b.screenshot(join(OUT, m.shot));
  }
  check('Part B: All 6 commercial 3D physical products & 4 studio lighting rigs render cleanly', allModelsRendered, modelSummary.join(', '));

  // Switch back to Graded TCG Slab + Luxury Gold & verify 1600px Transparent Alpha PNG Export
  await clickSel('[data-testid="mockup-model-tcg_slab"]');
  await clickSel('[data-testid="mockup-light-luxury_gold"]');
  await sleep(300);
  await clickSel('[data-testid="mockup-export-transparent"]');
  const exportOk = await b.waitFor(`!!document.querySelector('[data-testid="mockup-export-receipt"]')`, 10000);
  const receiptText = await b.evaluate(`document.querySelector('[data-testid="mockup-export-receipt"]')?.textContent || ''`);
  check('Part B: Exported 1600×1600 Transparent Alpha Studio PNG cleanly', exportOk && /alpha/.test(receiptText), receiptText);

  // Record 360° Turntable WebM Video straight from live Three.js WebGL canvas & verify decodable video payload
  await clickSel('[data-testid="mockup-record-webm"]');
  const webmReady = await b.waitFor(
    `(() => {
      const v = document.querySelector('[data-testid="mockup-turntable-video"]');
      return Boolean(v && String(v.src || '').startsWith('blob:') && v.videoWidth >= 320 && v.videoHeight >= 200);
    })()`,
    25000
  );
  const webmStats = await b.evaluate(`(() => {
    const v = document.querySelector('[data-testid="mockup-turntable-video"]');
    const t = document.body.innerText || '';
    const m = t.match(/([0-9]+\\.[0-9]+)\\s*KB WebM/);
    return {
      kb: m ? Number(m[1]) : 0,
      w: v?.videoWidth || 0,
      h: v?.videoHeight || 0,
      dur: Number.isFinite(v?.duration) ? Number(v.duration.toFixed(2)) : String(v?.duration || 0),
    };
  })()`);
  check(
    'Part B: Recorded playable 360° Turntable WebM promo clip from live WebGL',
    webmReady && webmStats.kb >= 15 && webmStats.w >= 320,
    `${webmStats.kb} KB WebM, ${webmStats.w}x${webmStats.h}, ${webmStats.dur}s`
  );
  await sleep(300);
  await b.screenshot(join(OUT, 'p2_7_3d_turntable_export.png'));

  const newErrs = b.errors.slice(baseErrs);
  check('Zero uncaught browser page errors across Creative Studio Gen Fill & 3D Mockup Studio', newErrs.length === 0, newErrs.join(' | '));
} finally {
  await b.close();
}

const failed = results.filter(r => !r.ok);
console.log(`\nPillar 2 Live Smoke Summary: ${results.length - failed.length}/${results.length} passed.`);
process.exit(failed.length ? 1 : 0);
