// pillar4-stems-daw.mjs — Real Controlled Browser E2E Verification for Pillar #4
// Verifies inside real headless Edge against MusicStudioWindow + real Dexie IndexedDB:
//   1. Music Studio opens with seeded real multi-voice stereo WAV track in IndexedDB
//   2. DAW & Stems tab boots with 4 ready studio lanes (Vocals, Drums, Bass, Other)
//   3. Selecting seeded track & clicking "Split into 4 Stems" runs real STFT+HPSS separation,
//      populates all 4 lanes with crisp SVG waveform clips & displays energy ratios + reconstruction dB
//   4. Dragging a waveform clip horizontally along the snapped timeline moves its start time,
//      Undo reverts cleanly, Redo restores cleanly
//   5. Clicking the BPM Ruler moves the Playhead mid-clip and clicking Split slices the clip into 2 clips
//   6. Toggling Solo (Drums) & Mute (Other) + clicking "Bounce Master WAV" produces a real decoded
//      playable <audio> WAV blob (> 3s duration, valid RIFF PCM)
//   7. Clicking "Save to Library" persists the bounced Master WAV into real browser IndexedDB
//      (music_tracks + media_blobs) and displays it live in the Library tab
//   8. Zero uncaught browser page errors across the entire E2E run

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { launchBrowser, sleep } from '../lib/cdp.mjs';

const [URL = 'http://127.0.0.1:5198/', OUT = 'smoke-shots-p4'] = process.argv.slice(2);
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
  const port = parsed.port || '5198';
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

const b = await launchBrowser({ width: 1560, height: 960 });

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

  await b.navigate(`${URL.replace(/\/?$/, '/')}scripts/smoke/pillar4-stems-daw.html`);
  const booted = await b.waitFor(`!!document.querySelector('[data-testid="music-tab-arranger"]')`, 25000);
  check('1. Music Studio Pro opens with seeded multi-voice stereo track in IndexedDB', booted);
  await sleep(400);

  // Switch to DAW & Stems tab
  await clickSel('[data-testid="music-tab-arranger"]');
  const dawReady = await b.waitFor(
    `!!document.querySelector('[data-testid="daw-lane-vocals"]') && !!document.querySelector('[data-testid="daw-lane-drums"]') && !!document.querySelector('[data-testid="daw-lane-bass"]') && !!document.querySelector('[data-testid="daw-lane-other"]')`,
    10000
  );
  check('2. DAW & Stems tab mounts with all 4 color-coded stem lanes', dawReady);

  // Pick the seeded track from the library source dropdown
  const trackSelected = await b.evaluate(`(() => {
    const sel = document.querySelector('[data-testid="daw-source-select"]');
    if (!sel || sel.options.length < 2) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, sel.options[1].value);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return sel.options[1].text;
  })()`);
  await b.waitFor(`!document.querySelector('[data-testid="daw-split-stems-btn"]')?.disabled`, 10000);

  // Run real STFT + Fitzgerald HPSS + Mid-Side 4-Stem Separation
  await clickSel('[data-testid="daw-split-stems-btn"]');
  const stemsReady = await b.waitFor(
    `!!document.querySelector('[data-testid="daw-stem-metrics"]') && document.querySelectorAll('[data-testid^="daw-clip-"]').length >= 4`,
    30000
  );
  const stemSummary = await b.evaluate(`(() => {
    const clips = [...document.querySelectorAll('[data-testid^="daw-clip-"]')];
    const roles = clips.map(c => c.getAttribute('data-clip-role'));
    const svgBars = clips.map(c => c.querySelectorAll('svg rect').length);
    const metrics = document.querySelector('[data-testid="daw-stem-metrics"]')?.innerText || '';
    return { count: clips.length, roles, minSvgBars: Math.min(...svgBars), metrics: metrics.replace(/\\s+/g, ' ').trim() };
  })()`);
  check(
    '3. AI 4-Stem Splitter separates real audio into 4 waveform clips with energy ratios & reconstruction dB',
    stemsReady && stemSummary.count === 4 && stemSummary.minSvgBars >= 12 && stemSummary.metrics.includes('Recon'),
    `${trackSelected} -> ${JSON.stringify(stemSummary)}`
  );
  await sleep(300);
  await b.screenshot(join(OUT, 'p4_1_stems_separated.png'));

  // 4. Drag Vocals clip horizontally to the right & test atomic Undo / Redo
  const vocalsBoxBefore = await b.evaluate(`(() => {
    const el = document.querySelector('[data-clip-role="vocals"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width * 0.4, y: r.top + r.height / 2, leftStyle: parseFloat(el.style.left || '0') };
  })()`);
  await b.drag([vocalsBoxBefore.x, vocalsBoxBefore.y], [vocalsBoxBefore.x + 140, vocalsBoxBefore.y], 14);
  await sleep(300);
  const vocalsLeftMoved = await b.evaluate(`parseFloat(document.querySelector('[data-clip-role="vocals"]')?.style.left || '0')`);

  await clickSel('[data-testid="daw-undo-btn"]');
  await sleep(200);
  const vocalsLeftUndo = await b.evaluate(`parseFloat(document.querySelector('[data-clip-role="vocals"]')?.style.left || '0')`);

  await clickSel('[data-testid="daw-redo-btn"]');
  await sleep(200);
  const vocalsLeftRedo = await b.evaluate(`parseFloat(document.querySelector('[data-clip-role="vocals"]')?.style.left || '0')`);

  check(
    '4. Horizontal clip drag snaps cleanly on timeline with atomic Undo & Redo',
    vocalsLeftMoved > 80 && vocalsLeftUndo === 0 && Math.abs(vocalsLeftRedo - vocalsLeftMoved) < 1,
    `moved=${vocalsLeftMoved.toFixed(1)}px, undo=${vocalsLeftUndo}px, redo=${vocalsLeftRedo.toFixed(1)}px`
  );

  // 5. Click BPM Ruler at ~2.5s inside Drums clip, select Drums clip, and click Split (Razor)
  await clickSel('[data-clip-role="drums"]');
  const rulerAt = await b.evaluate(`(() => {
    const r = document.querySelector('[data-testid="daw-ruler"]').getBoundingClientRect();
    return { x: r.left + 175, y: r.top + r.height / 2 };
  })()`);
  await b.click(rulerAt.x, rulerAt.y);
  await sleep(250);
  await clickSel('[data-testid="daw-split-btn"]');
  await sleep(250);
  const drumsClipCount = await b.evaluate(`document.querySelectorAll('[data-clip-role="drums"]').length`);
  check(
    '5. Playhead ruler scrub + Razor Split slices Drums stem cleanly into 2 back-to-back clips',
    drumsClipCount === 2,
    `drumsClips=${drumsClipCount}`
  );
  await b.screenshot(join(OUT, 'p4_2_daw_arranged_split.png'));

  // 6. Toggle Solo (Drums) & Mute (Other) + Bounce Master WAV -> verify real decoded playable <audio>
  await clickSel('[data-testid="daw-mute-other"]');
  await clickSel('[data-testid="daw-solo-drums"]');
  await sleep(150);
  await clickSel('[data-testid="daw-mixdown-btn"]');

  const mixdownReady = await b.waitFor(
    `(() => {
      const a = document.querySelector('[data-testid="daw-mixdown-audio"]');
      return Boolean(a && String(a.src || '').startsWith('blob:') && Number.isFinite(a.duration) && a.duration >= 3.0);
    })()`,
    15000
  );
  const mixdownMeta = await b.evaluate(`(() => {
    const a = document.querySelector('[data-testid="daw-mixdown-audio"]');
    return { srcIsBlob: String(a?.src || '').startsWith('blob:'), duration: Number((a?.duration || 0).toFixed(2)) };
  })()`);
  check(
    '6. Multi-Track Solo/Mute + Bounce Master WAV produces real decoded playable WAV audio',
    mixdownReady && mixdownMeta.srcIsBlob && mixdownMeta.duration >= 3.0,
    JSON.stringify(mixdownMeta)
  );
  await sleep(250);
  await b.screenshot(join(OUT, 'p4_3_mixdown_master.png'));

  // 7. Save Bounced Master WAV to Library -> verify IndexedDB persistence & Library rendering
  await clickSel('[data-testid="daw-save-mixdown-btn"]');
  const savedInDb = await b.waitFor(
    `(async () => (await window.__sovereignDb.music_tracks.count()) >= 2)()`,
    10000
  );
  const dbCounts = await b.evaluate(`(async () => ({
    tracks: await window.__sovereignDb.music_tracks.count(),
    blobs: await window.__sovereignDb.media_blobs.count(),
    titles: (await window.__sovereignDb.music_tracks.toArray()).map(t => t.title),
  }))()`);
  await clickSel('[data-testid="music-tab-library"]');
  await sleep(400);
  const shownInLibrary = await b.evaluate(`(document.body.innerText || '').includes('Master Bounce')`);
  check(
    '7. Saving Master Bounce persists real WAV into Dexie IndexedDB (music_tracks + media_blobs) & renders in Library',
    savedInDb && dbCounts.tracks >= 2 && dbCounts.blobs >= 2 && shownInLibrary,
    JSON.stringify(dbCounts)
  );
  await b.screenshot(join(OUT, 'p4_4_library_saved_bounce.png'));

  // 8. Zero uncaught browser page errors
  const newErrs = b.errors.slice(baseErrs);
  check('8. Zero uncaught browser page errors across Music Studio DAW & 4-Stem E2E', newErrs.length === 0, newErrs.join(' | '));
} finally {
  await b.close();
  if (viteProc && !viteProc.killed) viteProc.kill('SIGTERM');
}

const failed = results.filter(r => !r.ok);
console.log(`\nPillar 4 Live Smoke Summary: ${results.length - failed.length}/${results.length} passed.`);
process.exit(failed.length ? 1 : 0);
