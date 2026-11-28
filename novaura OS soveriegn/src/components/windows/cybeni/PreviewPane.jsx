import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  RefreshCw, Monitor, Tablet, Smartphone, AlertTriangle, Terminal, Trash2, ShieldCheck,
  Crosshair, Database, ScanEye, Play, Wand2, Plus, X, CheckCircle2, XCircle, Loader2, UserCheck,
  Wrench, Square, GitCommit,
} from 'lucide-react';

const WIDTHS = { desktop: '100%', tablet: '820px', mobile: '390px' };

function formatTimestamp(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    return d.toTimeString().slice(0, 8);
  } catch {
    return '';
  }
}

function classifyTerminalLine(entry) {
  const text = typeof entry === 'string' ? entry : String(entry?.text || entry?.message || '');
  const tagMatch = /\[(CHECK|DIAG|PATCH|VERIFY|CHECKPOINT|EXIT|WARN|ERR|ERROR|SUGGEST)\]/i.exec(text);
  const tag = (entry?.tag || tagMatch?.[1] || '').toUpperCase();
  let cls = 'text-slate-300';
  if (tag === 'EXIT') {
    // Colour by the exit code itself: "EXIT 2 — … 0 errors" must not read as green.
    const code = /exit\s+(\d+)/i.exec(text)?.[1];
    cls = code === '0' ? 'text-emerald-300 font-semibold' : code === '2' ? 'text-amber-300 font-semibold' : 'text-rose-300 font-semibold';
  } else if (tag === 'SUGGEST') {
    cls = 'text-amber-200';
  } else if (tag === 'ERR' || tag === 'ERROR' || tag === 'DIAG') {
    cls = /0\s+err|clean|resolved/i.test(text) ? 'text-emerald-300' : 'text-rose-300';
  } else if (tag === 'PATCH') {
    cls = 'text-cyan-300';
  } else if (tag === 'CHECKPOINT') {
    cls = 'text-purple-300';
  } else if (tag === 'VERIFY' || tag === 'CHECK') {
    cls = 'text-amber-200';
  } else if (tag === 'WARN') {
    cls = 'text-amber-300';
  } else if (entry?.level === 'error') {
    cls = 'text-rose-300';
  } else if (entry?.level === 'warn') {
    cls = 'text-amber-300';
  }
  return {
    text,
    cls,
    at: typeof entry === 'object' ? entry?.at : null,
  };
}

export default function PreviewPane({
  doc,
  frameRef,
  consoleEntries,
  onClearConsole,
  onReload,
  building,
  staticIssues,
  inspecting = false,
  onToggleInspect,
  pickedElement = null,
  onClearPicked,
  onApplyElementEdit,
  dbState = { tables: {}, users: [], currentUser: null },
  onDbAdmin,
  onRequestDbSync,
  visualIssues = [],
  onFixVisualIssues,
  onRefreshAudit,
  onRunChecks,
  checkReport = null,
  // Pillar 5 props
  diagnostics = [],
  autoFixState = null,
  onRunAutoFix = null,
  onStopAutoFix = null,
  onApplySuggestion = null,
  onJumpToDiagnostic = null,
  onInspectCheckpoint = null,
  autoFixMode = 'auto',
  onChangeAutoFixMode = null,
  openAutoFixDockNonce = 0,
}) {
  const [device, setDevice] = useState('desktop');
  const [dockPref, setDockPref] = useState({ tab: 'console', nonce: 0 }); // 'console' | 'data' | 'visual' | 'checks' | 'autofix' | null
  const [elementPrompt, setElementPrompt] = useState('');
  const [activeTable, setActiveTable] = useState('');
  const [newTableName, setNewTableName] = useState('items');
  const [newRowJson, setNewRowJson] = useState('{"title":"Sample item"}');
  const [rowError, setRowError] = useState('');

  const terminalRef = useRef(null);

  const errors = consoleEntries.filter(e => e.level === 'error');
  const tableNames = Object.keys(dbState?.tables || {}).sort();
  const resolvedTable = tableNames.includes(activeTable) ? activeTable : (tableNames[0] || '');

  const errorCount = useMemo(
    () => (diagnostics || []).filter(d => d?.severity !== 'warning' && d?.severity !== 'warn' && d?.severity !== 'info').length,
    [diagnostics]
  );

  const checksErrorCount = useMemo(() => {
    if (!checkReport || checkReport.running) return 0;
    const nativeErrs = checkReport.nativeResult && !checkReport.nativeResult.skipped && !checkReport.nativeResult.ok
      ? (checkReport.nativeResult.errors?.length || 1)
      : 0;
    return (checkReport.staticIssues?.length || 0) + (checkReport.runtimeErrors?.length || 0) + nativeErrs;
  }, [checkReport]);

  const terminalLogs = autoFixState?.terminalLogs || [];
  const autoFixCheckpoints = autoFixState?.checkpoints || [];
  const isRunningAutoFix = Boolean(autoFixState?.running);

  const dockTab = (openAutoFixDockNonce > 0 && dockPref.nonce !== openAutoFixDockNonce)
    ? 'autofix'
    : dockPref.tab;

  const setDockTab = (updater) => {
    setDockPref(prev => {
      const current = (openAutoFixDockNonce > 0 && prev.nonce !== openAutoFixDockNonce)
        ? 'autofix'
        : prev.tab;
      const next = typeof updater === 'function' ? updater(current) : updater;
      return { tab: next, nonce: openAutoFixDockNonce };
    });
  };

  useEffect(() => {
    if (dockTab === 'autofix' && terminalRef.current) {
      terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
    }
  }, [dockTab, terminalLogs.length]);

  const selectTab = (tab) => {
    setDockTab(prev => (prev === tab ? null : tab));
    if (tab === 'data') onRequestDbSync?.();
    if (tab === 'visual') onRefreshAudit?.();
  };

  const triggerAutoFix = () => {
    setDockTab('autofix');
    onRunAutoFix?.({ mode: autoFixMode });
  };

  const handleElementSubmit = (e) => {
    e.preventDefault();
    if (!pickedElement || !elementPrompt.trim()) return;
    onApplyElementEdit?.(pickedElement, elementPrompt.trim());
    setElementPrompt('');
  };

  const handleInsertRow = (e) => {
    e.preventDefault();
    const targetTable = (resolvedTable || newTableName).trim() || 'items';
    try {
      const record = JSON.parse(newRowJson);
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        setRowError('Row must be a JSON object.');
        return;
      }
      setRowError('');
      onDbAdmin?.({ action: 'insert', table: targetTable, record });
      setActiveTable(targetTable);
    } catch (err) {
      setRowError(err.message);
    }
  };

  const rows = resolvedTable && Array.isArray(dbState?.tables?.[resolvedTable])
    ? dbState.tables[resolvedTable]
    : [];

  const exitBadge = isRunningAutoFix
    ? { label: 'RUNNING', cls: 'border-cyan-500/60 bg-cyan-950/70 text-cyan-200' }
    : autoFixState?.exitCode === 0
      ? { label: 'EXIT 0', cls: 'border-emerald-500/60 bg-emerald-950/70 text-emerald-300' }
      : autoFixState?.exitCode === 2
        ? { label: 'EXIT 2 · REVIEW', cls: 'border-amber-500/60 bg-amber-950/70 text-amber-300' }
        : typeof autoFixState?.exitCode === 'number'
          ? { label: `EXIT ${autoFixState.exitCode}`, cls: 'border-rose-500/60 bg-rose-950/70 text-rose-300' }
          : { label: 'IDLE', cls: 'border-slate-700 bg-slate-900 text-slate-400' };
  // I10: fixes that may change behavior wait here until the user accepts one.
  const autoFixSuggestions = Array.isArray(autoFixState?.suggestions) ? autoFixState.suggestions : [];

  return (
    <div className="flex flex-col h-full min-h-0 bg-slate-950">
      <div className="h-9 px-2 flex items-center gap-1 border-b border-slate-800 bg-slate-900/70 shrink-0 overflow-x-auto">
        {[['desktop', Monitor], ['tablet', Tablet], ['mobile', Smartphone]].map(([id, Icon]) => (
          <button key={id} onClick={() => setDevice(id)} title={id} className={`p-1 rounded ${device === id ? 'text-cyan-300 bg-cyan-950/50' : 'text-slate-500 hover:text-slate-200'}`}>
            <Icon className="w-3.5 h-3.5" />
          </button>
        ))}
        <button onClick={onReload} title="Rebuild preview" className="p-1 rounded text-slate-400 hover:text-white"><RefreshCw className={`w-3.5 h-3.5 ${building ? 'animate-spin' : ''}`} /></button>
        {onToggleInspect && (
          <button
            onClick={onToggleInspect}
            title="Inspect element in preview & edit with AI"
            className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border transition-colors ${inspecting ? 'border-cyan-400 bg-cyan-950/70 text-cyan-200' : 'border-slate-700 text-slate-400 hover:text-white'}`}
          >
            <Crosshair className="w-3 h-3" /> {inspecting ? 'Click element…' : 'Inspect'}
          </button>
        )}
        <span className="hidden xl:flex items-center gap-1 text-[10px] text-emerald-400/80 ml-1" title="Runs on its own origin, isolated from the OS, its data and its commands">
          <ShieldCheck className="w-3 h-3" /> Isolated
        </span>

        <div className="ml-auto flex items-center gap-1 shrink-0">
          <button
            data-testid="cybeni-dock-console"
            onClick={() => selectTab('console')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded text-[10px] border ${dockTab === 'console' ? 'border-cyan-500/60 bg-slate-800 text-white' : errors.length ? 'border-rose-500/60 text-rose-300' : 'border-slate-700 text-slate-400 hover:text-slate-200'}`}
          >
            <Terminal className="w-3 h-3" /> Console{errors.length ? ` · ${errors.length}` : ''}
          </button>
          <button
            data-testid="cybeni-dock-data"
            onClick={() => selectTab('data')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded text-[10px] border ${dockTab === 'data' ? 'border-purple-500/60 bg-slate-800 text-white' : 'border-slate-700 text-slate-400 hover:text-slate-200'}`}
            title="Live @cybeni/backend database tables & auth state"
          >
            <Database className="w-3 h-3" /> Data{tableNames.length ? ` · ${tableNames.length}` : ''}
          </button>
          <button
            data-testid="cybeni-dock-visual"
            onClick={() => selectTab('visual')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded text-[10px] border ${dockTab === 'visual' ? 'border-amber-500/60 bg-slate-800 text-white' : visualIssues.length ? 'border-amber-600/50 text-amber-300' : 'border-slate-700 text-slate-400 hover:text-slate-200'}`}
            title="Visual DOM & layout audit"
          >
            <ScanEye className="w-3 h-3" /> Audit{visualIssues.length ? ` · ${visualIssues.length}` : ''}
          </button>
          <button
            data-testid="cybeni-dock-checks"
            onClick={() => selectTab('checks')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded text-[10px] border ${dockTab === 'checks' ? 'border-emerald-500/60 bg-slate-800 text-white' : 'border-slate-700 text-slate-400 hover:text-slate-200'}`}
            title="Verification & test runner"
          >
            <Play className="w-3 h-3" /> Checks
          </button>
          <button
            data-testid="cybeni-dock-autofix"
            onClick={() => selectTab('autofix')}
            className={`flex items-center gap-1 px-2 py-0.5 rounded text-[10px] border ${dockTab === 'autofix' ? 'border-cyan-500/70 bg-slate-800 text-white' : errorCount > 0 ? 'border-rose-500/60 text-rose-300' : autoFixState?.exitCode === 0 ? 'border-emerald-600/50 text-emerald-300' : 'border-slate-700 text-slate-400 hover:text-slate-200'}`}
            title="Autonomous terminal auto-fix loop & live diagnostics"
          >
            {isRunningAutoFix ? <Loader2 className="w-3 h-3 animate-spin text-cyan-300" /> : <Wrench className="w-3 h-3" />}
            <span>Auto-Fix</span>
            {errorCount > 0 ? (
              <span className="px-1 rounded bg-rose-950 text-rose-300 border border-rose-700/50 text-[9px] font-semibold">
                {errorCount}
              </span>
            ) : autoFixState?.exitCode === 0 ? (
              <span className="text-emerald-400 font-bold">✓</span>
            ) : null}
          </button>
        </div>
      </div>

      {pickedElement && (
        <form onSubmit={handleElementSubmit} className="px-2.5 py-1.5 bg-cyan-950/50 border-b border-cyan-600/40 flex items-center gap-2 shrink-0">
          <Crosshair className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
          <div className="min-w-0 flex items-center gap-1.5 text-[11px]">
            <code className="px-1.5 py-0.5 rounded bg-slate-900 border border-cyan-500/40 text-cyan-200 font-mono text-[10px] shrink-0">
              {pickedElement.selector || pickedElement.tag}
            </code>
            {pickedElement.component && (
              <span className="text-[10px] text-purple-300 shrink-0">&lt;{pickedElement.component}&gt;</span>
            )}
            {pickedElement.text && (
              <span className="text-[10px] text-slate-400 truncate max-w-[140px]">"{pickedElement.text}"</span>
            )}
          </div>
          <input
            autoFocus
            value={elementPrompt}
            onChange={(e) => setElementPrompt(e.target.value)}
            placeholder="Describe how to change this element…"
            className="flex-1 min-w-0 bg-slate-950 border border-slate-700 rounded px-2 py-1 text-[11px] text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
          />
          <button type="submit" disabled={!elementPrompt.trim()} className="flex items-center gap-1 px-2.5 py-1 rounded bg-cyan-600 hover:bg-cyan-500 text-white text-[10.5px] font-semibold disabled:opacity-40 shrink-0">
            <Wand2 className="w-3 h-3" /> Apply
          </button>
          <button type="button" onClick={onClearPicked} title="Clear selection" className="p-0.5 text-slate-400 hover:text-white shrink-0">
            <X className="w-3.5 h-3.5" />
          </button>
        </form>
      )}

      {staticIssues?.length > 0 && (
        <div className="px-3 py-1.5 bg-amber-950/40 border-b border-amber-700/40 text-[11px] text-amber-200 flex items-start gap-1.5 shrink-0">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">{staticIssues.slice(0, 3).map((i, n) => <div key={n}>{i.message}</div>)}</div>
          {onRunAutoFix && (
            <button
              data-testid="cybeni-banner-autofix"
              onClick={triggerAutoFix}
              disabled={isRunningAutoFix}
              className="flex items-center gap-1 px-2 py-0.5 rounded bg-cyan-700/50 hover:bg-cyan-600/60 border border-cyan-500/50 text-cyan-100 text-[10px] font-semibold shrink-0 disabled:opacity-40"
            >
              <Wrench className="w-3 h-3" /> Auto-Fix
            </button>
          )}
        </div>
      )}

      <div className="flex-1 min-h-0 flex justify-center bg-[radial-gradient(circle_at_center,_#0f172a,_#020617)] overflow-auto">
        {doc ? (
          <iframe
            ref={frameRef}
            key={doc.key}
            title="Cybeni preview"
            src={doc.src}
            srcDoc={doc.srcdoc}
            sandbox={doc.sandbox}
            className="h-full bg-white border-x border-slate-800 transition-all"
            style={{ width: WIDTHS[device] }}
          />
        ) : (
          <div className="self-center text-[12px] text-slate-500">{building ? 'Building preview…' : 'Nothing to preview yet.'}</div>
        )}
      </div>

      {dockTab === 'console' && (
        <div className="h-36 shrink-0 border-t border-slate-800 bg-slate-950 flex flex-col">
          <div className="flex items-center px-2 py-0.5 text-[10px] text-slate-500 border-b border-slate-900">
            <span>Preview console</span>
            <button onClick={onClearConsole} className="ml-auto hover:text-white" title="Clear"><Trash2 className="w-3 h-3" /></button>
          </div>
          <div className="flex-1 overflow-y-auto font-mono text-[10.5px] px-2 py-1 space-y-0.5">
            {consoleEntries.length === 0 && <div className="text-slate-600">No output.</div>}
            {consoleEntries.map((e, i) => (
              <div key={i} className={e.level === 'error' ? 'text-rose-300' : e.level === 'warn' ? 'text-amber-300' : 'text-slate-400'}>
                {e.level === 'error' ? '✖ ' : e.level === 'warn' ? '⚠ ' : '› '}{e.text}
              </div>
            ))}
          </div>
        </div>
      )}

      {dockTab === 'data' && (
        <div className="h-48 shrink-0 border-t border-slate-800 bg-slate-950 flex flex-col">
          <div className="flex items-center gap-2 px-2 py-1 text-[10.5px] border-b border-slate-900 bg-slate-900/50">
            <span className="font-semibold text-purple-300">@cybeni/backend</span>
            {tableNames.length > 0 ? (
              <select
                value={resolvedTable}
                onChange={(e) => setActiveTable(e.target.value)}
                className="bg-slate-950 border border-slate-700 rounded px-1.5 py-0.5 text-[10.5px] text-white"
              >
                {tableNames.map(t => (
                  <option key={t} value={t}>{t} ({(dbState.tables[t] || []).length})</option>
                ))}
              </select>
            ) : (
              <input
                value={newTableName}
                onChange={(e) => setNewTableName(e.target.value)}
                placeholder="Table name"
                className="w-24 bg-slate-950 border border-slate-700 rounded px-1.5 py-0.5 text-[10.5px] text-white"
              />
            )}
            <span className="flex items-center gap-1 text-[10px] text-slate-400">
              <UserCheck className="w-3 h-3 text-emerald-400" />
              {dbState?.currentUser ? `${dbState.currentUser.email} (${dbState.currentUser.role})` : `${(dbState?.users || []).length} user(s)`}
            </span>
            {dbState?.currentUser && (
              <button onClick={() => onDbAdmin?.({ action: 'signout' })} className="text-[10px] text-slate-400 hover:text-white underline">
                Sign out
              </button>
            )}
            <button onClick={onRequestDbSync} title="Refresh backend state" className="ml-auto p-0.5 text-slate-400 hover:text-white">
              <RefreshCw className="w-3 h-3" />
            </button>
            {resolvedTable && (
              <button
                onClick={() => onDbAdmin?.({ action: 'clear', table: resolvedTable })}
                title={`Clear table "${resolvedTable}"`}
                className="text-[10px] text-rose-300 hover:text-rose-200 px-1.5 py-0.5 rounded border border-rose-700/40"
              >
                Clear
              </button>
            )}
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto px-2 py-1.5 space-y-1.5 text-[10.5px]">
            <form onSubmit={handleInsertRow} className="flex items-center gap-1.5">
              <input
                value={newRowJson}
                onChange={(e) => setNewRowJson(e.target.value)}
                placeholder='{"title":"New record"}'
                className="flex-1 bg-slate-900 border border-slate-700 rounded px-2 py-0.5 font-mono text-[10px] text-slate-200"
              />
              <button type="submit" className="flex items-center gap-1 px-2 py-0.5 rounded bg-purple-700/60 hover:bg-purple-600/70 text-white text-[10px]">
                <Plus className="w-3 h-3" /> Insert row
              </button>
            </form>
            {rowError && <div className="text-[10px] text-rose-300">{rowError}</div>}
            {!rows.length ? (
              <div className="text-slate-500 py-2">
                No rows in {resolvedTable || newTableName}. Apps using <code className="text-slate-300">import {'{ db, auth, ai }'} from '@cybeni/backend'</code> sync tables and accounts here live.
              </div>
            ) : (
              <div className="space-y-1">
                {rows.map((r, idx) => (
                  <div key={r.id || idx} className="flex items-start gap-2 p-1.5 rounded bg-slate-900/70 border border-slate-800 font-mono text-[10px]">
                    <span className="text-slate-300 break-all flex-1">{JSON.stringify(r)}</span>
                    <button
                      onClick={() => onDbAdmin?.({ action: 'remove', table: resolvedTable, id: r.id })}
                      title="Delete row"
                      className="text-slate-500 hover:text-rose-300 shrink-0"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {dockTab === 'visual' && (
        <div className="h-40 shrink-0 border-t border-slate-800 bg-slate-950 flex flex-col">
          <div className="flex items-center gap-2 px-2 py-1 text-[10px] text-slate-400 border-b border-slate-900">
            <span>Visual DOM & Layout Audit</span>
            <button onClick={onRefreshAudit} className="ml-auto flex items-center gap-1 px-1.5 py-0.5 rounded border border-slate-700 hover:text-white">
              <RefreshCw className="w-3 h-3" /> Re-scan
            </button>
            {visualIssues.length > 0 && onFixVisualIssues && (
              <button onClick={onFixVisualIssues} className="flex items-center gap-1 px-2 py-0.5 rounded bg-amber-600/30 border border-amber-500/50 text-amber-200 hover:bg-amber-600/40">
                <Wand2 className="w-3 h-3" /> Auto-Fix
              </button>
            )}
          </div>
          <div className="flex-1 overflow-y-auto px-2 py-1.5 text-[11px] space-y-1">
            {visualIssues.length === 0 ? (
              <div className="text-emerald-400/90 flex items-center gap-1.5"><CheckCircle2 className="w-3.5 h-3.5" /> No layout overflow, collapsed roots, broken images, or [object Object] renders detected.</div>
            ) : (
              visualIssues.map((v, i) => (
                <div key={i} className="flex items-start gap-2 p-1 rounded bg-amber-950/20 border border-amber-800/40 text-amber-200">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <span className="font-mono text-[10px] text-amber-300 mr-1.5">[{v.kind}]</span>
                    <span>{v.message}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {dockTab === 'checks' && (
        <div className="h-44 shrink-0 border-t border-slate-800 bg-slate-950 flex flex-col">
          <div className="flex items-center gap-2 px-2 py-1 text-[10.5px] border-b border-slate-900 bg-slate-900/50">
            <span className="font-semibold text-emerald-300">Project Verification Harness</span>
            <div className="ml-auto flex items-center gap-1.5">
              {checksErrorCount > 0 && onRunAutoFix && (
                <button
                  data-testid="cybeni-checks-autofix"
                  onClick={triggerAutoFix}
                  disabled={isRunningAutoFix}
                  className="flex items-center gap-1 px-2 py-0.5 rounded bg-cyan-700/60 hover:bg-cyan-600/70 border border-cyan-500/50 text-cyan-100 text-[10px] font-semibold disabled:opacity-40"
                >
                  <Wrench className="w-3 h-3" /> Auto-Fix
                </button>
              )}
              <button
                onClick={onRunChecks}
                disabled={checkReport?.running || !onRunChecks}
                className="flex items-center gap-1 px-2.5 py-0.5 rounded bg-emerald-600/80 hover:bg-emerald-500 text-white text-[10px] font-semibold disabled:opacity-40"
              >
                {checkReport?.running ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                {checkReport?.running ? 'Running…' : 'Run Static + Runtime + Tests'}
              </button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto px-2.5 py-1.5 text-[11px] space-y-1.5">
            {!checkReport && (
              <div className="text-slate-500">Click "Run Static + Runtime + Tests" to run Sucrase syntax/import checks, isolated sandbox execution, visual audit, and saved acceptance tests.</div>
            )}
            {checkReport && !checkReport.running && (
              <>
                <div className="flex flex-wrap gap-2 text-[10.5px]">
                  <span className={`px-2 py-0.5 rounded border ${checkReport.staticIssues?.length ? 'border-rose-600/50 text-rose-300' : 'border-emerald-600/40 text-emerald-300'}`}>
                    Static: {checkReport.staticIssues?.length || 0} issue(s)
                  </span>
                  <span className={`px-2 py-0.5 rounded border ${checkReport.runtimeErrors?.length ? 'border-rose-600/50 text-rose-300' : 'border-emerald-600/40 text-emerald-300'}`}>
                    Runtime: {checkReport.runtimeErrors?.length || 0} error(s)
                  </span>
                  <span className={`px-2 py-0.5 rounded border ${checkReport.visualIssues?.length ? 'border-amber-600/50 text-amber-300' : 'border-emerald-600/40 text-emerald-300'}`}>
                    Visual: {checkReport.visualIssues?.length || 0} note(s)
                  </span>
                  {checkReport.nativeResult && !checkReport.nativeResult.skipped && (
                    <span className={`px-2 py-0.5 rounded border ${checkReport.nativeResult.ok ? 'border-emerald-600/40 text-emerald-300' : 'border-rose-600/50 text-rose-300'}`}>
                      Native ({checkReport.nativeResult.lang?.toUpperCase()}): {checkReport.nativeResult.ok ? `OK (${checkReport.nativeResult.compiler})` : `${checkReport.nativeResult.errors?.length || 1} error(s)`}
                    </span>
                  )}
                  {Array.isArray(checkReport.testResults) && checkReport.testResults.length > 0 && (
                    <span className="px-2 py-0.5 rounded border border-cyan-600/40 text-cyan-200">
                      Acceptance: {checkReport.testResults.filter(t => t.passed).length}/{checkReport.testResults.length} pass
                    </span>
                  )}
                </div>
                {checkReport.nativeResult?.errors?.map((err, idx) => (
                  <div key={`ne:${idx}`} className="text-[10.5px] font-mono text-rose-300 bg-rose-950/30 border border-rose-800/40 rounded px-2 py-1">
                    {err}
                  </div>
                ))}
                {checkReport.testResults?.map(t => (
                  <div key={t.id} className="flex items-start gap-1.5 text-[10.5px]">
                    {t.passed ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" /> : <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />}
                    <div>
                      <span className="text-slate-200">{t.id}: {t.name}</span>
                      {!t.passed && t.message && <div className="text-rose-300 text-[10px]">{t.message}</div>}
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      )}

      {dockTab === 'autofix' && (
        <div data-testid="cybeni-autofix-panel" className="h-52 shrink-0 border-t border-slate-800 bg-slate-950 flex flex-col">
          {/* Top control strip */}
          <div className="px-2.5 py-1 border-b border-slate-800 bg-slate-900/70 flex items-center gap-2 shrink-0">
            <Wrench className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
            <span className="text-[10.5px] font-semibold text-slate-200 truncate">Autonomous Terminal Auto-Fix</span>
            <span
              data-testid="cybeni-autofix-exit"
              className={`px-1.5 py-0.5 rounded text-[9.5px] font-mono font-bold border shrink-0 ${exitBadge.cls}`}
            >
              {exitBadge.label}
            </span>
            {typeof autoFixState?.roundsRun === 'number' && autoFixState.roundsRun > 0 && (
              <span className="text-[10px] text-slate-400 shrink-0">
                {autoFixState.roundsRun} round{autoFixState.roundsRun === 1 ? '' : 's'}
              </span>
            )}
            <div className="ml-auto flex items-center gap-1.5 shrink-0">
              <select
                data-testid="cybeni-autofix-mode"
                value={autoFixMode}
                onChange={(e) => onChangeAutoFixMode?.(e.target.value)}
                disabled={isRunningAutoFix}
                className="bg-slate-950 border border-slate-700 rounded px-1.5 py-0.5 text-[10px] text-slate-200 focus:outline-none focus:border-cyan-500 disabled:opacity-50"
              >
                <option value="auto">Auto (Offline + AI)</option>
                <option value="deterministic">Offline Deterministic</option>
                <option value="ai">AI Multi-Model</option>
              </select>
              {isRunningAutoFix ? (
                <button
                  onClick={onStopAutoFix}
                  className="flex items-center gap-1 px-2.5 py-0.5 rounded bg-rose-700/80 hover:bg-rose-600 text-white text-[10px] font-semibold"
                >
                  <Square className="w-2.5 h-2.5" /> Stop
                </button>
              ) : (
                <button
                  data-testid="cybeni-autofix-run-btn"
                  onClick={() => onRunAutoFix?.({ mode: autoFixMode })}
                  disabled={!onRunAutoFix}
                  className="flex items-center gap-1 px-2.5 py-0.5 rounded bg-cyan-600 hover:bg-cyan-500 text-white text-[10px] font-semibold disabled:opacity-40"
                >
                  <Play className="w-3 h-3" /> Run Auto-Fix Loop
                </button>
              )}
            </div>
          </div>

          {/* Split Body: Left 58% Terminal Stream | Right 42% Live Diagnostics & Checkpoints */}
          <div className="flex-1 min-h-0 flex">
            <div
              ref={terminalRef}
              data-testid="cybeni-autofix-terminal"
              className="w-[58%] border-r border-slate-800 bg-slate-950 overflow-y-auto px-2.5 py-1.5 font-mono text-[10.5px] space-y-0.5"
            >
              {terminalLogs.length === 0 ? (
                <div className="text-slate-500">
                  Ready. Click <span className="text-cyan-300">Run Auto-Fix Loop</span> to run deterministic + symbol graph + runtime checks and patch errors iteratively with reversible checkpoints.
                </div>
              ) : (
                terminalLogs.map((entry, idx) => {
                  const row = classifyTerminalLine(entry);
                  const ts = formatTimestamp(row.at);
                  return (
                    <div key={idx} className={`leading-relaxed break-words ${row.cls}`}>
                      {ts && <span className="text-slate-600 mr-1.5">[{ts}]</span>}
                      <span>{row.text}</span>
                    </div>
                  );
                })
              )}
            </div>

            <div className="w-[42%] flex flex-col min-h-0 bg-slate-950/80">
              <div className="flex-1 min-h-0 overflow-y-auto px-2 py-1 space-y-1">
                {autoFixSuggestions.length > 0 && (
                  <div data-testid="cybeni-autofix-suggestions" className="space-y-1 pb-1">
                    <div className="text-[9.5px] uppercase tracking-wider text-amber-400/90 font-semibold px-0.5">
                      Suggestions — not applied ({autoFixSuggestions.length})
                    </div>
                    {autoFixSuggestions.map(s => (
                      <div
                        key={s.id}
                        data-testid="cybeni-autofix-suggestion"
                        data-suggestion-id={s.id}
                        className="p-1.5 rounded border border-amber-700/50 bg-amber-950/20 space-y-1"
                      >
                        <div className="flex items-center gap-1.5 text-[10px]">
                          <span className="font-mono text-cyan-300 truncate">{s.path}{s.line ? `:${s.line}` : ''}</span>
                          {s.code && (
                            <span className="ml-auto px-1 rounded bg-slate-950 text-slate-400 border border-slate-800 text-[9px] shrink-0">{s.code}</span>
                          )}
                        </div>
                        <div className="text-[10.5px] text-slate-100 leading-snug">{s.title}</div>
                        <div className="text-[10px] text-amber-200/90 leading-snug">{s.reason}</div>
                        <div className="flex items-center gap-1.5">
                          <button
                            data-testid="cybeni-suggestion-apply"
                            onClick={() => onApplySuggestion?.(s)}
                            disabled={!onApplySuggestion || isRunningAutoFix}
                            className="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-700/40 border border-amber-500/50 text-amber-100 hover:bg-amber-700/60 disabled:opacity-40"
                            title="Apply this change to the project (a checkpoint is saved first), then re-run every check"
                          >
                            Apply suggestion
                          </button>
                          <button
                            onClick={() => onJumpToDiagnostic?.({ path: s.path, line: s.line, column: 1 })}
                            className="px-2 py-0.5 rounded text-[10px] border border-slate-700 text-slate-300 hover:text-white"
                          >
                            Show
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                <div className="text-[9.5px] uppercase tracking-wider text-slate-500 font-semibold px-0.5">
                  Diagnostics ({diagnostics?.length || 0})
                </div>
                {(!diagnostics || diagnostics.length === 0) ? (
                  <div className="text-[10.5px] text-emerald-400/90 flex items-center gap-1 px-0.5 py-1">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>No active diagnostics.</span>
                  </div>
                ) : (
                  diagnostics.map((diag, idx) => {
                    const isWarn = diag.severity === 'warning' || diag.severity === 'warn' || diag.severity === 'info';
                    return (
                      <button
                        key={diag.id || `${diag.path}:${diag.line}:${idx}`}
                        data-testid="cybeni-diag-item"
                        onClick={() => onJumpToDiagnostic?.(diag)}
                        className="w-full text-left p-1.5 rounded border border-slate-800 bg-slate-900/60 hover:bg-slate-900 hover:border-cyan-500/50 transition-colors space-y-0.5"
                        title={diag.suggestion || diag.message}
                      >
                        <div className="flex items-center gap-1.5 text-[10px]">
                          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${isWarn ? 'bg-amber-400' : 'bg-rose-400'}`} />
                          <span className="font-mono text-cyan-300 truncate">
                            {diag.path || 'workspace'}{diag.line ? `:${diag.line}` : ''}
                          </span>
                          {diag.code && (
                            <span className="ml-auto px-1 rounded bg-slate-950 text-slate-400 border border-slate-800 text-[9px] shrink-0">
                              {diag.code}
                            </span>
                          )}
                        </div>
                        <div className="text-[10.5px] text-slate-200 line-clamp-2 leading-snug">
                          {diag.message}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>

              {autoFixCheckpoints.length > 0 && (
                <div className="px-2 py-1 border-t border-slate-800 bg-slate-900/50 shrink-0">
                  <div className="text-[9px] uppercase tracking-wider text-slate-500 font-semibold mb-1">
                    Checkpoints
                  </div>
                  <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
                    {autoFixCheckpoints.map(cp => {
                      const isBase = cp.round === 0 || cp.id === 'cp_0';
                      const engineTag = !isBase && cp.engine
                        ? (String(cp.engine).toLowerCase().includes('ai') ? 'AI' : 'Det')
                        : null;
                      const resolved = typeof cp.resolvedCount === 'number'
                        ? cp.resolvedCount
                        : (typeof cp.prevErrorCount === 'number' && typeof cp.errorCount === 'number'
                          ? Math.max(0, cp.prevErrorCount - cp.errorCount)
                          : 0);
                      return (
                        <button
                          key={cp.id}
                          onClick={() => onInspectCheckpoint?.(cp.id)}
                          className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[9.5px] border border-slate-700 bg-slate-950 text-purple-200 hover:border-cyan-400 shrink-0"
                          title={cp.summary || cp.label}
                        >
                          <GitCommit className="w-2.5 h-2.5 text-purple-400" />
                          <span>{isBase ? 'Base' : `R${cp.round}`}</span>
                          {engineTag && (
                            <span className="px-1 rounded text-[8.5px] bg-slate-800 text-cyan-300 border border-slate-700">
                              {engineTag}
                            </span>
                          )}
                          {resolved > 0 && <span className="text-emerald-300">-{resolved}</span>}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
