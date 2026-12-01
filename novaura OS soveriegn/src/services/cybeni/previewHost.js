// previewHost.js — Runs Cybeni builds in the browser, safely.
//
// In the desktop app, builds are published to the native `cyprev` protocol: a
// separate origin from the OS, so generated code cannot touch the OS's data or
// commands (see src-tauri/src/preview.rs). In a plain browser (dev only) the
// build is inlined into a sandboxed srcdoc frame with an opaque origin.

import { buildPreview } from './previewBuilder.js';

const isTauri = () => typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);

// Known console noise that is not an app error.
const NOISE = [/cdn\.tailwindcss\.com should not be used in production/i, /Download the React DevTools/i];

export function newSessionId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(10)), b => b.toString(16).padStart(2, '0')).join('');
}

export function protocolBase(session) {
  // Tauri serves custom protocols as http://<scheme>.localhost on Windows.
  const windows = /Windows/i.test(navigator.userAgent);
  return windows ? `http://cyprev.localhost/${session}/` : `cyprev://localhost/${session}/`;
}

/**
 * Publish files for a preview session.
 * Returns { src } (load in an iframe) or { srcdoc }, plus the frame sandbox to use
 * and any static issues found while building. `appId` (the project slug) keeps the app's
 * @cybeni/backend data apart from other apps on the shared preview origin.
 */
export async function publishPreview(session, files, { appId = '' } = {}) {
  if (isTauri()) {
    const base = protocolBase(session);
    const out = buildPreview(files, { mode: 'server', baseUrl: base, appId });
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('cybeni_preview_publish', { session, files: out.serverFiles });
    // allow-same-origin here means the preview's own origin (cyprev), never the OS's.
    return { src: `${base}index.html?v=${Date.now()}`, sandbox: 'allow-scripts allow-same-origin allow-forms allow-modals', issues: out.issues, origin: new URL(base).origin };
  }
  const out = buildPreview(files, { mode: 'inline', appId });
  // No allow-same-origin: a srcdoc frame would otherwise share the OS's origin.
  return { srcdoc: out.html, sandbox: 'allow-scripts allow-forms allow-modals', issues: out.issues, origin: 'null' };
}

export async function clearPreview(session) {
  if (!isTauri()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('cybeni_preview_clear', { session });
  } catch { /* best effort */ }
}

export function isNoise(text) {
  return NOISE.some(re => re.test(String(text || '')));
}

// Load the published build once in a hidden frame, optionally run tests in it,
// and collect what it reported.
function runFrame(published, tests, { timeoutMs, settleMs }) {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', published.sandbox);
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;left:-12000px;top:0;width:1024px;height:768px;border:0;opacity:0;pointer-events:none;';
  const errors = [];
  const errorDetails = [];
  const logs = [];
  let ready = null;
  let results = [];
  let visualIssues = [];
  return new Promise((resolve) => {
    let settleTimer = null;
    let testTimer = null;
    const finish = (timedOut) => {
      window.removeEventListener('message', onMessage);
      clearTimeout(hardTimer);
      clearTimeout(settleTimer);
      clearTimeout(testTimer);
      frame.remove();
      resolve({ errors, errorDetails, logs, ready, timedOut, results, visualIssues });
    };
    const startTests = () => {
      // Always sent, even with no tests: the agent then restores the person's storage.
      frame.contentWindow?.postMessage({ __cybeniTests: true, tests }, published.origin === 'null' ? '*' : published.origin);
      const budget = Math.min(120000, 4000 + tests.reduce((n, t) => n + 1500 + t.steps.length * 2800, 0));
      testTimer = setTimeout(() => {
        results = tests.map(t => ({ id: t.id, requirement: t.requirement || '', name: t.name, passed: false, failedStep: -1, message: 'The test did not finish in time; the page may be stuck in a loop.' }));
        finish(false);
      }, budget);
    };
    const onMessage = (e) => {
      if (e.source !== frame.contentWindow || !e.data?.__cybeni) return;
      const d = e.data;
      if (d.type === 'error') {
        errors.push(d.message + (d.line ? ` (line ${d.line})` : ''));
        errorDetails.push({
          message: String(d.message || ''),
          source: String(d.source || ''),
          line: Number(d.line) || 0,
          column: Number(d.column) || 0,
          stack: String(d.stack || ''),
        });
      } else if (d.type === 'console') {
        logs.push({ level: d.level, text: d.text });
        if (d.level === 'error' && !isNoise(d.text)) errors.push(d.text);
      } else if (d.type === 'ready' && !ready) {
        ready = d;
        if (Array.isArray(d.visualIssues)) visualIssues = d.visualIssues;
        clearTimeout(hardTimer);
        settleTimer = setTimeout(startTests, settleMs);
      } else if (d.type === 'test-results') {
        results = Array.isArray(d.results) ? d.results : [];
        if (Array.isArray(d.visualIssues) && d.visualIssues.length) visualIssues = d.visualIssues;
        finish(false);
      }
    };
    const hardTimer = setTimeout(() => finish(true), timeoutMs);
    window.addEventListener('message', onMessage);
    if (published.src) frame.src = `${published.src}&cybeni-isolate=1&t=${Math.random().toString(36).slice(2)}`;
    else {
      frame.name = '__cybeni_isolate__';
      frame.srcdoc = published.srcdoc;
    }
    document.body.appendChild(frame);
  });
}

/**
 * Run a build in a hidden frame and report what happened.
 * Every load starts from empty storage (a first-time user's view) and the
 * person's own preview data is restored afterwards. Each acceptance test gets a
 * freshly loaded app of its own, so tests never depend on one another.
 * Resolves { errors: [string], blank, timedOut, logs, staticIssues, tests: [result] }.
 */
export async function verifyInHiddenFrame(files, { session = newSessionId(), timeoutMs = 15000, settleMs = 900, tests = [] } = {}) {
  const published = await publishPreview(session, files);
  const first = await runFrame(published, [], { timeoutMs, settleMs });
  const errors = [...first.errors];
  const testResults = [];
  if (first.ready) {
    for (const test of tests) {
      const run = await runFrame(published, [test], { timeoutMs, settleMs: Math.min(settleMs, 600) });
      testResults.push(run.results[0] || {
        id: test.id, requirement: test.requirement || '', name: test.name, passed: false, failedStep: -1,
        message: run.ready ? 'The test did not report a result.' : 'The app did not load for this test.',
      });
    }
  } else {
    for (const test of tests) testResults.push({ id: test.id, requirement: test.requirement || '', name: test.name, passed: false, failedStep: -1, message: 'The app never finished loading, so the test could not run.' });
  }
  clearPreview(session);
  const unique = [...new Set(errors)].slice(0, 10);
  if (first.timedOut && !first.ready) {
    unique.push(`The app did not finish loading within ${Math.round(timeoutMs / 1000)} seconds. An import may be failing, or the page may be stuck in a loop.`);
  }
  return {
    errors: unique,
    errorDetails: first.errorDetails || [],
    blank: first.ready ? Boolean(first.ready.empty) : true,
    timedOut: first.timedOut,
    logs: first.logs,
    staticIssues: published.issues,
    tests: testResults,
    visualIssues: first.visualIssues || [],
  };
}

function runAuditCrawlFrame(published, viewport, { timeoutMs, settleMs }) {
  const width = Math.max(240, Number(viewport?.width) || 1280);
  const height = Math.max(320, Number(viewport?.height) || 800);
  const vpName = String(viewport?.name || `${width}x${height}`);

  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', published.sandbox);
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = `position:fixed;left:-12000px;top:0;width:${width}px;height:${height}px;border:0;opacity:0;pointer-events:none;`;

  const errors = [];
  const errorDetails = [];
  const logs = [];
  let ready = null;
  let report = null;

  return new Promise((resolve) => {
    let settleTimer = null;
    let crawlTimer = null;
    let hardTimer = null;
    let finished = false;

    const finish = (timedOut) => {
      if (finished) return;
      finished = true;
      window.removeEventListener('message', onMessage);
      clearTimeout(hardTimer);
      clearTimeout(settleTimer);
      clearTimeout(crawlTimer);
      try {
        frame.remove();
      } catch {
        /* already removed */
      }
      const crawlErrors = Array.isArray(report?.runtimeErrors) ? report.runtimeErrors : [];
      const mergedErrors = [...new Set([...errors, ...crawlErrors])];
      const frameConsoleErrors = logs
        .filter(l => l?.level === 'error' && !isNoise(l.text))
        .map(l => String(l.text));
      const crawlConsoleErrors = Array.isArray(report?.consoleErrors) ? report.consoleErrors : [];
      const consoleErrors = [...new Set([...frameConsoleErrors, ...crawlConsoleErrors])];

      const overflow = Boolean(report?.overflow);
      const brokenImages = Array.isArray(report?.brokenImages) ? report.brokenImages : [];
      const deadLinks = Array.isArray(report?.deadLinks) ? report.deadLinks : [];
      const unlabeledButtons = Array.isArray(report?.unlabeledButtons) ? report.unlabeledButtons : [];
      const vIssues = Array.isArray(report?.visualIssues)
        ? report.visualIssues
        : (Array.isArray(ready?.visualIssues) ? ready.visualIssues : []);
      const reportIssues = Array.isArray(report?.issues) ? report.issues : [];
      const blank = ready
        ? (report ? Boolean(report.rootEmpty) : Boolean(ready.empty))
        : true;

      const issues = reportIssues.length > 0
        ? reportIssues.map(it => ({ ...it, viewport: vpName }))
        : [
            ...(blank ? [{ kind: 'root-empty', message: 'Root container rendered empty.', selector: '#root', viewport: vpName }] : []),
            ...(overflow ? [{ kind: 'horizontal-overflow', message: `Horizontal overflow on ${vpName}.`, selector: 'html', viewport: vpName }] : []),
            ...brokenImages.map(bi => ({ kind: 'broken-image', message: `Broken image: ${bi.src || ''}`, selector: bi.selector || 'img', viewport: vpName })),
            ...deadLinks.map(dl => ({ kind: 'dead-link', message: `Dead link href="${dl.href || ''}"`, selector: dl.selector || 'a', viewport: vpName })),
            ...unlabeledButtons.map(ub => ({ kind: 'unlabeled-button', message: 'Unlabeled interactive button', selector: ub.selector || 'button', viewport: vpName })),
            ...vIssues.map(vi => ({ ...vi, viewport: vpName })),
          ];

      const testedControlsCount = Number.isFinite(Number(report?.testedControlsCount))
        ? Number(report.testedControlsCount)
        : ((Number(report?.inputsFilled) || 0) + (Number(report?.buttonsClicked) || 0));

      resolve({
        viewport: vpName,
        width,
        height,
        ready: Boolean(ready),
        blank,
        timedOut,
        errors: mergedErrors,
        runtimeErrors: mergedErrors,
        consoleErrors,
        errorDetails,
        logs,
        testedControlsCount,
        overflow,
        brokenImages,
        deadLinks,
        unlabeledButtons,
        issues,
        report: report || null,
        visualIssues: vIssues,
      });
    };

    const startCrawl = () => {
      try {
        frame.contentWindow?.postMessage(
          { __cybeniAuditCrawl: { maxInputs: 8, maxClicks: 12, settleMs: 80 } },
          published.origin === 'null' ? '*' : published.origin
        );
      } catch (err) {
        errors.push(`Failed to trigger audit crawl: ${err?.message || err}`);
        finish(false);
        return;
      }
      crawlTimer = setTimeout(() => {
        errors.push(`Corner audit crawl timed out on viewport "${vpName}".`);
        finish(true);
      }, Math.max(4000, timeoutMs));
    };

    const onMessage = (e) => {
      if (e.source !== frame.contentWindow || !e.data?.__cybeni) return;
      const d = e.data;
      if (d.type === 'error') {
        errors.push(d.message + (d.line ? ` (line ${d.line})` : ''));
        errorDetails.push({
          message: String(d.message || ''),
          source: String(d.source || ''),
          line: Number(d.line) || 0,
          column: Number(d.column) || 0,
          stack: String(d.stack || ''),
        });
      } else if (d.type === 'console') {
        logs.push({ level: d.level, text: d.text });
        if (d.level === 'error' && !isNoise(d.text)) errors.push(d.text);
      } else if (d.type === 'ready' && !ready) {
        ready = d;
        clearTimeout(hardTimer);
        settleTimer = setTimeout(startCrawl, settleMs);
      } else if (d.type === 'audit-results') {
        report = d.report || null;
        finish(false);
      }
    };

    hardTimer = setTimeout(() => finish(true), timeoutMs);
    window.addEventListener('message', onMessage);
    if (published.src) frame.src = `${published.src}&cybeni-isolate=1&t=${Math.random().toString(36).slice(2)}`;
    else {
      frame.name = '__cybeni_isolate__';
      frame.srcdoc = published.srcdoc;
    }
    document.body.appendChild(frame);
  });
}

/**
 * Run a corner-by-corner DOM & interaction audit in hidden frame(s) across desktop & mobile
 * viewports, plus optional acceptance tests, always removing frames and clearing preview state.
 */
export async function auditProjectInHiddenFrame(
  files,
  {
    session = newSessionId(),
    timeoutMs = 15000,
    settleMs = 700,
    viewports = [
      { name: 'desktop', width: 1280, height: 800 },
      { name: 'mobile', width: 390, height: 844 },
    ],
    tests = [],
  } = {}
) {
  const safeViewports = Array.isArray(viewports) && viewports.length
    ? viewports
    : [{ name: 'desktop', width: 1280, height: 800 }];

  const published = await publishPreview(session, files);
  try {
    const viewportReports = [];
    const errors = [];
    const errorDetails = [];
    const visualIssues = [];

    for (const vp of safeViewports) {
      const vpRes = await runAuditCrawlFrame(published, vp, { timeoutMs, settleMs });
      viewportReports.push(vpRes);
      for (const e of vpRes.errors) errors.push(e);
      for (const ed of vpRes.errorDetails) errorDetails.push(ed);
      for (const vi of vpRes.visualIssues) visualIssues.push({ ...vi, viewport: vpRes.viewport });
      if (vpRes.timedOut && !vpRes.ready) {
        errors.push(`The app did not finish loading within ${Math.round(timeoutMs / 1000)} seconds on ${vpRes.viewport}.`);
      }
    }

    const testResults = [];
    const anyReady = viewportReports.some(v => v.ready);
    if (Array.isArray(tests) && tests.length > 0) {
      if (anyReady) {
        for (const test of tests) {
          const run = await runFrame(published, [test], { timeoutMs, settleMs: Math.min(settleMs, 600) });
          testResults.push(run.results[0] || {
            id: test.id,
            requirement: test.requirement || '',
            name: test.name,
            passed: false,
            failedStep: -1,
            message: run.ready ? 'The test did not report a result.' : 'The app did not load for this test.',
          });
        }
      } else {
        for (const test of tests) {
          testResults.push({
            id: test.id,
            requirement: test.requirement || '',
            name: test.name,
            passed: false,
            failedStep: -1,
            message: 'The app never finished loading, so the test could not run.',
          });
        }
      }
    }

    const uniqueErrors = [...new Set(errors)].slice(0, 20);
    const blank = viewportReports.some(v => v.blank);
    const timedOut = viewportReports.some(v => v.timedOut);
    const testsPassed = testResults.every(t => t.passed);
    const totalIssues = viewportReports.reduce((sum, v) => sum + (v.issues?.length || 0), 0);

    return {
      ok: uniqueErrors.length === 0 && !blank && !timedOut && testsPassed && (published.issues?.length || 0) === 0 && visualIssues.length === 0 && totalIssues === 0,
      blank,
      timedOut,
      errors: uniqueErrors,
      errorDetails,
      staticIssues: published.issues || [],
      viewports: viewportReports,
      tests: testResults,
      visualIssues,
    };
  } finally {
    await clearPreview(session);
  }
}
