// tor-live.mjs — live checks of built-in Tor in a real Sovereign build.
//
//   node scripts/live/tor-live.mjs bootstrap [more checks...] [--exe <app.exe>] [--port 9333]
//
// Launches app.exe with WebView2's DevTools port open, attaches over CDP, runs the named
// checks in order (each prints `ok <name>: <evidence>` or `FAIL <name>: <why>`), then
// closes the app with a normal `taskkill /PID` (never /F, so it shuts down cleanly).
//
// The build opens the owner's real Main profile, so a check only calls Tor commands; none
// changes saved data. Sovereign must be closed first: a second copy only shows
// "already open". Needs the network.
//
// The exe: --exe, else TOR_LIVE_EXE, else the copy the Tor plan keeps beside its ledger
// (so another build can't swap the binary mid-check), else the debug build in the cargo
// target dir.

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from '../lib/cdp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const EXE_CANDIDATES = [
  process.env.TOR_LIVE_EXE,
  resolve(here, '../../../.superpowers/sdd/2026-11-24-sovereign-tor-plan-a/bin/app.exe'),
  join(process.env.USERPROFILE || '', '.cargo/targets/novaura-sovereign/debug/app.exe'),
].filter(Boolean);

const BOOTSTRAP_WAIT_MS = 180_000;
const POLL_MS = 2_000;

// ── Checks ─────────────────────────────────────────────────────────────────────
// Each takes the attached app and returns its evidence, or throws why it failed.

const CHECKS = {
  /**
   * Tor connects: `tor_status` reaches `ready`, and the UI's status events arrive. The time is
   * from `tor_connect` to the `ready` event, both on the page's clock (the 2 s polling only
   * shows progress).
   */
  async bootstrap(app) {
    await app.collectEvents('novaura://tor-status');
    const started = Date.now();
    const connect = await app.evaluate(`(async () => {
      const at = Date.now();
      return { at, status: await window.__TAURI_INTERNALS__.invoke('tor_connect') };
    })()`);
    let status = connect.status;
    let shown = '';
    while (Date.now() - started < BOOTSTRAP_WAIT_MS) {
      const line = status.state === 'connecting' ? `${status.percent}% ${status.message}` : status.state;
      if (line !== shown) {
        console.log(`  ${Math.round((Date.now() - started) / 1000)} s  ${line}`);
        shown = line;
      }
      if (status.state === 'ready') break;
      if (status.state === 'failed') throw new Error(`failed: ${status.reason}`);
      await sleep(POLL_MS);
      status = await app.invoke('tor_status');
    }
    if (status.state !== 'ready') throw new Error(`not ready after 180 s (last: ${JSON.stringify(status)})`);
    // The ready event is sent just before tor_status can report it; allow it a moment.
    let events = [];
    let ready;
    for (let i = 0; i < 10 && !ready; i++) {
      events = await app.events('novaura://tor-status');
      ready = events.find(e => e.payload.state === 'ready');
      if (!ready) await sleep(200);
    }
    if (!ready) {
      throw new Error(`tor_status is ready, but no "ready" novaura://tor-status event arrived (${events.length} events)`);
    }
    const seconds = ((ready.at - connect.at) / 1000).toFixed(1);
    return `ready in ${seconds} s (${events.length} novaura://tor-status events)`;
  },
};

// ── App process ────────────────────────────────────────────────────────────────

function runningAppPids() {
  const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq app.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
  return out.split(/\r?\n/).filter(l => l.startsWith('"app.exe"')).map(l => Number(l.split('","')[1]));
}

function isRunning(pid) {
  return runningAppPids().includes(pid);
}

/** A normal close (WM_CLOSE), as if the user closed the window. */
async function closeApp(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid)], { stdio: 'ignore' });
  } catch { /* already gone */ }
  for (let i = 0; i < 60 && isRunning(pid); i++) await sleep(500);
  if (isRunning(pid)) console.log(`warning: app.exe (PID ${pid}) is still running; close it by hand.`);
}

// ── CDP ────────────────────────────────────────────────────────────────────────

async function devtoolsTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  return res.json();
}

async function attach(port, timeoutMs = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const pages = (await devtoolsTargets(port)).filter(t => t.type === 'page');
      const page = pages.find(t => t.url.includes('tauri.localhost')) || pages[0];
      if (page) return await connect(page.webSocketDebuggerUrl);
    } catch { /* DevTools not up yet */ }
    await sleep(500);
  }
  throw new Error(`no app page on DevTools port ${port} after ${timeoutMs / 1000} s`);
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error('DevTools websocket failed')); });
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params = {}) => new Promise((ok, fail) => {
    const id = ++nextId;
    pending.set(id, (msg) => (msg.error ? fail(new Error(`${method}: ${msg.error.message}`)) : ok(msg.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.exception?.value || r.exceptionDetails.text);
    }
    return r.result.value;
  };
  return {
    evaluate,
    /** A native command, called the way the app's own UI calls it. */
    invoke: (cmd, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`),
    /** Starts keeping every `{ at, payload }` of `event` in the page (`at` is the page's clock), for `events` to read. */
    collectEvents: (event) => evaluate(`(async () => {
      const seen = (window.__torLiveEvents ||= {});
      if (seen[${JSON.stringify(event)}]) return true;
      seen[${JSON.stringify(event)}] = [];
      const handler = window.__TAURI_INTERNALS__.transformCallback(e => seen[${JSON.stringify(event)}].push({ at: Date.now(), payload: e.payload }));
      await window.__TAURI_INTERNALS__.invoke('plugin:event|listen', { event: ${JSON.stringify(event)}, target: { kind: 'Any' }, handler });
      return true;
    })()`),
    events: (event) => evaluate(`(window.__torLiveEvents || {})[${JSON.stringify(event)}] || []`),
    close: () => { try { ws.close(); } catch { /* closing */ } },
  };
}

// ── Main ───────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = { checks: [], exe: null, port: 9333 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--exe') opts.exe = argv[++i];
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
    else opts.checks.push(a);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const known = Object.keys(CHECKS);
  if (opts.help || opts.checks.length === 0) {
    console.log(`usage: node scripts/live/tor-live.mjs <check...> [--exe <app.exe>] [--port 9333]\nchecks: ${known.join(', ')}`);
    return opts.help ? 0 : 2;
  }
  const unknown = opts.checks.filter(c => !known.includes(c));
  if (unknown.length) {
    console.log(`unknown check(s): ${unknown.join(', ')}. Known: ${known.join(', ')}`);
    return 2;
  }
  const tried = opts.exe ? [opts.exe] : EXE_CANDIDATES;
  const found = tried.find(p => existsSync(p));
  if (!found) {
    console.log(`app.exe not found. Tried: ${tried.join(', ')}`);
    return 2;
  }
  const exe = resolve(found);
  const others = runningAppPids();
  if (others.length) {
    console.log(`Sovereign is open (app.exe PID ${others.join(', ')}). Close it first; this script never closes a copy it didn't start.`);
    return 2;
  }
  if (await devtoolsTargets(opts.port).then(() => true, () => false)) {
    console.log(`Something already answers on DevTools port ${opts.port}. Close it or pass --port.`);
    return 2;
  }

  console.log(`launching ${exe} (${statSync(exe).size} bytes), DevTools port ${opts.port}`);
  const child = spawn(exe, [], {
    cwd: dirname(exe),
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${opts.port}` },
    stdio: 'ignore',
  });
  const pid = child.pid;
  let failures = 0;
  let app = null;
  try {
    app = await attach(opts.port);
    const start = Date.now();
    while (!(await app.evaluate(`typeof window.__TAURI_INTERNALS__?.invoke === 'function'`).catch(() => false))) {
      if (Date.now() - start > 60_000) throw new Error('the app page never got its Tauri bridge');
      await sleep(250);
    }
    for (const name of opts.checks) {
      try {
        console.log(`ok ${name}: ${await CHECKS[name](app)}`);
      } catch (e) {
        failures++;
        console.log(`FAIL ${name}: ${e.message}`);
      }
    }
  } catch (e) {
    failures++;
    console.log(`FAIL setup: ${e.message}`);
  } finally {
    app?.close();
    await closeApp(pid);
  }
  return failures ? 1 : 0;
}

process.exitCode = await main();
