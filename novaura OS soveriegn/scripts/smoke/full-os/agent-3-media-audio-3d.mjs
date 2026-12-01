// agent-3-media-audio-3d.mjs — 4 Visual, 3D & Audio Studio Apps QA + Real Products

import { join } from 'node:path';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { launchBrowser, sleep } from '../../lib/cdp.mjs';
import {
  DEFAULT_BASE_URL,
  bootDesktop,
  crawlAppWindow,
  ensureViteServer,
  openAppClean,
  verifySavedProduct,
  writeAgentReport,
} from './harness.mjs';

const AGENT_ID = 'agent-3-media-audio-3d';
const [
  BASE_URL = DEFAULT_BASE_URL,
  OUT_DIR = 'scratch/full-os-products',
  PORT_ARG = '9613',
] = process.argv.slice(2);

const APPS = ['creative_studio', 'media_foundry', 'music_studio', 'media_deck'];

const ownVite = process.argv.length <= 2 ? await ensureViteServer(BASE_URL) : null;
const productDir = join(OUT_DIR, 'products', AGENT_ID);
rmSync(productDir, { recursive: true, force: true });
mkdirSync(productDir, { recursive: true });

const b = await launchBrowser({
  width: 1560,
  height: 960,
  debugPort: Number(PORT_ARG) || 9613,
  downloadDir: productDir,
  stubPrint: true,
});

const appResults = [];
const products = [];

async function captureDownload(beforeSet, targetName, meta) {
  const dlPath = await b.waitForNewDownload(beforeSet, 25000).catch(() => null);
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

  // ── 1. Creative Studio (Paint / Photo / Gen Fill / PNG + PSD + .novaart) ─
  const csRes = await crawlAppWindow(b, 'creative_studio', OUT_DIR, { maxTabs: 6 });
  await openAppClean(b, 'creative_studio');

  const hasCanvas = await b.waitFor(`!!document.querySelector('[data-creative-canvas]')`, 8000);
  if (!hasCanvas) {
    // Open File -> New document if empty
    await b.clickSelector('[data-menu="file"]').catch(() => {});
    await b.clickSelector('[data-action="file-new"]').catch(() => {});
    await sleep(250);
    await b.clickButton('Create').catch(() => {});
    await b.waitFor(`!!document.querySelector('[data-creative-canvas]')`, 8000);
  }

  // Paint + Selection-Masked Generative Fill
  await b.clickSelector('[data-tab="photo"]').catch(() => {});
  await b.clickSelector('[data-tool="marquee"]').catch(() => {});
  const box = await b.evaluate(`(() => {
    const c = document.querySelector('[data-creative-canvas]');
    if (!c) return null;
    const r = c.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
  if (box && box.w > 100) {
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    await b.drag([cx - 80, cy - 60], [cx + 80, cy + 60], 12);
    await sleep(250);
    if (await b.waitFor(`!!document.querySelector('[data-testid="generative-fill-bar"]')`, 4000)) {
      await b.setInput('[data-testid="genfill-prompt-input"]', 'bioluminescent aurora crystal').catch(() => {});
      await b.clickSelector('[data-testid="genfill-generate-btn"]').catch(() => {});
      if (await b.waitFor(`!!document.querySelector('[data-testid="genfill-apply-btn"]')`, 12000)) {
        await b.clickSelector('[data-testid="genfill-apply-btn"]').catch(() => {});
        await sleep(350);
      }
    }
  }

  // Export PNG and PSD + Save to Files
  for (const exp of [
    { fmt: 'png', file: 'creative-studio-master.png', minBytes: 2000 },
    { fmt: 'psd', file: 'creative-studio-layers.psd', minBytes: 2000 },
  ]) {
    const before = b.snapshotDownloadNames();
    await b.clickSelector('[data-menu="file"]').catch(() => {});
    await sleep(150);
    await b.clickSelector('[data-action="file-export"]').catch(() => {});
    await b.waitFor(`!!document.querySelector('[data-export-dialog]')`, 5000);
    await b.clickSelector(`[data-format="${exp.fmt}"]`).catch(() => {});
    await sleep(150);
    await b.clickSelector('[data-action="run-export"]').catch(() => {});
    await captureDownload(before, exp.file, {
      name: `Creative Studio Export (${exp.fmt.toUpperCase()})`,
      appId: 'creative_studio',
      expectedFormat: exp.fmt,
      minBytes: exp.minBytes,
      dexieTable: 'documents',
    });
    await sleep(250);
  }
  await b.clickSelector('[data-menu="file"]').catch(() => {});
  await b.clickSelector('[data-action="file-save"]').catch(() => {});
  await sleep(300);
  appResults.push(csRes);
  console.log(`[${AGENT_ID}] ${csRes.status.toUpperCase()} creative_studio`);

  // ── 2. Media Foundry + Interactive Three.js 3D Product Mockup Studio ─────
  const mfRes = await crawlAppWindow(b, 'media_foundry', OUT_DIR, { maxTabs: 8 });
  await openAppClean(b, 'media_foundry');
  await b.clickButton('3D Mockups').catch(() => {});
  const webglReady = await b.waitFor(`!!document.querySelector('[data-testid="mockup3d-canvas"]')`, 15000);
  if (webglReady) {
    await sleep(600);
    await b.clickSelector('[data-testid="mockup-model-booster_pack"]').catch(() => {});
    await b.clickSelector('[data-testid="mockup-light-cyber_neon"]').catch(() => {});
    await sleep(350);

    // Export 1600px Transparent Alpha PNG
    const beforePng = b.snapshotDownloadNames();
    await b.clickSelector('[data-testid="mockup-export-transparent"]').catch(() => {});
    await captureDownload(beforePng, 'mockup-3d-transparent-1600px.png', {
      name: '3D Mockup Transparent Studio PNG (1600px)',
      appId: 'media_foundry',
      expectedFormat: 'png',
      minBytes: 8000,
    });

    // Record & Download 360 Turntable WebM
    await b.clickSelector('[data-testid="mockup-record-webm"]').catch(() => {});
    const webmReady = await b.waitFor(
      `(() => { const v = document.querySelector('[data-testid="mockup-turntable-video"]'); return Boolean(v && String(v.src || '').startsWith('blob:') && v.videoWidth >= 200); })()`,
      25000
    );
    if (webmReady) {
      const beforeWebm = b.snapshotDownloadNames();
      await b.clickButton('Download WebM').catch(() => {});
      await captureDownload(beforeWebm, 'mockup-3d-turntable-360.webm', {
        name: '3D Mockup 360 Turntable Video (.webm)',
        appId: 'media_foundry',
        expectedFormat: 'webm',
        minBytes: 8000,
      });
    } else {
      products.push({ name: '3D Mockup 360 Turntable Video (.webm)', appId: 'media_foundry', ok: false, error: 'Turntable video failed to render' });
    }
  }
  appResults.push(mfRes);
  console.log(`[${AGENT_ID}] ${mfRes.status.toUpperCase()} media_foundry`);

  // ── 3. Music Studio Pro (Seed WAV -> 4-Stem Separation -> DAW Bounce + Save) ─
  await b.evaluate(`(async () => {
    const sr = 22050;
    const sec = 3.5;
    const len = Math.floor(sr * sec);
    const left = new Float32Array(len);
    const right = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const vox = Math.sin(2 * Math.PI * 520 * t) * 0.25;
      const bass = Math.sin(2 * Math.PI * 98 * t) * 0.3;
      const beatPhase = (t * 2) % 1;
      const drm = beatPhase < 0.08 ? Math.exp(-beatPhase * 35) * 0.35 : 0;
      left[i] = vox + bass + drm;
      right[i] = vox * 0.95 - bass * 0.4 + drm;
    }
    const buf = new ArrayBuffer(44 + len * 4);
    const dv = new DataView(buf);
    const writeStr = (off, s) => { for (let k = 0; k < s.length; k++) dv.setUint8(off + k, s.charCodeAt(k)); };
    writeStr(0, 'RIFF'); dv.setUint32(4, 36 + len * 4, true); writeStr(8, 'WAVEfmt ');
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 2, true);
    dv.setUint32(24, sr, true); dv.setUint32(28, sr * 4, true);
    dv.setUint16(32, 4, true); dv.setUint16(34, 16, true); writeStr(36, 'data'); dv.setUint32(40, len * 4, true);
    let pos = 44;
    for (let i = 0; i < len; i++) {
      dv.setInt16(pos, Math.max(-32767, Math.min(32767, Math.round(left[i] * 32767))), true); pos += 2;
      dv.setInt16(pos, Math.max(-32767, Math.min(32767, Math.round(right[i] * 32767))), true); pos += 2;
    }
    const wavBlob = new Blob([buf], { type: 'audio/wav' });
    const db = window.__SOVEREIGN_QA__.db;
    const id = 'qa_seed_track_' + Date.now();
    await db.media_blobs.put({ id: id + '_audio', kind: 'audio', mimeType: 'audio/wav', blob: wavBlob, createdAt: new Date().toISOString() });
    await db.music_tracks.put({
      id,
      title: 'QA Aurora Synth Seed',
      artist: 'QA Swarm',
      genre: 'Synthwave',
      duration: sec,
      bpm: 120,
      audioBlobId: id + '_audio',
      createdAt: new Date().toISOString(),
      published: false,
      liked: true,
    });
  })()`);

  const msRes = await crawlAppWindow(b, 'music_studio', OUT_DIR, { maxTabs: 8 });
  await openAppClean(b, 'music_studio');
  await b.clickSelector('[data-testid="music-tab-arranger"]').catch(() => {});
  if (await b.waitFor(`!!document.querySelector('[data-testid="daw-source-select"]')`, 8000)) {
    await b.evaluate(`(() => {
      const sel = document.querySelector('[data-testid="daw-source-select"]');
      if (sel && sel.options.length > 1) {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, sel.options[1].value);
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()`);
    await b.waitFor(`!document.querySelector('[data-testid="daw-split-stems-btn"]')?.disabled`, 8000);
    await b.clickSelector('[data-testid="daw-split-stems-btn"]').catch(() => {});
    await b.waitFor(`document.querySelectorAll('[data-testid^="daw-clip-"]').length >= 4`, 25000);
    await b.clickSelector('[data-testid="daw-mixdown-btn"]').catch(() => {});
    const mixReady = await b.waitFor(`!!document.querySelector('[data-testid="daw-mixdown-audio"]')`, 15000);
    if (mixReady) {
      await b.clickSelector('[data-testid="daw-save-mixdown-btn"]').catch(() => {});
      await sleep(400);
      const beforeWav = b.snapshotDownloadNames();
      await b.clickButton('Download WAV').catch(() => {});
      await captureDownload(beforeWav, 'music-studio-master-bounce.wav', {
        name: 'Music Studio DAW Mastered Bounce (.wav)',
        appId: 'music_studio',
        expectedFormat: 'wav',
        minBytes: 16000,
        dexieTable: 'music_tracks',
      });
    }
  }
  appResults.push(msRes);
  console.log(`[${AGENT_ID}] ${msRes.status.toUpperCase()} music_studio`);

  // ── 4. Media Deck ───────────────────────────────────────────────────────
  const mdRes = await crawlAppWindow(b, 'media_deck', OUT_DIR, { maxTabs: 8 });
  appResults.push(mdRes);
  console.log(`[${AGENT_ID}] ${mdRes.status.toUpperCase()} media_deck`);

  // ── Reload persistence verification ─────────────────────────────────────
  await bootDesktop(b, BASE_URL, OUT_DIR);
  const persisted = await b.evaluate(`(async () => ({
    music_tracks: await window.__SOVEREIGN_QA__.db.music_tracks.count(),
    documents: await window.__SOVEREIGN_QA__.db.documents.count(),
  }))()`);
  for (const p of products) {
    if (p.dexieTable && persisted[p.dexieTable] !== undefined) {
      p.persistedCount = persisted[p.dexieTable];
    }
  }
  await openAppClean(b, 'media_deck');
} finally {
  await b.close();
  if (ownVite && !ownVite.killed) ownVite.kill('SIGTERM');
}

const ok =
  appResults.length === APPS.length &&
  appResults.every(r => r.status === 'pass') &&
  products.length >= 5 &&
  products.every(p => p.ok);

const report = {
  agent: AGENT_ID,
  ok,
  appsExpected: APPS,
  appResults,
  products,
};
writeAgentReport(OUT_DIR, AGENT_ID, report);
console.log(`[${AGENT_ID}] Done: ${appResults.filter(r => r.status === 'pass').length}/${APPS.length} apps, ${products.filter(p => p.ok).length}/${products.length} products.`);
process.exit(ok ? 0 : 1);
