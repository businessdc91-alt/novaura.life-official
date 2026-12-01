// cdp.mjs — Drive headless Edge or Chrome over the DevTools protocol, for smoke tests.
//
//   const b = await launchBrowser({ width: 1600, height: 1000, downloadDir, debugPort, stubPrint: true });
//   await b.navigate(url); await b.evaluate('1 + 1'); await b.drag([x0, y0], [x1, y1]);
//   b.errors  // page exceptions and console errors seen so far
//   await b.close();

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean);
  const found = candidates.find(p => existsSync(p));
  if (!found) throw new Error('No Edge or Chrome found; set CHROME_PATH.');
  return found;
}

export async function launchBrowser({
  width = 1400,
  height = 900,
  downloadDir = null,
  debugPort = null,
  stubPrint = false,
} = {}) {
  const port = Number.isInteger(debugPort) ? debugPort : (9400 + Math.floor(Math.random() * 500));
  const resolvedDownloadDir = downloadDir ? resolve(downloadDir) : null;
  if (resolvedDownloadDir) mkdirSync(resolvedDownloadDir, { recursive: true });
  const profile = mkdtempSync(join(tmpdir(), 'novaura-smoke-'));
  const proc = spawn(findBrowser(), [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank',
  ], { stdio: 'ignore' });

  let ws = null;
  for (let i = 0; i < 100 && !ws; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page');
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolveOpen, rejectOpen) => { ws.onopen = resolveOpen; ws.onerror = rejectOpen; });
      }
    } catch { ws = null; await sleep(150); }
  }
  if (!ws) {
    try { proc.kill(); } catch { /* ignore */ }
    throw new Error(`Could not connect to the browser on port ${port}.`);
  }

  let nextId = 0;
  let dialogAccept = false;
  const pending = new Map();
  const errors = [];
  const exceptions = [];
  const consoleErrors = [];
  const failedLocalRequests = [];
  const dialogs = [];
  const downloads = new Map();

  const send = (method, params = {}) => new Promise((resolveSend) => {
    const id = ++nextId;
    pending.set(id, resolveSend);
    ws.send(JSON.stringify({ id, method, params }));
  });

  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      const text = `exception: ${(d.exception?.description || d.text || '').split('\n')[0]}`;
      exceptions.push(text);
      errors.push(text);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      const text = `console.error: ${msg.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 300)}`;
      consoleErrors.push(text);
      errors.push(text);
    }
    if (msg.method === 'Network.responseReceived') {
      const resp = msg.params.response || {};
      if (resp.status >= 400 && /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(resp.url || '') && !/favicon/i.test(resp.url || '')) {
        failedLocalRequests.push({ status: resp.status, url: resp.url });
      }
    }
    if (msg.method === 'Page.javascriptDialogOpening') {
      dialogs.push({ type: msg.params.type, message: msg.params.message });
      send('Page.handleJavaScriptDialog', { accept: Boolean(dialogAccept) }).catch(() => {});
    }
    if (msg.method === 'Browser.downloadWillBegin') {
      const { guid, suggestedFilename, url } = msg.params || {};
      if (guid) {
        downloads.set(guid, {
          guid,
          suggestedFilename: suggestedFilename || 'download.bin',
          url: url || '',
          state: 'inProgress',
          receivedBytes: 0,
          filePath: resolvedDownloadDir && suggestedFilename ? join(resolvedDownloadDir, suggestedFilename) : null,
        });
      }
    }
    if (msg.method === 'Browser.downloadProgress') {
      const { guid, state, receivedBytes, filePath } = msg.params || {};
      if (guid) {
        const prev = downloads.get(guid) || { guid };
        downloads.set(guid, {
          ...prev,
          state: state || prev.state,
          receivedBytes: receivedBytes ?? prev.receivedBytes,
          filePath: filePath || prev.filePath,
        });
      }
    }
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Network.enable');
  if (resolvedDownloadDir) {
    await send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: resolvedDownloadDir,
      eventsEnabled: true,
    });
  }
  if (stubPrint) {
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        try {
          window.__qaPrintCalls = 0;
          window.__qaOpenCalls = [];
          window.print = function () { window.__qaPrintCalls = (window.__qaPrintCalls || 0) + 1; };
          window.open = function (u) {
            window.__qaOpenCalls = window.__qaOpenCalls || [];
            window.__qaOpenCalls.push(String(u || ''));
            return { document: { write: function(){}, close: function(){} }, focus: function(){}, print: function(){}, close: function(){} };
          };
        } catch {}
      })();`,
    });
  }

  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(`evaluate failed: ${r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text}`);
    return r.result?.result?.value;
  };
  const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });

  const click = async (x, y) => {
    await mouse('mousePressed', x, y);
    await mouse('mouseReleased', x, y);
  };

  const clickSelector = async (sel, scopeSel = null) => {
    const at = await evaluate(`(() => {
      const root = ${scopeSel ? `document.querySelector(${JSON.stringify(scopeSel)})` : 'document'} || document;
      const el = root.querySelector(${JSON.stringify(sel)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!at) throw new Error(`Element not found for selector: ${sel}`);
    await click(at.x, at.y);
    await sleep(200);
  };

  const clickButton = async (textMatch, { scopeSel = null, exact = false } = {}) => {
    const at = await evaluate(`(() => {
      const root = ${scopeSel ? `document.querySelector(${JSON.stringify(scopeSel)})` : 'document'} || document;
      const want = ${JSON.stringify(String(textMatch).toLowerCase())};
      const btns = [...root.querySelectorAll('button, [role="button"]')];
      const el = btns.find(btn => {
        if (btn.disabled) return false;
        const r = btn.getBoundingClientRect();
        if (!r.width || !r.height) return false;
        const t = (btn.innerText || btn.getAttribute('aria-label') || btn.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        return ${exact} ? t === want : t.includes(want);
      });
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!at) throw new Error(`Button not found matching "${textMatch}"${scopeSel ? ` in ${scopeSel}` : ''}`);
    await click(at.x, at.y);
    await sleep(220);
  };

  const setInput = async (sel, value, scopeSel = null) => {
    await evaluate(`(() => {
      const root = ${scopeSel ? `document.querySelector(${JSON.stringify(scopeSel)})` : 'document'} || document;
      const el = root.querySelector(${JSON.stringify(sel)});
      if (!el) throw new Error('Input not found: ' + ${JSON.stringify(sel)});
      el.scrollIntoView({ block: 'center' });
      el.focus();
      const proto = el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : el.tagName === 'SELECT'
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ${JSON.stringify(String(value))});
      else el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(160);
  };

  const snapshotDownloadNames = () => {
    const names = (!resolvedDownloadDir || !existsSync(resolvedDownloadDir))
      ? new Set()
      : new Set(readdirSync(resolvedDownloadDir));
    Object.defineProperty(names, '__guids', {
      value: new Set(downloads.keys()),
      enumerable: false,
    });
    return names;
  };

  const waitForNewDownload = async (beforeSet = new Set(), timeoutMs = 20000) => {
    if (!resolvedDownloadDir) throw new Error('waitForNewDownload requires launchBrowser({ downloadDir })');
    const beforeGuids = beforeSet?.__guids instanceof Set ? beforeSet.__guids : new Set();
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      for (const [guid, info] of downloads.entries()) {
        if (!beforeGuids.has(guid) && info.state === 'completed') {
          const candidate = info.filePath || join(resolvedDownloadDir, info.suggestedFilename || '');
          if (candidate && existsSync(candidate) && statSync(candidate).size > 0) return candidate;
        }
      }
      if (existsSync(resolvedDownloadDir)) {
        const files = readdirSync(resolvedDownloadDir);
        const fresh = files.filter(f => !beforeSet.has(f) && !f.endsWith('.crdownload') && !f.endsWith('.tmp'));
        for (const f of fresh) {
          const full = join(resolvedDownloadDir, f);
          try {
            const st = statSync(full);
            if (st.isFile() && st.size > 0) {
              await sleep(150);
              return full;
            }
          } catch { /* retry */ }
        }
      }
      await sleep(180);
    }
    throw new Error(`Timed out waiting for browser download in ${resolvedDownloadDir}`);
  };

  return {
    send,
    evaluate,
    errors,
    exceptions,
    consoleErrors,
    failedLocalRequests,
    dialogs,
    downloads,
    downloadDir: resolvedDownloadDir,
    setDialogAccept(v) { dialogAccept = Boolean(v); },
    snapshotDownloadNames,
    waitForNewDownload,
    clickSelector,
    clickButton,
    setInput,
    async navigate(url) { await send('Page.navigate', { url }); },
    async waitFor(expression, timeoutMs = 20000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (await evaluate(expression).catch(() => false)) return true;
        await sleep(200);
      }
      return false;
    },
    async screenshot(path) {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path, Buffer.from(r.result.data, 'base64'));
    },
    async drag([x0, y0], [x1, y1], steps = 20) {
      await mouse('mouseMoved', x0, y0, { buttons: 0 });
      await mouse('mousePressed', x0, y0);
      for (let i = 1; i <= steps; i++) await mouse('mouseMoved', x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps);
      await mouse('mouseReleased', x1, y1);
    },
    click,
    /** A key with optional modifiers: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift. */
    async key(key, code, keyCode, modifiers = 0) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers });
    },
    async close() {
      try { ws.close(); } catch { /* closing */ }
      try { proc.kill(); } catch { /* closing */ }
      await sleep(300);
      try { rmSync(profile, { recursive: true, force: true }); } catch { /* still held */ }
    },
  };
}

