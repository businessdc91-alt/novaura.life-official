// harness.mjs — Shared Full-OS Multi-Agent Live Browser QA, Link Crawler & Product Verifier
// Runs against scripts/smoke/full-os/desktop.html inside headless Edge via CDP.

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { sleep } from '../../lib/cdp.mjs';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:5210/';

// Any visible button/link matching this regex is NEVER clicked automatically by generic link/tab crawlers.
export const UNSAFE_CLICK_PATTERN =
  '\\b(delete|remove|reset|wipe|revoke|factory|clear all|clear art|clear canvas|release|decline|switch profile|close window|disconnect|merge pr|replace this node|merge older backup|activate pro|logout|sign out|sign-out|strict air-gapped|kill switch|stop agency|destroy|purge|uninstall|format|erase|reinstall|factory reset|execute cryptographic wipe)\\b';

export async function ensureViteServer(baseUrl = DEFAULT_BASE_URL, envExtra = {}) {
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
  const port = parsed.port || '5210';
  const host = parsed.hostname || '127.0.0.1';
  const child = spawn(
    process.execPath,
    ['node_modules/vite/bin/vite.js', '--host', host, '--port', String(port), '--strictPort'],
    {
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, VITE_SOVEREIGN_OPEN_BETA: 'true', ...envExtra },
    }
  );
  for (let i = 0; i < 120; i++) {
    if (await probe()) return child;
    await sleep(350);
  }
  try { child.kill('SIGTERM'); } catch {}
  throw new Error(`Vite dev server failed to listen on ${baseUrl}`);
}

export async function bootDesktop(b, baseUrl, outDir) {
  mkdirSync(join(outDir, 'screenshots'), { recursive: true });
  mkdirSync(join(outDir, 'products'), { recursive: true });
  mkdirSync(join(outDir, 'reports'), { recursive: true });
  const targetUrl = `${baseUrl.replace(/\/?$/, '/')}scripts/smoke/full-os/desktop.html`;
  await b.navigate(targetUrl);
  const ok = await b.waitFor(
    `Boolean(window.__SOVEREIGN_QA__ && document.querySelector('button[title="App Launcher (Ctrl+K)"]'))`,
    45000
  );
  if (!ok) {
    const snap = await b.evaluate(`(() => ({
      hasQa: Boolean(window.__SOVEREIGN_QA__),
      bootPhase: window.__SOVEREIGN_QA__?.kernel?.bootPhase || null,
      text: (document.body?.innerText || '').slice(0, 300),
    }))()`).catch(() => ({}));
    throw new Error(`Sovereign Desktop failed to boot at ${targetUrl}. Snap=${JSON.stringify(snap)} Errors: ${b.errors.join(' | ')}`);
  }
  await sleep(600);
}

export function classifyErrors(rawErrors = []) {
  const fatalErrors = [];
  const benignOfflineLogs = [];
  for (const err of rawErrors) {
    const s = String(err || '');
    const isOfflineNetwork =
      (/127\.0\.0\.1:(11434|1234|8188|3000|8080|9095)|localhost:(11434|1234|8188|3000)|ECONNREFUSED|ERR_CONNECTION_REFUSED|api\.binance|huggingface|ollama|lmstudio|comfyui|NotAllowedError|AudioContext|favicon/i.test(s) ||
        (/LiveVoice|queryLocalAi|DualInferenceService/i.test(s) && /Failed to fetch|NetworkError/i.test(s))) &&
      !/^exception:/i.test(s) &&
      !/ReferenceError|SyntaxError|RangeError|KernelErrorBoundary/i.test(s);
    if (isOfflineNetwork) benignOfflineLogs.push(s);
    else fatalErrors.push(s);
  }
  return { fatalErrors, benignOfflineLogs };
}

export async function openAppClean(b, appId, props = {}) {
  await b.evaluate(`window.__SOVEREIGN_QA__.closeAllWindows()`);
  await sleep(150);
  await b.evaluate(`window.__SOVEREIGN_QA__.openApp(${JSON.stringify(appId)}, ${JSON.stringify(props)})`);
  const mounted = await b.waitFor(
    `(() => {
      const wins = window.__SOVEREIGN_QA__.getOpenWindows();
      const hit = wins.some(w => w.type === ${JSON.stringify(appId)});
      if (!hit) return false;
      const nodes = [...document.querySelectorAll('[data-window-id]')];
      const target = nodes[nodes.length - 1];
      if (!target) return false;
      const sec = target.querySelector('section');
      const body = (sec?.children?.[1] || target).innerText || '';
      return body.trim().length > 0 && body.trim() !== 'Loading…';
    })()`,
    45000
  );
  await sleep(350);
  return mounted;
}

export async function getActiveWindowId(b) {
  return b.evaluate(`(() => {
    const nodes = [...document.querySelectorAll('[data-window-id]')];
    const last = nodes[nodes.length - 1];
    return last ? last.getAttribute('data-window-id') : null;
  })()`);
}

export async function maximizeActiveWindow(b) {
  await b.evaluate(`(() => {
    const nodes = [...document.querySelectorAll('[data-window-id]')];
    const last = nodes[nodes.length - 1];
    if (!last) return false;
    const maxBtn = last.querySelector('button[title="Maximize"], button[aria-label="Maximize"]');
    if (maxBtn) { maxBtn.click(); return true; }
    return false;
  })()`);
  await sleep(220);
}

/**
 * Clicks through every safe visible tab/filter/nav control inside the active window,
 * audits <a> links and <img> tags, checks for KernelErrorBoundary crashes or uncaught JS errors,
 * and saves a PNG screenshot.
 */
export async function crawlAppWindow(b, appId, outDir, opts = {}) {
  const {
    props = {},
    maxTabs = 14,
    skipOpen = false,
    maximize = false,
    extraSafeClickDelayMs = 260,
    screenshotName = appId,
  } = opts;

  const errStart = b.errors.length;
  const mounted = skipOpen ? true : await openAppClean(b, appId, props);
  if (maximize) await maximizeActiveWindow(b);

  const initialAudit = await b.evaluate(`(() => {
    const nodes = [...document.querySelectorAll('[data-window-id]')];
    const win = nodes[nodes.length - 1] || document.body;
    const text = win?.innerText || '';
    const crashed = /Something went wrong|Window Crashed|POP-OUT AUTO-REPAIR/i.test(text) && !${JSON.stringify(appId === 'sovereign_repair')};
    const anchors = [...win.querySelectorAll('a')].map(a => ({
      href: a.getAttribute('href') || '',
      text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 60),
    }));
    const invalidAnchors = anchors.filter(a => !a.href || /^javascript:/i.test(a.href.trim()));
    const brokenImages = [...win.querySelectorAll('img')]
      .filter(img => img.complete && img.naturalWidth === 0 && img.getAttribute('src'))
      .map(img => String(img.getAttribute('src') || '').slice(0, 80));

    // Discover safe tab/nav/filter buttons inside window body (excluding title bar controls).
    const section = win.querySelector('section') || win;
    const bodyEl = (section.children && section.children[1]) ? section.children[1] : section;
    const unsafeRe = new RegExp(${JSON.stringify(UNSAFE_CLICK_PATTERN)}, 'i');
    const seen = new Set();
    const tabCandidates = [];
    const btns = [...bodyEl.querySelectorAll('[role="tab"], nav button, header button, button')];
    for (const btn of btns) {
      if (btn.disabled) continue;
      const r = btn.getBoundingClientRect();
      if (r.width < 12 || r.height < 12 || r.height > 84 || r.width > 420) continue;
      const label = (btn.innerText || btn.getAttribute('aria-label') || btn.getAttribute('title') || '')
        .replace(/\\s+/g, ' ')
        .trim();
      const title = btn.getAttribute('title') || '';
      if (!label && !title) continue;
      if (label === '✕' || label === '×' || label === '?' || /^["“]/.test(label)) continue;
      if (unsafeRe.test(label) || unsafeRe.test(title)) continue;
      // Avoid cross-app launchers, modal/file-picker/print/destructive/heavy triggers in generic crawler
      if (/\\b(print|export|download|upload|import|save|publish|broadcast|send|create|new|add role|run auto-fix|run chain|triage|launch autonomous|go live|approve|chain weaver|autonomous venture|subscribe to pro|shortcuts|pop out|exit|cancel|make a song|tcg cards|greeting cards|business cards|creative studio|ai art studio|3d slab|animate holo|sell card pack|open in|not for me|add files|add folder|start live voice|test local ports|founder's executive)\\b/i.test(label) && !/\\btab\\b/i.test(btn.getAttribute('role') || '')) {
        continue;
      }
      const cls = String(btn.className || '');
      const isLikelyTabOrNav =
        btn.getAttribute('role') === 'tab' ||
        btn.hasAttribute('aria-selected') ||
        Boolean(btn.closest('nav, [role="tablist"]')) ||
        btn.dataset?.tab !== undefined ||
        String(btn.dataset?.testid || '').includes('tab') ||
        (r.top - win.getBoundingClientRect().top < 240 && label.length <= 40) ||
        (r.left - win.getBoundingClientRect().left < 280 && label.length <= 36) ||
        /rounded|border-b-2|tab/i.test(cls);
      if (!isLikelyTabOrNav) continue;
      const key = (label || title).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tabCandidates.push({ label: label || title, title, index: tabCandidates.length });
    }
    return {
      crashed,
      textLen: text.trim().length,
      anchorsCount: anchors.length,
      invalidAnchors,
      brokenImages,
      tabLabels: tabCandidates.slice(0, ${Number(maxTabs)}).map(t => t.label),
    };
  })()`);

  const clickedTabs = [];
  for (const label of initialAudit.tabLabels) {
    const coords = await b.evaluate(`(() => {
      const nodes = [...document.querySelectorAll('[data-window-id]')];
      const win = nodes[nodes.length - 1] || document.body;
      const section = win.querySelector('section') || win;
      const bodyEl = (section.children && section.children[1]) ? section.children[1] : section;
      const want = ${JSON.stringify(label.toLowerCase())};
      const btns = [...bodyEl.querySelectorAll('[role="tab"], nav button, header button, button')];
      const match = btns.find(btn => {
        if (btn.disabled) return false;
        const r = btn.getBoundingClientRect();
        if (r.width < 12 || r.height < 12) return false;
        const t = (btn.innerText || btn.getAttribute('aria-label') || btn.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        return t === want;
      });
      if (!match) return null;
      match.scrollIntoView({ block: 'center', inline: 'center' });
      const r = match.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (coords) {
      await b.click(coords.x, coords.y);
      await sleep(extraSafeClickDelayMs);
      clickedTabs.push(label);
    }
  }

  const postAudit = await b.evaluate(`(() => {
    const nodes = [...document.querySelectorAll('[data-window-id]')];
    const win = nodes[nodes.length - 1] || document.body;
    const text = win?.innerText || '';
    const crashed = /Something went wrong|Window Crashed|POP-OUT AUTO-REPAIR/i.test(text) && !${JSON.stringify(appId === 'sovereign_repair')};
    const anchors = [...win.querySelectorAll('a')].map(a => a.getAttribute('href') || '');
    const invalidAnchors = anchors.filter(h => !h || /^javascript:/i.test(String(h).trim()));
    const brokenImages = [...win.querySelectorAll('img')]
      .filter(img => img.complete && img.naturalWidth === 0 && img.getAttribute('src'))
      .map(img => String(img.getAttribute('src') || '').slice(0, 80));
    return { crashed, textLen: text.trim().length, invalidAnchors, brokenImages };
  })()`);

  const shotPath = join(outDir, 'screenshots', `${screenshotName}.png`);
  await b.screenshot(shotPath);

  const deltaErrors = b.errors.slice(errStart);
  const { fatalErrors, benignOfflineLogs } = classifyErrors(deltaErrors);
  const crashed = Boolean(initialAudit.crashed || postAudit.crashed);
  const invalidAnchors = [...new Set([...initialAudit.invalidAnchors.map(a => a.href), ...postAudit.invalidAnchors])];
  const brokenImages = [...new Set([...initialAudit.brokenImages, ...postAudit.brokenImages])];
  const ok = Boolean(mounted && !crashed && fatalErrors.length === 0 && invalidAnchors.length === 0 && brokenImages.length === 0);

  return {
    appId,
    status: ok ? 'pass' : 'fail',
    mounted,
    crashed,
    textLen: postAudit.textLen || initialAudit.textLen,
    tabsDiscovered: initialAudit.tabLabels.length,
    tabsClicked: clickedTabs.length,
    tabNames: clickedTabs,
    anchorsScanned: initialAudit.anchorsCount,
    invalidAnchors,
    brokenImages,
    fatalErrors,
    benignOfflineLogs,
    screenshot: shotPath,
  };
}

export function validateMagicBytes(buf, expectedFormat) {
  const fmt = String(expectedFormat || '').toLowerCase();
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  if (fmt === 'png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (fmt === 'psd') {
    return buf.subarray(0, 4).toString('ascii') === '8BPS';
  }
  if (fmt === 'wav') {
    return buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE';
  }
  if (fmt === 'zip' || fmt === 'docx' || fmt === 'epub') {
    return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  }
  if (fmt === 'webm') {
    return buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
  }
  if (fmt === 'html') {
    const s = buf.subarray(0, 512).toString('utf8');
    return /<!doctype html|<html/i.test(s);
  }
  if (fmt === 'json') {
    try {
      JSON.parse(buf.toString('utf8'));
      return true;
    } catch {
      return false;
    }
  }
  if (fmt === 'vcf') {
    return /BEGIN:VCARD/i.test(buf.toString('utf8'));
  }
  if (fmt === 'md' || fmt === 'txt') {
    return buf.toString('utf8').trim().length > 0;
  }
  return buf.length > 0;
}

export function verifySavedProduct(filePath, {
  name,
  appId,
  expectedFormat,
  minBytes = 32,
  dexieTable = null,
  persistedCount = null,
  source = 'browser-download',
} = {}) {
  const full = resolve(filePath);
  if (!existsSync(full)) {
    return { name, appId, filePath: full, bytes: 0, expectedFormat, magicValid: false, dexieTable, persistedCount, source, ok: false, error: 'File missing' };
  }
  const buf = readFileSync(full);
  const st = statSync(full);
  const magicValid = validateMagicBytes(buf, expectedFormat);
  const sha256 = createHash('sha256').update(buf).digest('hex').slice(0, 16);
  const ok = st.size >= minBytes && magicValid;
  return {
    name,
    appId,
    filePath: full,
    bytes: st.size,
    expectedFormat,
    magicValid,
    sha256,
    dexieTable,
    persistedCount,
    source,
    ok,
  };
}

export function savePersistedRecordToDisk(destPath, content) {
  const full = resolve(destPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, typeof content === 'string' ? content : Buffer.from(content));
  return full;
}

export function writeAgentReport(outDir, agentName, report) {
  const reportPath = join(outDir, 'reports', `${agentName}.json`);
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return reportPath;
}
