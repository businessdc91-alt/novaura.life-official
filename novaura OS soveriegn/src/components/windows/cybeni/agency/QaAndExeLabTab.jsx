import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, Code2, Cpu, ExternalLink, Globe,
  Loader2, Monitor, Play, Smartphone, Terminal, Wrench, XCircle,
} from 'lucide-react';
import { auditCybeniProject } from '../../../../services/agency/browserAuditor.js';
import { runCompiledExeTestDrive } from '../../../../services/agency/triAiTriage.js';
import { replaceProjectFiles } from '../../../../services/cybeni/projectStore.js';

function ViewportCard({ title, icon: Icon, report, onInspectFile }) {
  if (!report) {
    return (
      <div className="rounded-lg border border-dashed border-slate-800 bg-slate-950/60 p-4 text-center text-[11px] text-slate-500">
        {title} audit has not run yet.
      </div>
    );
  }

  const nested = report.report && typeof report.report === 'object' ? report.report : {};
  const issues = Array.isArray(report.issues)
    ? report.issues
    : (Array.isArray(nested.issues) ? nested.issues : []);
  const consoleErrors = Array.isArray(report.consoleErrors)
    ? report.consoleErrors
    : (Array.isArray(nested.consoleErrors) ? nested.consoleErrors : []);
  const runtimeErrors = Array.isArray(report.runtimeErrors)
    ? report.runtimeErrors
    : (Array.isArray(nested.runtimeErrors) ? nested.runtimeErrors : (Array.isArray(report.errors) ? report.errors : []));
  const brokenImagesRaw = report.brokenImages ?? nested.brokenImages;
  const brokenImages = Array.isArray(brokenImagesRaw) ? brokenImagesRaw : [];
  const brokenCount = typeof brokenImagesRaw === 'number' ? brokenImagesRaw : brokenImages.length;
  const testedControls = Number(
    report.testedControlsCount
    ?? nested.testedControlsCount
    ?? report.testedControls?.length
    ?? nested.testedControls?.length
    ?? report.controlsTested
    ?? nested.controlsTested
    ?? 0
  );
  const hasOverflow = Boolean(
    report.overflow ?? report.horizontalOverflow ?? nested.overflow ?? nested.horizontalOverflow
  );
  const isBlank = Boolean(report.blank ?? nested.rootEmpty);

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/90 p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12px] font-bold text-white">
          <Icon className="w-4 h-4 text-cyan-400" />
          <span>{title}</span>
        </div>
        <div className="flex items-center gap-1.5">
          {report.mode && (
            <span className="px-1.5 py-0.2 rounded bg-slate-900 border border-slate-700 text-[9.5px] text-cyan-300">
              {report.mode}
            </span>
          )}
          {isBlank && (
            <span className="px-1.5 py-0.2 rounded bg-rose-950/60 border border-rose-600/60 text-[9.5px] font-semibold text-rose-200">
              Blank Render
            </span>
          )}
          <span className={`px-1.5 py-0.2 rounded border text-[9.5px] font-semibold ${
            issues.length === 0 && consoleErrors.length === 0 && runtimeErrors.length === 0 && !hasOverflow && brokenCount === 0 && !isBlank
              ? 'bg-emerald-950/40 border-emerald-600/50 text-emerald-200'
              : 'bg-amber-950/40 border-amber-600/50 text-amber-200'
          }`}>
            {issues.length} issue(s)
          </span>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 text-[10.5px]">
        <div className="rounded bg-slate-900 border border-slate-800 px-2 py-1">
          <span className="text-slate-400 block">Controls</span>
          <strong className="text-white">{testedControls}</strong>
        </div>
        <div className="rounded bg-slate-900 border border-slate-800 px-2 py-1">
          <span className="text-slate-400 block">Overflow</span>
          <strong className={hasOverflow ? 'text-rose-300' : 'text-emerald-300'}>
            {hasOverflow ? 'Detected' : 'Clean'}
          </strong>
        </div>
        <div className="rounded bg-slate-900 border border-slate-800 px-2 py-1">
          <span className="text-slate-400 block">Broken Imgs</span>
          <strong className={brokenCount > 0 ? 'text-rose-300' : 'text-emerald-300'}>
            {brokenCount}
          </strong>
        </div>
        <div className="rounded bg-slate-900 border border-slate-800 px-2 py-1">
          <span className="text-slate-400 block">Errors</span>
          <strong className={(consoleErrors.length + runtimeErrors.length) > 0 ? 'text-rose-300' : 'text-emerald-300'}>
            {consoleErrors.length + runtimeErrors.length}
          </strong>
        </div>
      </div>

      {issues.length > 0 && (
        <div className="space-y-1 max-h-40 overflow-y-auto">
          {issues.map((issue, idx) => {
            const msg = typeof issue === 'string' ? issue : (issue.message || issue.summary || JSON.stringify(issue));
            const filePath = typeof issue === 'object' ? (issue.file || issue.path) : null;
            const sev = typeof issue === 'object' ? (issue.severity || 'warn') : 'warn';
            return (
              <div key={idx} className="rounded border border-slate-800 bg-slate-900/70 px-2 py-1.5 text-[11px] flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <span className={`uppercase text-[9px] font-bold mr-1.5 ${sev === 'error' ? 'text-rose-300' : 'text-amber-300'}`}>
                    {sev}
                  </span>
                  <span className="text-slate-200">{msg}</span>
                </div>
                {filePath && onInspectFile && (
                  <button
                    type="button"
                    onClick={() => onInspectFile(filePath)}
                    className="shrink-0 text-[10px] text-cyan-300 hover:text-white underline"
                  >
                    {filePath}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {(consoleErrors.length > 0 || runtimeErrors.length > 0) && (
        <div className="rounded border border-rose-800/60 bg-rose-950/30 p-2 text-[10.5px] text-rose-200 font-mono space-y-0.5 max-h-28 overflow-y-auto">
          {[...consoleErrors, ...runtimeErrors].map((err, i) => (
            <div key={i}>{typeof err === 'string' ? err : (err.message || JSON.stringify(err))}</div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function QaAndExeLabTab({
  projects = [],
  activeSlug = null,
  files = [],
  roles = {},
  onProjectUpdated,
  onOpenProject,
  onNotify,
}) {
  const [manualSlug, setManualSlug] = useState(null);
  const selectedSlug = useMemo(() => {
    if (manualSlug && projects.some(p => p.slug === manualSlug)) return manualSlug;
    if (activeSlug && projects.some(p => p.slug === activeSlug)) return activeSlug;
    return projects[0]?.slug || activeSlug || '';
  }, [activeSlug, manualSlug, projects]);
  const [autoFix, setAutoFix] = useState(true);
  const [auditing, setAuditing] = useState(false);
  const [auditResultState, setAuditResultState] = useState(null);

  const [exeArgs, setExeArgs] = useState('');
  const [exeStdin, setExeStdin] = useState('');
  const [timeoutMs, setTimeoutMs] = useState(5000);
  const [expectGui, setExpectGui] = useState(false);
  const [testingExe, setTestingExe] = useState(false);
  const [exeResultState, setExeResultState] = useState(null);

  const mountedRef = useRef(true);
  const selectedSlugRef = useRef(selectedSlug);
  const auditLockRef = useRef(false);
  const exeLockRef = useRef(false);

  useEffect(() => {
    selectedSlugRef.current = selectedSlug;
  }, [selectedSlug]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const auditResult = auditResultState?.slug === selectedSlug ? auditResultState.data : null;
  const exeResult = exeResultState?.slug === selectedSlug ? exeResultState.data : null;

  const handleRunAudit = useCallback(async () => {
    const targetSlug = selectedSlug;
    if (!targetSlug) {
      onNotify?.('Select a project to audit.', 'warn');
      return;
    }
    if (auditLockRef.current) return;
    auditLockRef.current = true;
    setAuditing(true);
    const targetFiles = targetSlug === activeSlug ? files : null;
    try {
      const res = await auditCybeniProject({
        slug: targetSlug,
        files: targetFiles,
        autoFix,
        roles,
      });

      let savedFixCount = 0;
      if (
        autoFix
        && Array.isArray(res?.changedPaths)
        && res.changedPaths.length > 0
        && Array.isArray(res?.files)
        && res.files.length > 0
      ) {
        await replaceProjectFiles(targetSlug, res.files);
        savedFixCount = res.changedPaths.length;
        await Promise.resolve(onProjectUpdated?.(targetSlug)).catch(() => {});
      }

      if (!mountedRef.current || selectedSlugRef.current !== targetSlug) return;
      setAuditResultState({ slug: targetSlug, data: res || {} });
      onNotify?.(
        res?.passed === false
          ? `Browser audit completed with open issues on ${targetSlug}.`
          : savedFixCount > 0
            ? `Browser audit auto-fixed ${savedFixCount} file(s) and verified ${targetSlug}.`
            : `Browser audit complete for ${targetSlug}.`,
        res?.passed === false ? 'warn' : 'good',
      );
    } catch (err) {
      if (mountedRef.current && selectedSlugRef.current === targetSlug) {
        onNotify?.(`Browser audit failed: ${err?.message || 'error'}`, 'bad');
      }
    } finally {
      auditLockRef.current = false;
      if (mountedRef.current) setAuditing(false);
    }
  }, [activeSlug, autoFix, files, onNotify, onProjectUpdated, roles, selectedSlug]);

  const handleRunExe = useCallback(async () => {
    const targetSlug = selectedSlug;
    if (!targetSlug) {
      onNotify?.('Select a native project to compile & test-drive.', 'warn');
      return;
    }
    if (exeLockRef.current) return;
    exeLockRef.current = true;
    setTestingExe(true);

    const parsedTimeout = Number(timeoutMs);
    const safeTimeoutMs = Number.isFinite(parsedTimeout)
      ? Math.max(500, Math.min(30000, Math.floor(parsedTimeout)))
      : 5000;
    const targetFiles = targetSlug === activeSlug ? files : null;

    try {
      const parsedArgs = exeArgs.trim() ? exeArgs.trim().split(/\s+/) : [];
      const res = await runCompiledExeTestDrive({
        slug: targetSlug,
        files: targetFiles,
        args: parsedArgs,
        stdinInput: exeStdin,
        expectGuiWindow: expectGui,
        timeoutMs: safeTimeoutMs,
      });
      if (!mountedRef.current || selectedSlugRef.current !== targetSlug) return;
      setExeResultState({ slug: targetSlug, data: res || {} });
      if (res?.desktopRequired || res?.fallbackMode === 'tauri-desktop-required' || res?.fallbackMode === 'tauri-exe-runner-unavailable') {
        onNotify?.('Native .exe test-drive requires Sovereign Desktop (Tauri runtime).', 'warn');
      } else {
        onNotify?.(
          res?.ok ? `Native .exe test-drive passed (exit ${res.exitCode ?? 0}).` : `Native .exe test-drive reported issues.`,
          res?.ok ? 'good' : 'warn',
        );
      }
    } catch (err) {
      if (mountedRef.current && selectedSlugRef.current === targetSlug) {
        onNotify?.(`Native .exe test-drive failed: ${err?.message || 'error'}`, 'bad');
      }
    } finally {
      exeLockRef.current = false;
      if (mountedRef.current) setTestingExe(false);
    }
  }, [activeSlug, exeArgs, exeStdin, expectGui, files, onNotify, selectedSlug, timeoutMs]);

  const viewportList = Array.isArray(auditResult?.viewports) ? auditResult.viewports : [];
  const rawDesktop = viewportList.find(v => v?.viewport === 'desktop') || viewportList[0] || null;
  const rawMobile = viewportList.find(v => v?.viewport === 'mobile') || viewportList[1] || null;
  const mergeViewportIssues = (vp) => {
    if (!auditResult) return null;
    const baseIssues = [
      ...(Array.isArray(auditResult.staticErrors) ? auditResult.staticErrors : []),
      ...(Array.isArray(auditResult.fatalGraphErrors) ? auditResult.fatalGraphErrors : []),
      ...(Array.isArray(auditResult.visualIssues) ? auditResult.visualIssues : []),
      ...(Array.isArray(vp?.issues) ? vp.issues : []),
    ];
    if (!vp && auditResult.mode === 'static-node-fallback') {
      return {
        mode: auditResult.mode,
        issues: baseIssues,
        runtimeErrors: auditResult.runtimeErrors || [],
        consoleErrors: [],
        testedControlsCount: 0,
        overflow: false,
        brokenImages: 0,
      };
    }
    if (!vp) return null;
    return {
      ...vp,
      mode: vp.mode || auditResult.mode,
      issues: baseIssues,
      runtimeErrors: vp.runtimeErrors || auditResult.runtimeErrors || [],
      consoleErrors: vp.consoleErrors || [],
    };
  };
  const desktopReport = mergeViewportIssues(rawDesktop);
  const mobileReport = mergeViewportIssues(rawMobile);
  const autoFixRounds = auditResult?.autoFixResult?.roundsRun
    ?? auditResult?.fixResult?.roundsRun
    ?? auditResult?.autoFixResult?.rounds
    ?? auditResult?.autoFixRounds
    ?? 0;

  return (
    <div className="space-y-4 max-w-7xl mx-auto">
      {/* Project Selector Header */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <label className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Target Project
          </label>
          <select
            value={selectedSlug}
            onChange={(e) => setManualSlug(e.target.value)}
            className="bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-[12px] text-white"
          >
            {projects.length === 0 && <option value="">No projects</option>}
            {projects.map((p) => (
              <option key={p.slug} value={p.slug}>{p.name} ({p.slug})</option>
            ))}
          </select>
        </div>
        {selectedSlug && onOpenProject && (
          <button
            type="button"
            onClick={() => onOpenProject(selectedSlug)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-cyan-600/50 bg-cyan-950/30 text-[11px] text-cyan-200 hover:bg-cyan-900/40"
          >
            <Code2 className="w-3.5 h-3.5" />
            Inspect in Code (Split View)
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {/* Corner-by-Corner Browser Audit Panel */}
        <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
                <Globe className="w-4 h-4 text-cyan-400" />
                Corner-by-Corner Browser Audit
              </h2>
              <p className="text-[11px] text-slate-400">
                Audits desktop &amp; mobile viewports for overflow, broken images, interactive controls, and console errors.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950 p-2.5">
            <label className="inline-flex items-center gap-2 text-[11.5px] text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={autoFix}
                onChange={(e) => setAutoFix(e.target.checked)}
              />
              <Wrench className="w-3.5 h-3.5 text-purple-400" />
              Auto-Fix &amp; Re-Verify
            </label>
            <button
              type="button"
              data-testid="agency-run-browser-audit"
              disabled={auditing || !selectedSlug}
              onClick={handleRunAudit}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-gradient-to-r from-cyan-600 to-purple-600 text-white text-[11.5px] font-semibold disabled:opacity-40"
            >
              {auditing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
              Run Corner-by-Corner Browser Audit
            </button>
          </div>

          {auditResult && (
            <div className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex items-center gap-2">
                {auditResult.passed !== false && auditResult.ok !== false ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-amber-400" />
                )}
                <span className="font-semibold text-white">
                  {auditResult.summary || 'Audit Complete'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {auditResult.mode && (
                  <span className="px-1.5 py-0.2 rounded bg-slate-900 border border-slate-700 text-[10px] text-cyan-300">
                    Mode: {auditResult.mode}
                  </span>
                )}
                {auditResult.desktopBlank && (
                  <span className="px-1.5 py-0.2 rounded bg-rose-950/50 border border-rose-600/60 text-[10px] text-rose-200">
                    Desktop Blank
                  </span>
                )}
                {auditResult.mobileBlank && (
                  <span className="px-1.5 py-0.2 rounded bg-rose-950/50 border border-rose-600/60 text-[10px] text-rose-200">
                    Mobile Blank
                  </span>
                )}
                <span className="px-1.5 py-0.2 rounded bg-purple-950/40 border border-purple-700/50 text-[10px] text-purple-200">
                  Auto-Fix Rounds: {autoFixRounds}
                </span>
              </div>
            </div>
          )}

          <div className="space-y-3">
            <ViewportCard
              title="Desktop Viewport (1280×800)"
              icon={Monitor}
              report={desktopReport}
              onInspectFile={() => onOpenProject?.(selectedSlug)}
            />
            <ViewportCard
              title="Mobile Viewport (390×844)"
              icon={Smartphone}
              report={mobileReport}
              onInspectFile={() => onOpenProject?.(selectedSlug)}
            />
          </div>
        </section>

        {/* Compiled .exe Test-Driver Panel */}
        <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
          <div>
            <h2 className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
              <Cpu className="w-4 h-4 text-purple-400" />
              Compiled .exe Test-Driver Lab
            </h2>
            <p className="text-[11px] text-slate-400">
              Compiles C++ / C# projects, verifies SHA-256 hash, executes with bounded timeout, and checks GUI window presence.
            </p>
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] text-slate-400 mb-1">CLI Arguments</label>
                <input
                  type="text"
                  value={exeArgs}
                  onChange={(e) => setExeArgs(e.target.value)}
                  placeholder="e.g. --version --check"
                  className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 font-mono text-[11px] text-white"
                />
              </div>
              <div>
                <label className="block text-[10px] text-slate-400 mb-1">Timeout (ms, 500-30000)</label>
                <input
                  type="number"
                  min={500}
                  max={30000}
                  value={timeoutMs}
                  onChange={(e) => setTimeoutMs(e.target.value)}
                  className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 font-mono text-[11px] text-white"
                />
              </div>
            </div>

            <div>
              <label className="block text-[10px] text-slate-400 mb-1">Standard Input (stdin)</label>
              <textarea
                rows={2}
                value={exeStdin}
                onChange={(e) => setExeStdin(e.target.value)}
                placeholder="Optional stdin lines passed to executable..."
                className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 font-mono text-[11px] text-white"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <label className="inline-flex items-center gap-2 text-[11.5px] text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={expectGui}
                  onChange={(e) => setExpectGui(e.target.checked)}
                />
                Expect GUI Window
              </label>

              <button
                type="button"
                data-testid="agency-run-exe-testdrive"
                disabled={testingExe || !selectedSlug}
                onClick={handleRunExe}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-gradient-to-r from-purple-600 to-cyan-600 text-white text-[11.5px] font-semibold disabled:opacity-40"
              >
                {testingExe ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Terminal className="w-3.5 h-3.5" />}
                Compile &amp; Test-Drive Native .exe
              </button>
            </div>
          </div>

          {!exeResult ? (
            <div className="py-10 text-center text-[11px] text-slate-500 border border-dashed border-slate-800 rounded-lg">
              Run a native .exe test-drive to view compiler toolchain, SHA-256 verification, exit code, GUI detection, and stdout/stderr.
            </div>
          ) : (
            <div className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-2.5 text-[11px]">
              {(exeResult.desktopRequired || exeResult.mode === 'browser_unavailable' || exeResult.fallbackMode === 'tauri-desktop-required' || exeResult.fallbackMode === 'tauri-exe-runner-unavailable') && (
                <div className="rounded-md border border-amber-600/60 bg-amber-950/40 p-2.5 text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400 mt-0.5" />
                  <div>
                    <strong>Sovereign Desktop Required:</strong>{' '}
                    {exeResult.message || exeResult.error || 'Native .exe compilation and execution cannot run inside a plain browser. Launch NovAura Sovereign Desktop (Tauri) to run native test-drives.'}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[10.5px]">
                <div className="rounded bg-slate-900 border border-slate-800 p-2">
                  <span className="text-slate-400 block">Compiler</span>
                  <strong className="text-white">{exeResult.compiler || '—'}</strong>
                </div>
                <div className="rounded bg-slate-900 border border-slate-800 p-2">
                  <span className="text-slate-400 block">Exit Code</span>
                  <strong className={exeResult.exitCode === 0 ? 'text-emerald-300' : 'text-rose-300'}>
                    {exeResult.exitCode ?? '—'}
                  </strong>
                </div>
                <div className="rounded bg-slate-900 border border-slate-800 p-2">
                  <span className="text-slate-400 block">Timed Out</span>
                  <strong className={exeResult.timedOut ? 'text-rose-300' : 'text-emerald-300'}>
                    {exeResult.timedOut ? 'Yes' : 'No'}
                  </strong>
                </div>
                <div className="rounded bg-slate-900 border border-slate-800 p-2">
                  <span className="text-slate-400 block">GUI Detected</span>
                  <strong className={exeResult.guiWindowDetected ? 'text-emerald-300' : 'text-slate-300'}>
                    {exeResult.guiWindowDetected ? 'Yes' : 'No'}
                  </strong>
                </div>
              </div>

              {exeResult.sha256 && (
                <div className="rounded bg-slate-900 border border-slate-800 px-2.5 py-1.5 font-mono text-[10px] text-cyan-200 break-all">
                  SHA-256: {exeResult.sha256}
                </div>
              )}

              {Array.isArray(exeResult.windowTitles) && exeResult.windowTitles.length > 0 && (
                <div className="text-[10.5px] text-slate-300">
                  Window Titles: <span className="text-cyan-200">{exeResult.windowTitles.join(', ')}</span>
                </div>
              )}

              {exeResult.stdout !== undefined && (
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-slate-400 mb-1">stdout</div>
                  <pre className="max-h-32 overflow-auto rounded bg-slate-900 border border-slate-800 p-2 font-mono text-[10.5px] text-emerald-200 whitespace-pre-wrap">
                    {exeResult.stdout || '(empty)'}
                  </pre>
                </div>
              )}

              {exeResult.stderr !== undefined && exeResult.stderr !== '' && (
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-rose-400 mb-1">stderr</div>
                  <pre className="max-h-32 overflow-auto rounded bg-slate-900 border border-rose-900/50 p-2 font-mono text-[10.5px] text-rose-200 whitespace-pre-wrap">
                    {exeResult.stderr}
                  </pre>
                </div>
              )}

              {exeResult.ok === false && !exeResult.desktopRequired && exeResult.error && (
                <div className="flex items-center gap-1.5 text-rose-300">
                  <XCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>{exeResult.error}</span>
                  {onOpenProject && (
                    <button
                      type="button"
                      onClick={() => onOpenProject(selectedSlug)}
                      className="ml-auto inline-flex items-center gap-1 text-cyan-300 hover:text-white underline"
                    >
                      <ExternalLink className="w-3 h-3" /> Fix in Code
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
