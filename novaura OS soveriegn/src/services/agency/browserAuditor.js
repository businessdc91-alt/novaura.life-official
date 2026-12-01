// browserAuditor.js — Corner-by-Corner Browser QA Auditor & Auto-Fix Integrator.
// Combines static preview checks, semantic symbol graph auditing, multi-viewport
// hidden-iframe interaction crawling (desktop + mobile), and optional runAutoFixLoop.

import { normalizePath, staticCheck } from '../cybeni/previewBuilder.js';
import { auditSymbolGraph, buildWorkspaceIndex } from '../cybeni/symbolIndex.js';
import { auditProjectInHiddenFrame, verifyInHiddenFrame } from '../cybeni/previewHost.js';
import { runAutoFixLoop } from '../cybeni/autoFixLoop.js';
import { loadProjectFiles } from '../cybeni/projectStore.js';
import { listCybeniModels, runModel, suggestRoles } from '../cybeni/models.js';
import { normalizeTests } from '../cybeni/testAgent.js';
import { TESTS_PATH } from '../cybeni/pipeline.js';

function normalizeFilesList(files) {
  if (files instanceof Map) {
    return [...files.entries()]
      .map(([path, content]) => ({ path: normalizePath(path), content: String(content ?? '') }))
      .filter(f => f.path);
  }
  return (Array.isArray(files) ? files : [])
    .map(f => ({ path: normalizePath(f?.path), content: String(f?.content ?? '') }))
    .filter(f => f.path);
}

function checkCancelled(signal) {
  if (signal?.aborted) {
    throw new Error('CANCELLED');
  }
}

function raceWithTimeout(promise, ms, label = 'operation') {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function extractSavedTests(files) {
  const rec = files.find(f => f.path === TESTS_PATH);
  if (!rec) return [];
  try {
    return normalizeTests(JSON.parse(rec.content));
  } catch {
    return [];
  }
}

async function runSingleAuditPass(files, { tests = [], signal, skipDomIfStaticFailed = false } = {}) {
  checkCancelled(signal);
  const staticErrors = staticCheck(files);
  const index = buildWorkspaceIndex(files);
  const graphDiagnostics = auditSymbolGraph(index);
  const fatalGraphErrors = graphDiagnostics.filter(d => (d?.severity || 'error') === 'error');

  const hasDom = typeof document !== 'undefined' && typeof window !== 'undefined';
  if (!hasDom || (skipDomIfStaticFailed && (staticErrors.length > 0 || fatalGraphErrors.length > 0))) {
    return {
      mode: !hasDom ? 'static-node-fallback' : 'live-browser-audit',
      domAvailable: hasDom,
      staticErrors,
      staticIssues: [],
      graphDiagnostics,
      fatalGraphErrors,
      runtimeErrors: [],
      visualIssues: [],
      viewportIssues: [],
      viewportIssuesCount: 0,
      viewports: [],
      testResults: [],
      desktopBlank: null,
      mobileBlank: null,
      timedOut: false,
      passed: false,
    };
  }

  checkCancelled(signal);
  const frameResult = await auditProjectInHiddenFrame(files, {
    tests,
    viewports: [
      { name: 'desktop', width: 1280, height: 800 },
      { name: 'mobile', width: 390, height: 844 },
    ],
  });
  checkCancelled(signal);

  const viewports = Array.isArray(frameResult.viewports) ? frameResult.viewports : [];
  const desktop = viewports.find(v => v.viewport === 'desktop') || viewports[0] || null;
  const mobile = viewports.find(v => v.viewport === 'mobile') || null;
  const desktopBlank = desktop ? Boolean(desktop.blank) : true;
  const mobileBlank = mobile ? Boolean(mobile.blank) : true;

  const staticIssues = Array.isArray(frameResult.staticIssues) ? frameResult.staticIssues : [];
  const runtimeErrors = Array.isArray(frameResult.errors) ? frameResult.errors : [];
  const visualIssues = Array.isArray(frameResult.visualIssues) ? frameResult.visualIssues : [];
  const testResults = Array.isArray(frameResult.tests) ? frameResult.tests : [];
  const failedTests = testResults.filter(t => !t.passed);

  const viewportIssues = [];
  for (const vp of viewports) {
    if (Array.isArray(vp.issues)) {
      for (const issue of vp.issues) viewportIssues.push({ ...issue, viewport: vp.viewport });
    }
    if (vp.overflow && !vp.issues?.some(i => i.kind === 'horizontal-overflow')) {
      viewportIssues.push({ kind: 'horizontal-overflow', message: `Horizontal overflow on ${vp.viewport}`, viewport: vp.viewport });
    }
    if (Array.isArray(vp.brokenImages) && vp.brokenImages.length > 0 && !vp.issues?.some(i => i.kind === 'broken-image')) {
      for (const bi of vp.brokenImages) {
        viewportIssues.push({ kind: 'broken-image', message: `Broken image: ${bi.src || ''}`, selector: bi.selector, viewport: vp.viewport });
      }
    }
    if (Array.isArray(vp.deadLinks) && vp.deadLinks.length > 0 && !vp.issues?.some(i => i.kind === 'dead-link')) {
      for (const dl of vp.deadLinks) {
        viewportIssues.push({ kind: 'dead-link', message: `Dead link: ${dl.href || ''}`, selector: dl.selector, viewport: vp.viewport });
      }
    }
    if (Array.isArray(vp.unlabeledButtons) && vp.unlabeledButtons.length > 0 && !vp.issues?.some(i => i.kind === 'unlabeled-button')) {
      for (const ub of vp.unlabeledButtons) {
        viewportIssues.push({ kind: 'unlabeled-button', message: 'Unlabeled interactive button', selector: ub.selector, viewport: vp.viewport });
      }
    }
  }
  const viewportIssuesCount = viewportIssues.length;

  const passed = (
    staticErrors.length === 0
    && staticIssues.length === 0
    && fatalGraphErrors.length === 0
    && runtimeErrors.length === 0
    && visualIssues.length === 0
    && viewportIssuesCount === 0
    && !frameResult.timedOut
    && !desktopBlank
    && !mobileBlank
    && failedTests.length === 0
  );

  return {
    mode: 'live-browser-audit',
    domAvailable: true,
    staticErrors,
    staticIssues,
    graphDiagnostics,
    fatalGraphErrors,
    runtimeErrors,
    visualIssues,
    viewportIssues,
    viewportIssuesCount,
    viewports,
    testResults,
    desktopBlank,
    mobileBlank,
    timedOut: Boolean(frameResult.timedOut),
    passed,
  };
}

/**
 * Audit a Cybeni project across static syntax, symbol graph, and desktop+mobile hidden iframes.
 * Optionally invokes runAutoFixLoop and re-audits before returning final verification status.
 */
export async function auditCybeniProject({
  slug = '',
  files = null,
  autoFix = false,
  roles = null,
  maxFixRounds = 2,
  tests = null,
  signal,
  onLog,
} = {}) {
  checkCancelled(signal);
  const rawFiles = Array.isArray(files) || files instanceof Map
    ? files
    : (slug ? await loadProjectFiles(slug) : []);
  let currentFiles = normalizeFilesList(rawFiles);
  if (currentFiles.length === 0) {
    return {
      slug: String(slug || ''),
      mode: typeof document !== 'undefined' ? 'live-browser-audit' : 'static-node-fallback',
      passed: false,
      files: [],
      changedPaths: [],
      staticErrors: [{ type: 'missing-files', message: 'Project has no files to audit.' }],
      staticIssues: [],
      fatalGraphErrors: [],
      runtimeErrors: [],
      visualIssues: [],
      viewportIssues: [],
      viewportIssuesCount: 0,
      viewports: [],
      testResults: [],
      autoFixResult: null,
      fixResult: null,
      summary: 'Audit failed: project has no files.',
    };
  }

  const effectiveTests = Array.isArray(tests) && tests.length > 0
    ? tests
    : extractSavedTests(currentFiles);

  onLog?.(`[AUDIT] Starting corner-by-corner audit for "${slug || 'workspace'}" (${currentFiles.length} file(s))...`);
  let pass = await runSingleAuditPass(currentFiles, {
    tests: effectiveTests,
    signal,
    skipDomIfStaticFailed: Boolean(autoFix),
  });
  let autoFixResult = null;
  let changedPaths = [];

  if (autoFix && !pass.passed) {
    checkCancelled(signal);
    onLog?.('[AUDIT] Issues detected — engaging Auto-Fix repair loop...');
    let effectiveRoles = roles;
    if (!effectiveRoles || !Object.values(effectiveRoles).some(Boolean)) {
      const available = await raceWithTimeout(listCybeniModels(), 4000, 'model-scan').catch(() => []);
      effectiveRoles = suggestRoles(available);
    }

    const hasAiModel = Boolean(effectiveRoles?.developer || effectiveRoles?.architect);
    autoFixResult = await runAutoFixLoop(
      {
        slug: slug || 'agency-audit',
        files: currentFiles,
        roles: effectiveRoles,
        mode: hasAiModel ? 'auto' : 'deterministic',
        maxRounds: Math.max(1, Math.min(4, Number(maxFixRounds) || 2)),
        tests: effectiveTests,
      },
      {
        runModel: (key, msgs, opts) => raceWithTimeout(runModel(key, msgs, opts), 12000, 'autofix-model'),
        verify: pass.domAvailable
          ? (f, opts) => {
              if (staticCheck(f).length > 0) {
                return Promise.resolve({
                  errors: [],
                  errorDetails: [],
                  blank: true,
                  timedOut: false,
                  logs: [],
                  staticIssues: [],
                  tests: [],
                  visualIssues: [],
                });
              }
              return verifyInHiddenFrame(f, opts);
            }
          : undefined,
        onLog,
        isCancelled: () => Boolean(signal?.aborted),
      }
    );

    checkCancelled(signal);
    if (Array.isArray(autoFixResult?.files) && autoFixResult.files.length > 0) {
      currentFiles = normalizeFilesList(autoFixResult.files);
      changedPaths = Array.isArray(autoFixResult.changedPaths) ? autoFixResult.changedPaths : [];
    }
    onLog?.('[AUDIT] Re-running corner-by-corner verification after Auto-Fix...');
    pass = await runSingleAuditPass(currentFiles, { tests: effectiveTests, signal });
  }

  const issueCount = pass.staticErrors.length + (pass.staticIssues?.length || 0) + pass.fatalGraphErrors.length + pass.runtimeErrors.length + (pass.visualIssues?.length || 0) + (pass.viewportIssuesCount || 0);
  const summary = pass.passed
    ? `Passed (${pass.mode}; 0 fatal static/graph/runtime/visual errors${pass.domAvailable ? '; desktop & mobile rendered cleanly' : ''}).`
    : `Failed (${pass.mode}; ${issueCount} issue(s)${pass.desktopBlank ? '; desktop blank' : ''}${pass.mobileBlank ? '; mobile blank' : ''}${pass.timedOut ? '; timed out' : ''}).`;

  return {
    slug: String(slug || ''),
    mode: pass.mode,
    domAvailable: pass.domAvailable,
    passed: pass.passed,
    files: currentFiles,
    changedPaths,
    staticErrors: pass.staticErrors,
    staticIssues: pass.staticIssues || [],
    graphDiagnostics: pass.graphDiagnostics,
    fatalGraphErrors: pass.fatalGraphErrors,
    runtimeErrors: pass.runtimeErrors,
    visualIssues: pass.visualIssues,
    viewportIssues: pass.viewportIssues || [],
    viewportIssuesCount: pass.viewportIssuesCount || 0,
    viewports: pass.viewports,
    testResults: pass.testResults,
    desktopBlank: pass.desktopBlank,
    mobileBlank: pass.mobileBlank,
    timedOut: pass.timedOut,
    autoFixResult,
    fixResult: autoFixResult,
    summary,
  };
}
