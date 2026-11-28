import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Editor from '@monaco-editor/react';
import {
  FileCode, FilePlus, Trash2, Pencil, X, Save, Folder, GitCompare, RotateCcw, ImagePlus, FileImage,
  Search, Check, Columns2, AlignJustify, ArrowUpRight, AlertCircle, AlertTriangle, Code2, Layers,
} from 'lucide-react';
import { computeLineDiff } from '../../../services/cybeni/offlineShims.js';
import {
  searchSymbols,
  getFileOutline,
  goToDefinition,
  findReferences,
  identifierAtPosition,
  isKeyword,
} from '../../../services/cybeni/symbolIndex.js';

const LANGUAGES = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', ts: 'typescript', tsx: 'typescript',
  css: 'css', html: 'html', json: 'json', md: 'markdown', svg: 'xml',
  c: 'c', h: 'cpp', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hxx: 'cpp',
  cs: 'csharp', csx: 'csharp', csproj: 'xml', sln: 'plaintext', xaml: 'xml',
  cmake: 'plaintext', ps1: 'powershell', bat: 'bat', cmd: 'bat', sh: 'shell',
};
const languageFor = (path) => LANGUAGES[(path.split('.').pop() || '').toLowerCase()] || 'plaintext';
const isBinaryPreview = (path, content) => (
  /^data:(image|audio|video)\//i.test(String(content || ''))
  || (/\.(svg|png|jpe?g|gif|webp|ico)$/i.test(String(path || '')) && (String(content || '').trim().startsWith('<svg') || String(content || '').trim().startsWith('data:')))
);

const SYMBOL_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'callable', label: 'Fn' },
  { id: 'type', label: 'Type' },
  { id: 'variable', label: 'Var' },
  { id: 'style', label: 'CSS' },
];

const KIND_BADGE_MAP = {
  component: { tag: 'CMP', cls: 'bg-purple-950/80 text-purple-300 border-purple-700/50' },
  function: { tag: 'FN', cls: 'bg-cyan-950/80 text-cyan-300 border-cyan-700/50' },
  fn: { tag: 'FN', cls: 'bg-cyan-950/80 text-cyan-300 border-cyan-700/50' },
  hook: { tag: 'HK', cls: 'bg-cyan-950/80 text-cyan-200 border-cyan-700/50' },
  method: { tag: 'MTH', cls: 'bg-sky-950/80 text-sky-300 border-sky-700/50' },
  class: { tag: 'CLS', cls: 'bg-amber-950/80 text-amber-300 border-amber-700/50' },
  struct: { tag: 'STR', cls: 'bg-amber-950/80 text-amber-200 border-amber-700/50' },
  interface: { tag: 'INT', cls: 'bg-indigo-950/80 text-indigo-300 border-indigo-700/50' },
  type: { tag: 'TYP', cls: 'bg-indigo-950/80 text-indigo-300 border-indigo-700/50' },
  enum: { tag: 'ENM', cls: 'bg-indigo-950/80 text-indigo-200 border-indigo-700/50' },
  variable: { tag: 'VAR', cls: 'bg-slate-800 text-slate-300 border-slate-600/60' },
  const: { tag: 'VAR', cls: 'bg-slate-800 text-slate-300 border-slate-600/60' },
  property: { tag: 'PROP', cls: 'bg-slate-800 text-teal-300 border-slate-600/60' },
  macro: { tag: 'MAC', cls: 'bg-amber-950/80 text-amber-300 border-amber-700/50' },
  record: { tag: 'REC', cls: 'bg-indigo-950/80 text-indigo-300 border-indigo-700/50' },
  namespace: { tag: 'NS', cls: 'bg-indigo-950/80 text-indigo-200 border-indigo-700/50' },
  css: { tag: 'CSS', cls: 'bg-emerald-950/80 text-emerald-300 border-emerald-700/50' },
  style: { tag: 'CSS', cls: 'bg-emerald-950/80 text-emerald-300 border-emerald-700/50' },
  rule: { tag: 'CSS', cls: 'bg-emerald-950/80 text-emerald-300 border-emerald-700/50' },
  'html-id': { tag: 'CSS', cls: 'bg-emerald-950/80 text-emerald-300 border-emerald-700/50' },
};

const REF_KIND_CLS = {
  DEF: 'bg-purple-950/80 text-purple-300 border-purple-700/50',
  IMP: 'bg-cyan-950/80 text-cyan-300 border-cyan-700/50',
  EXP: 'bg-indigo-950/80 text-indigo-300 border-indigo-700/50',
  CALL: 'bg-emerald-950/80 text-emerald-300 border-emerald-700/50',
  JSX: 'bg-amber-950/80 text-amber-300 border-amber-700/50',
  REF: 'bg-slate-800 text-slate-300 border-slate-700',
};

const REF_KIND_TAG = {
  definition: 'DEF',
  def: 'DEF',
  import: 'IMP',
  imp: 'IMP',
  export: 'EXP',
  exp: 'EXP',
  call: 'CALL',
  jsx: 'JSX',
  reference: 'REF',
  ref: 'REF',
};

function kindBadge(kind) {
  const key = String(kind || '').toLowerCase();
  if (key.startsWith('css-')) return KIND_BADGE_MAP.css;
  return KIND_BADGE_MAP[key] || { tag: 'DEF', cls: 'bg-slate-800 text-slate-300 border-slate-600/60' };
}

function engineShort(engine) {
  const raw = String(engine || '').toLowerCase();
  if (!raw) return 'Det';
  if (raw.includes('dsp')) return 'DSP';
  if (raw.includes('det') || raw.includes('offline') || raw.includes('rule')) return 'Det';
  if (raw.includes('ai') || raw.includes('llm') || raw.includes('model')) return 'AI';
  return String(engine).slice(0, 4);
}

function buildSideBySidePairs(diffLines = []) {
  const pairs = [];
  let i = 0;
  while (i < diffLines.length) {
    const cur = diffLines[i];
    if (cur.type === 'same') {
      pairs.push({ left: cur, right: cur });
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < diffLines.length && diffLines[i].type === 'del') {
      dels.push(diffLines[i]);
      i++;
    }
    while (i < diffLines.length && diffLines[i].type === 'add') {
      adds.push(diffLines[i]);
      i++;
    }
    const len = Math.max(dels.length, adds.length);
    for (let k = 0; k < len; k++) {
      pairs.push({ left: dels[k] || null, right: adds[k] || null });
    }
  }
  return pairs;
}

function fileContentFromCollection(collection, path) {
  if (!collection || !path) return null;
  if (Array.isArray(collection)) {
    const found = collection.find(f => f.path === path);
    return found ? found.content : null;
  }
  if (typeof collection === 'object' && Object.prototype.hasOwnProperty.call(collection, path)) {
    return collection[path];
  }
  return null;
}

export default function CodePane({
  files,
  openTabs,
  activePath,
  drafts,
  changedPaths,
  checkpointFiles = null,
  onOpen,
  onClose,
  onChange,
  onSave,
  onNewFile,
  onDeleteFile,
  onRenameFile,
  onRevertFile,
  onUploadAsset,
  // Pillar 5 props
  projectSlug = '',
  workspaceIndex = null,
  diagnostics = [],
  jumpTarget = null,
  onJumpToLocation = null,
  checkpoints = [],
  activeCheckpointId = null,
  inspectCheckpointNonce = 0,
  onSelectCheckpoint = null,
  onAcceptCheckpoint = null,
  onRevertCheckpoint = null,
  onAcceptFileDiff = null,
}) {
  const [diffPref, setDiffPref] = useState({ slug: null, cpKey: null, nonce: 0, open: false });
  const [diffLayout, setDiffLayout] = useState('unified'); // 'unified' | 'split'
  const [sidebarTab, setSidebarTab] = useState('files'); // 'files' | 'symbols'
  const [symbolQuery, setSymbolQuery] = useState('');
  const [symbolKind, setSymbolKind] = useState('all');
  const [refsDrawerState, setRefsDrawerState] = useState(null); // { projectSlug, symbolName, originPath, hits, definitions }
  const [navNote, setNavNote] = useState('');
  const [localCpId, setLocalCpId] = useState(null);
  const [editorReadyTick, setEditorReadyTick] = useState(0);

  const refsDrawer = refsDrawerState && refsDrawerState.projectSlug === projectSlug ? refsDrawerState : null;
  const setRefsDrawer = useCallback((next) => {
    setRefsDrawerState(next ? { ...next, projectSlug } : null);
  }, [projectSlug]);

  const assetInputRef = useRef(null);
  const editorRef = useRef(null);
  const monacoRef = useRef(null);
  const actionDisposablesRef = useRef([]);
  const decorationsRef = useRef([]);
  const highlightTimerRef = useRef(null);
  const navTimerRef = useRef(null);
  const actionsRef = useRef({});
  const lastJumpNonceRef = useRef(null);

  const disposeEditorActions = useCallback(() => {
    for (const d of actionDisposablesRef.current) {
      try { d?.dispose?.(); } catch { /* ignore */ }
    }
    actionDisposablesRef.current = [];
  }, []);

  const showNavNote = useCallback((msg) => {
    setNavNote(msg);
    clearTimeout(navTimerRef.current);
    navTimerRef.current = setTimeout(() => setNavNote(''), 2600);
  }, []);

  useEffect(() => () => {
    clearTimeout(highlightTimerRef.current);
    clearTimeout(navTimerRef.current);
    disposeEditorActions();
    try {
      const model = editorRef.current?.getModel?.();
      if (model && !model.isDisposed?.() && monacoRef.current?.editor?.setModelMarkers) {
        monacoRef.current.editor.setModelMarkers(model, 'cybeni-diagnostics', []);
      }
    } catch { /* ignore disposed editor */ }
    editorRef.current = null;
    monacoRef.current = null;
  }, [disposeEditorActions]);

  const tree = useMemo(() => {
    const rows = [];
    const seen = new Set();
    for (const f of files) {
      const parts = f.path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        if (!seen.has(dir)) {
          seen.add(dir);
          rows.push({ type: 'dir', path: dir, name: parts[i - 1], depth: i - 1 });
        }
      }
      rows.push({ type: 'file', path: f.path, name: parts[parts.length - 1], depth: parts.length - 1 });
    }
    return rows;
  }, [files]);

  const diagCountsByPath = useMemo(() => {
    const map = new Map();
    for (const d of diagnostics || []) {
      const p = d?.path;
      if (!p) continue;
      const cur = map.get(p) || { errors: 0, warnings: 0 };
      if (d.severity === 'warning' || d.severity === 'warn' || d.severity === 'info') {
        cur.warnings += 1;
      } else {
        cur.errors += 1;
      }
      map.set(p, cur);
    }
    return map;
  }, [diagnostics]);

  const totalErrorCount = useMemo(
    () => (diagnostics || []).filter(d => d?.severity !== 'warning' && d?.severity !== 'warn' && d?.severity !== 'info').length,
    [diagnostics]
  );

  const activeFile = files.find(f => f.path === activePath);
  const value = activePath in drafts ? drafts[activePath] : activeFile?.content ?? '';
  const binaryAsset = Boolean(activePath && isBinaryPreview(activePath, value));

  const isControlledCp = typeof onSelectCheckpoint === 'function';
  const resolvedCpId = isControlledCp ? activeCheckpointId : localCpId;
  const selectedCp = useMemo(
    () => checkpoints.find(cp => cp.id === resolvedCpId) || null,
    [checkpoints, resolvedCpId]
  );

  const defaultDiffOpen = Boolean(
    resolvedCpId && (inspectCheckpointNonce > 0 || selectedCp?.changedPaths?.length > 0)
  );
  const diffMode = (
    diffPref.slug === projectSlug
    && diffPref.cpKey === (resolvedCpId ?? null)
    && diffPref.nonce === inspectCheckpointNonce
  )
    ? diffPref.open
    : defaultDiffOpen;

  const setDiffMode = useCallback((next) => {
    setDiffPref(prev => {
      const curKey = resolvedCpId ?? null;
      const curOpen = (
        prev.slug === projectSlug
        && prev.cpKey === curKey
        && prev.nonce === inspectCheckpointNonce
      )
        ? prev.open
        : Boolean(curKey && (inspectCheckpointNonce > 0 || selectedCp?.changedPaths?.length > 0));
      const nextOpen = typeof next === 'function' ? next(curOpen) : Boolean(next);
      return { slug: projectSlug, cpKey: curKey, nonce: inspectCheckpointNonce, open: nextOpen };
    });
  }, [projectSlug, resolvedCpId, inspectCheckpointNonce, selectedCp]);

  const hasBaseline = Boolean(activePath && checkpointFiles && Object.prototype.hasOwnProperty.call(checkpointFiles, activePath));
  const baselineText = hasBaseline ? checkpointFiles[activePath] : '';
  const diffResult = useMemo(() => {
    if (!activePath || !checkpointFiles || (!changedPaths.includes(activePath) && (!hasBaseline || baselineText === value))) {
      return null;
    }
    if (hasBaseline && baselineText === value) return null;
    return computeLineDiff(hasBaseline ? baselineText : '', value);
  }, [activePath, checkpointFiles, changedPaths, hasBaseline, baselineText, value]);

  const checkpointDiffResult = useMemo(() => {
    if (!selectedCp || !activePath) return null;
    if (selectedCp.diffsByPath && selectedCp.diffsByPath[activePath]) {
      return selectedCp.diffsByPath[activePath];
    }
    if (selectedCp.diffs && selectedCp.diffs[activePath]) {
      return selectedCp.diffs[activePath];
    }
    const beforeTxt = fileContentFromCollection(selectedCp.filesBefore, activePath);
    const afterTxt = fileContentFromCollection(selectedCp.files, activePath);
    if (beforeTxt !== null || afterTxt !== null) {
      if ((beforeTxt ?? '') === (afterTxt ?? '')) return null;
      return computeLineDiff(beforeTxt ?? '', afterTxt ?? '');
    }
    return null;
  }, [selectedCp, activePath]);

  const activeDiff = checkpointDiffResult || diffResult;
  const activeDiffLabel = checkpointDiffResult
    ? (selectedCp?.round === 0 || selectedCp?.id === 'cp_0' ? 'Baseline' : selectedCp?.label || `Round ${selectedCp?.round ?? ''}`)
    : 'Pre-run checkpoint';

  const sideBySidePairs = useMemo(
    () => (diffLayout === 'split' && activeDiff?.lines ? buildSideBySidePairs(activeDiff.lines) : []),
    [diffLayout, activeDiff]
  );

  // Symbol search & outline
  const symbolResults = useMemo(() => {
    if (!workspaceIndex) return [];
    try {
      return searchSymbols(workspaceIndex, symbolQuery, {
        kind: symbolKind === 'all' ? undefined : symbolKind,
        limit: 160,
      }) || [];
    } catch {
      return [];
    }
  }, [workspaceIndex, symbolQuery, symbolKind]);

  const fileOutline = useMemo(() => {
    if (!workspaceIndex || !activePath || binaryAsset) return [];
    try {
      return getFileOutline(workspaceIndex, activePath) || [];
    } catch {
      return [];
    }
  }, [workspaceIndex, activePath, binaryAsset]);

  const activeDiagnostics = useMemo(
    () => (diagnostics || []).filter(d => d?.path === activePath),
    [diagnostics, activePath]
  );

  // Jump helper
  const jumpTo = useCallback(({ path, line, column }) => {
    const targetPath = path || activePath;
    if (!targetPath) return;
    setDiffMode(false);
    if (onJumpToLocation) {
      onJumpToLocation({ path: targetPath, line: line || 1, column: column || 1 });
    } else {
      onOpen?.(targetPath);
    }
  }, [activePath, onJumpToLocation, onOpen, setDiffMode]);

  // Apply Monaco highlight + reveal when jumpTarget targets activePath
  const revealAndHighlight = useCallback((editor, monaco, line, column) => {
    if (!editor || !monaco) return;
    const targetLine = Math.max(1, Number(line) || 1);
    const targetCol = Math.max(1, Number(column) || 1);
    try {
      editor.revealLineInCenter(targetLine);
      editor.setPosition({ lineNumber: targetLine, column: targetCol });
      editor.focus();
      decorationsRef.current = editor.deltaDecorations(decorationsRef.current || [], [
        {
          range: new monaco.Range(targetLine, 1, targetLine, 1),
          options: {
            isWholeLine: true,
            className: 'cybeni-jump-highlight',
          },
        },
      ]);
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        try {
          const ed = editorRef.current;
          if (ed && !ed.getModel?.()?.isDisposed?.()) {
            decorationsRef.current = ed.deltaDecorations(decorationsRef.current || [], []);
          }
        } catch {
          /* editor may have been disposed */
        }
      }, 1600);
    } catch {
      /* model might not be ready yet */
    }
  }, []);

  useEffect(() => {
    if (!jumpTarget || jumpTarget.path !== activePath || diffMode || binaryAsset) return;
    if (!editorRef.current || !monacoRef.current) return;
    const key = `${jumpTarget.path}:${jumpTarget.line}:${jumpTarget.column}:${jumpTarget.nonce ?? ''}`;
    if (lastJumpNonceRef.current === key) return;
    lastJumpNonceRef.current = key;
    revealAndHighlight(editorRef.current, monacoRef.current, jumpTarget.line, jumpTarget.column);
  }, [jumpTarget, activePath, diffMode, binaryAsset, editorReadyTick, revealAndHighlight]);

  // Sync diagnostics into Monaco markers
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !activePath) return;
    try {
      const model = editor.getModel();
      if (!model || model.isDisposed?.()) return;
      const markers = activeDiagnostics.map((d) => {
        const line = Math.max(1, Number(d.line) || 1);
        const col = Math.max(1, Number(d.column) || 1);
        const sev = d.severity === 'warning' || d.severity === 'warn'
          ? monaco.MarkerSeverity.Warning
          : d.severity === 'info'
            ? monaco.MarkerSeverity.Info
            : monaco.MarkerSeverity.Error;
        return {
          severity: sev,
          startLineNumber: line,
          startColumn: col,
          endLineNumber: Math.max(line, Number(d.endLine) || line),
          endColumn: Math.max(col + 1, Number(d.endColumn) || col + 12),
          message: d.suggestion ? `${d.message}\nSuggestion: ${d.suggestion}` : String(d.message || 'Diagnostic issue'),
          source: d.source || 'cybeni',
          code: d.code || undefined,
        };
      });
      monaco.editor.setModelMarkers(model, 'cybeni-diagnostics', markers);
    } catch {
      /* ignore disposed editor/model */
    }
  }, [activeDiagnostics, activePath, value, editorReadyTick]);

  // Resolve symbol under cursor (skipping language keywords) or fallback to file outline
  const resolveSymbolAtCursor = useCallback(() => {
    const editor = editorRef.current;
    const pos = editor?.getPosition?.() || { lineNumber: 1, column: 1 };
    let ident = null;
    if (value) {
      try {
        ident = identifierAtPosition(value, pos.lineNumber, pos.column);
      } catch {
        ident = null;
      }
    }
    let symbolName = ident?.name && !isKeyword(ident.name) ? ident.name : '';
    if (!symbolName && fileOutline.length > 0) {
      const exported = fileOutline.find(s => s.exported);
      symbolName = (exported || fileOutline[0]).name;
    }
    return {
      symbolName,
      line: pos.lineNumber,
      column: ident?.startColumn || pos.column,
    };
  }, [value, fileOutline]);

  const openReferencesFor = useCallback((symbolName, originPath = activePath) => {
    if (!workspaceIndex || !symbolName) {
      showNavNote('Place cursor on a symbol first.');
      return;
    }
    try {
      const hits = findReferences(workspaceIndex, symbolName, {
        originPath,
        includeDeclarations: true,
        limit: 120,
      }) || [];
      const defRes = goToDefinition(workspaceIndex, {
        path: originPath,
        line: 1,
        column: 1,
        symbolName,
      });
      const definitions = Array.isArray(defRes) ? defRes : (defRes?.definitions || []);
      setRefsDrawer({
        symbolName,
        originPath,
        hits,
        definitions,
      });
    } catch {
      showNavNote(`Unable to look up references for "${symbolName}".`);
    }
  }, [workspaceIndex, activePath, showNavNote, setRefsDrawer]);

  const handleGoToDefinition = useCallback(() => {
    if (!workspaceIndex || !activePath) {
      showNavNote('Index is not ready yet.');
      return;
    }
    const { symbolName, line, column } = resolveSymbolAtCursor();
    if (!symbolName) {
      showNavNote('No symbol under cursor.');
      return;
    }
    try {
      const res = goToDefinition(workspaceIndex, { path: activePath, line, column, symbolName });
      const defs = Array.isArray(res) ? res : (res?.definitions || []);
      if (defs.length > 0) {
        const target = defs[0];
        jumpTo({ path: target.path, line: target.line, column: target.column });
        if (defs.length > 1) {
          openReferencesFor(symbolName, activePath);
        }
      } else {
        showNavNote(`No definition found for "${symbolName}".`);
      }
    } catch {
      showNavNote(`Could not resolve "${symbolName}".`);
    }
  }, [workspaceIndex, activePath, resolveSymbolAtCursor, jumpTo, openReferencesFor, showNavNote]);

  const handleFindReferences = useCallback(() => {
    const { symbolName } = resolveSymbolAtCursor();
    if (!symbolName) {
      showNavNote('No symbol under cursor.');
      return;
    }
    openReferencesFor(symbolName, activePath);
  }, [resolveSymbolAtCursor, openReferencesFor, activePath, showNavNote]);

  useEffect(() => {
    actionsRef.current = { handleGoToDefinition, handleFindReferences };
  }, [handleGoToDefinition, handleFindReferences]);

  const handleEditorMount = useCallback((editor, monaco) => {
    disposeEditorActions();
    editorRef.current = editor;
    monacoRef.current = monaco;
    setEditorReadyTick(t => t + 1);

    const d1 = editor.addAction({
      id: 'cybeni.gotoDefinition',
      label: 'Cybeni: Go to Definition',
      keybindings: [monaco.KeyCode.F12],
      run: () => actionsRef.current?.handleGoToDefinition?.(),
    });
    const d2 = editor.addAction({
      id: 'cybeni.findReferences',
      label: 'Cybeni: Find All References',
      keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F12],
      run: () => actionsRef.current?.handleFindReferences?.(),
    });
    actionDisposablesRef.current = [d1, d2].filter(Boolean);

    if (jumpTarget && jumpTarget.path === activePath) {
      revealAndHighlight(editor, monaco, jumpTarget.line, jumpTarget.column);
    }
  }, [activePath, jumpTarget, revealAndHighlight, disposeEditorActions]);

  const handleSelectCheckpoint = (cp) => {
    if (!isControlledCp) setLocalCpId(cp.id);
    setDiffPref({
      slug: projectSlug,
      cpKey: cp.id,
      nonce: inspectCheckpointNonce,
      open: Boolean(cp.changedPaths?.length > 0),
    });
    onSelectCheckpoint?.(cp.id);
    if (cp.changedPaths?.length > 0 && !cp.changedPaths.includes(activePath)) {
      onOpen?.(cp.changedPaths[0]);
    }
  };

  const selectedIsBaseline = Boolean(
    selectedCp && (selectedCp.round === 0 || selectedCp.id === 'cp_0' || selectedCp.status === 'baseline')
  );
  const canAcceptSelected = Boolean(
    selectedCp
    && !selectedIsBaseline
    && selectedCp.status !== 'reverted-regression'
    && selectedCp.status !== 'accepted'
    && selectedCp.status !== 'reverted'
    && selectedCp.status !== 'superseded'
  );
  const canRevertSelected = Boolean(
    selectedCp
    && selectedCp.status !== 'reverted'
    && selectedCp.status !== 'reverted-regression'
  );

  const uniqueRefFilesCount = useMemo(() => {
    if (!refsDrawer?.hits) return 0;
    return new Set(refsDrawer.hits.map(h => h.path)).size;
  }, [refsDrawer]);

  return (
    <div className="flex h-full min-h-0 bg-slate-950">
      <style>{`.cybeni-jump-highlight{background:rgba(34,211,238,0.16);border-left:2px solid #22d3ee;}`}</style>

      {/* Left Sidebar: Files | Symbols */}
      <div className="w-56 shrink-0 border-r border-slate-800 bg-slate-900/50 flex flex-col min-h-0">
        <div className="h-8 flex items-center gap-1 px-1.5 border-b border-slate-800 shrink-0">
          <button
            data-testid="cybeni-tab-files"
            onClick={() => setSidebarTab('files')}
            className={`flex items-center gap-1 px-2 py-1 rounded text-[10px] font-semibold uppercase tracking-wider transition-colors ${sidebarTab === 'files' ? 'bg-slate-800 text-white border border-slate-700' : 'text-slate-400 hover:text-slate-200'}`}
          >
            <span>Files</span>
            <span className="text-[9px] px-1 rounded bg-slate-950/80 text-slate-400">{files.length}</span>
            {totalErrorCount > 0 && (
              <span className="text-[9px] px-1 rounded bg-rose-950 text-rose-300 border border-rose-700/50">{totalErrorCount}</span>
            )}
          </button>
          <button
            data-testid="cybeni-tab-symbols"
            onClick={() => setSidebarTab('symbols')}
            className={`flex items-center gap-1 px-2 py-1 rounded text-[10px] font-semibold uppercase tracking-wider transition-colors ${sidebarTab === 'symbols' ? 'bg-slate-800 text-purple-200 border border-purple-700/50' : 'text-slate-400 hover:text-slate-200'}`}
          >
            <span>Symbols</span>
            <span className="text-[9px] px-1 rounded bg-slate-950/80 text-purple-300">
              {workspaceIndex?.stats?.symbolCount || 0}
            </span>
          </button>

          <div className="ml-auto flex items-center gap-1 shrink-0">
            <button onClick={onNewFile} title="New file" className="p-0.5 text-slate-400 hover:text-white">
              <FilePlus className="w-3.5 h-3.5" />
            </button>
            {onUploadAsset && (
              <>
                <button
                  onClick={() => assetInputRef.current?.click()}
                  title="Upload image / SVG / audio asset to assets/"
                  className="p-0.5 text-slate-400 hover:text-cyan-300"
                >
                  <ImagePlus className="w-3.5 h-3.5" />
                </button>
                <input
                  ref={assetInputRef}
                  type="file"
                  multiple
                  accept="image/*,audio/*,.svg,.png,.jpg,.jpeg,.gif,.webp,.mp3,.wav,.ogg"
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files?.length) onUploadAsset(e.target.files);
                    e.target.value = '';
                  }}
                />
              </>
            )}
          </div>
        </div>

        {sidebarTab === 'files' ? (
          <div className="flex-1 overflow-y-auto py-1">
            {tree.map(row => {
              if (row.type === 'dir') {
                return (
                  <div
                    key={`d:${row.path}`}
                    className="flex items-center gap-1 px-2 py-0.5 text-[11px] text-slate-500"
                    style={{ paddingLeft: 8 + row.depth * 10 }}
                  >
                    <Folder className="w-3 h-3 shrink-0" />
                    <span className="truncate">{row.name}</span>
                  </div>
                );
              }
              const counts = diagCountsByPath.get(row.path);
              return (
                <div
                  key={row.path}
                  onClick={() => onOpen(row.path)}
                  className={`group flex items-center gap-1 px-2 py-0.5 text-[11px] cursor-pointer ${row.path === activePath ? 'bg-purple-900/40 text-white' : 'text-slate-300 hover:bg-slate-800/60'}`}
                  style={{ paddingLeft: 8 + row.depth * 10 }}
                >
                  {/\.(png|jpe?g|gif|webp|svg|ico)$/i.test(row.name)
                    ? <FileImage className="w-3 h-3 shrink-0 text-cyan-400" />
                    : <FileCode className="w-3 h-3 shrink-0 text-slate-500" />}
                  <span className="truncate flex-1 min-w-0">{row.name}</span>
                  {counts?.errors > 0 && (
                    <span
                      className="text-[9px] px-1 rounded bg-rose-950/90 border border-rose-700/60 text-rose-300 font-semibold shrink-0"
                      title={`${counts.errors} error(s)`}
                    >
                      {counts.errors}
                    </span>
                  )}
                  {!counts?.errors && counts?.warnings > 0 && (
                    <span
                      className="text-[9px] px-1 rounded bg-amber-950/90 border border-amber-700/60 text-amber-300 font-semibold shrink-0"
                      title={`${counts.warnings} warning(s)`}
                    >
                      {counts.warnings}
                    </span>
                  )}
                  {changedPaths.includes(row.path) && (
                    <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 shrink-0" title="Changed by the last run" />
                  )}
                  {row.path in drafts && <span className="text-amber-300 shrink-0" title="Unsaved">•</span>}
                  <span className="hidden group-hover:flex gap-1 shrink-0">
                    <button onClick={(e) => { e.stopPropagation(); onRenameFile(row.path); }} title="Rename" className="text-slate-500 hover:text-white">
                      <Pencil className="w-3 h-3" />
                    </button>
                    <button onClick={(e) => { e.stopPropagation(); onDeleteFile(row.path); }} title="Delete" className="text-slate-500 hover:text-rose-300">
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </span>
                </div>
              );
            })}
            {!files.length && <div className="px-2 text-[11px] text-slate-500">No files yet.</div>}
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col">
            <div className="p-1.5 border-b border-slate-800/80 space-y-1.5 shrink-0">
              <div className="relative flex items-center">
                <Search className="w-3 h-3 text-slate-500 absolute left-2 pointer-events-none" />
                <input
                  data-testid="cybeni-symbol-search"
                  value={symbolQuery}
                  onChange={(e) => setSymbolQuery(e.target.value)}
                  placeholder="Search symbols…"
                  className="w-full bg-slate-950 border border-slate-700 rounded pl-6 pr-6 py-1 text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-purple-500"
                />
                {symbolQuery && (
                  <button
                    onClick={() => setSymbolQuery('')}
                    className="absolute right-1.5 text-slate-500 hover:text-white"
                    title="Clear search"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-1">
                {SYMBOL_FILTERS.map(f => (
                  <button
                    key={f.id}
                    onClick={() => setSymbolKind(f.id)}
                    className={`px-1.5 py-0.5 rounded text-[9.5px] font-medium border transition-colors ${symbolKind === f.id ? 'border-purple-500/70 bg-purple-950/70 text-purple-200' : 'border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200'}`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex-1 overflow-y-auto py-1">
              {symbolResults.length === 0 ? (
                <div className="px-2.5 py-3 text-[11px] text-slate-500">
                  {workspaceIndex ? 'No matching symbols.' : 'Indexing workspace…'}
                </div>
              ) : (
                symbolResults.map(sym => {
                  const badge = kindBadge(sym.kind);
                  const shortFile = String(sym.path || '').split('/').pop();
                  return (
                    <div
                      key={sym.id || `${sym.path}:${sym.line}:${sym.name}`}
                      data-testid="cybeni-symbol-item"
                      data-symbol-name={sym.name}
                      onClick={() => jumpTo({ path: sym.path, line: sym.line, column: sym.column })}
                      className="group flex items-center gap-1.5 px-2 py-1 text-[11px] cursor-pointer hover:bg-slate-800/60 border-b border-slate-900/60"
                    >
                      <span className={`px-1 py-0 rounded text-[8.5px] font-bold border shrink-0 ${badge.cls}`}>
                        {badge.tag}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-slate-200 font-medium leading-tight">{sym.name}</div>
                        <div className="truncate text-[9.5px] text-slate-500 font-mono leading-tight">
                          {shortFile}:{sym.line}
                        </div>
                      </div>
                      <button
                        data-testid={`cybeni-symbol-refs-${sym.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          openReferencesFor(sym.name, sym.path);
                        }}
                        title={`Find references to ${sym.name}`}
                        className="px-1.5 py-0.5 rounded text-[9px] border border-slate-700 text-slate-400 hover:text-cyan-200 hover:border-cyan-500/60 bg-slate-950 shrink-0"
                      >
                        Refs
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>

      {/* Main Editor Column */}
      <div className="flex-1 min-w-0 flex flex-col min-h-0">
        {/* Tabs + Editor Toolbar */}
        <div className="h-8 flex items-center border-b border-slate-800 bg-slate-900/70 overflow-x-auto shrink-0">
          {openTabs.map(p => (
            <div
              key={p}
              onClick={() => onOpen(p)}
              className={`h-full flex items-center gap-1.5 px-2.5 text-[11px] border-r border-slate-800 cursor-pointer shrink-0 ${p === activePath ? 'bg-slate-950 text-white' : 'text-slate-400 hover:text-slate-200'}`}
            >
              {p.split('/').pop()}{p in drafts ? <span className="text-amber-300">•</span> : null}
              <button onClick={(e) => { e.stopPropagation(); onClose(p); }} className="text-slate-500 hover:text-white">
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
          {activePath && (
            <div className="ml-auto mr-2 flex items-center gap-1.5 shrink-0 pl-2">
              {navNote && (
                <span className="text-[10px] text-amber-300 bg-amber-950/60 border border-amber-700/40 px-1.5 py-0.5 rounded">
                  {navNote}
                </span>
              )}
              {!binaryAsset && (
                <>
                  <button
                    data-testid="cybeni-goto-def"
                    onClick={handleGoToDefinition}
                    title="Go to Definition (F12)"
                    className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border border-slate-700 text-slate-300 hover:text-cyan-200 hover:border-cyan-500/60"
                  >
                    <ArrowUpRight className="w-3 h-3" /> Def
                  </button>
                  <button
                    data-testid="cybeni-find-refs"
                    onClick={handleFindReferences}
                    title="Find All References (Shift+F12)"
                    className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border border-slate-700 text-slate-300 hover:text-purple-200 hover:border-purple-500/60"
                  >
                    <Layers className="w-3 h-3" /> Refs
                  </button>
                </>
              )}
              {activeDiff && !binaryAsset && (
                <button
                  onClick={() => setDiffMode(d => !d)}
                  title="Toggle visual diff against checkpoint"
                  className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border ${diffMode ? 'border-cyan-500/60 bg-cyan-950/60 text-cyan-200' : 'border-slate-700 text-slate-300 hover:text-white'}`}
                >
                  <GitCompare className="w-3 h-3" />
                  <span>Diff</span>
                  <span className="text-emerald-300">+{activeDiff.added}</span>
                  <span className="text-rose-300">-{activeDiff.removed}</span>
                </button>
              )}
              {hasBaseline && baselineText !== value && onRevertFile && (
                <button
                  onClick={() => onRevertFile(activePath)}
                  title="Revert this file to pre-run state"
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border border-amber-600/50 text-amber-200 hover:bg-amber-950/50"
                >
                  <RotateCcw className="w-3 h-3" /> Revert
                </button>
              )}
              <button
                onClick={onSave}
                disabled={!(activePath in drafts)}
                title="Save (Ctrl+S)"
                className="flex items-center gap-1 text-[10px] text-slate-300 hover:text-white disabled:opacity-30"
              >
                <Save className="w-3 h-3" /> Save
              </button>
            </div>
          )}
        </div>

        {/* Checkpoint Timeline Strip */}
        {checkpoints.length > 0 && (
          <div
            data-testid="cybeni-checkpoint-timeline"
            className="px-2 py-1 border-b border-slate-800 bg-slate-900/60 flex items-center gap-2 shrink-0"
          >
            <div className="flex items-center gap-1.5 overflow-x-auto flex-1 min-w-0 py-0.5">
              {checkpoints.map(cp => {
                const isSelected = selectedCp?.id === cp.id;
                const isBaseline = cp.round === 0 || cp.id === 'cp_0' || /baseline/i.test(cp.label || '');
                const label = isBaseline ? 'Baseline' : (cp.label || `Round ${cp.round}`);
                const resolvedCount = typeof cp.resolvedCount === 'number'
                  ? cp.resolvedCount
                  : (typeof cp.prevErrorCount === 'number' && typeof cp.errorCount === 'number'
                    ? Math.max(0, cp.prevErrorCount - cp.errorCount)
                    : 0);
                const remainingCount = typeof cp.remainingCount === 'number'
                  ? cp.remainingCount
                  : (typeof cp.errorCount === 'number' ? cp.errorCount : null);
                const isExitZero = cp.exitCode === 0 || remainingCount === 0;
                const deltaCls = resolvedCount > 0 || isExitZero
                  ? 'text-emerald-300 bg-emerald-950/70 border-emerald-700/40'
                  : 'text-amber-300 bg-amber-950/70 border-amber-700/40';
                return (
                  <button
                    key={cp.id}
                    data-testid={`cybeni-cp-${cp.id}`}
                    onClick={() => handleSelectCheckpoint(cp)}
                    className={`flex items-center gap-1 px-2 py-0.5 rounded text-[10px] border shrink-0 transition-colors ${isSelected ? 'border-cyan-400 bg-cyan-950/60 text-white' : 'border-slate-700/80 bg-slate-950/80 text-slate-300 hover:border-slate-500'}`}
                    title={cp.summary || label}
                  >
                    <span className="font-semibold">{label}</span>
                    {cp.engine && !isBaseline && (
                      <span className="px-1 rounded text-[9px] bg-slate-800 text-purple-300 border border-slate-700">
                        {engineShort(cp.engine)}
                      </span>
                    )}
                    {resolvedCount > 0 ? (
                      <span className={`px-1 rounded text-[9px] border ${deltaCls}`}>-{resolvedCount} err</span>
                    ) : isExitZero ? (
                      <span className={`px-1 rounded text-[9px] border ${deltaCls}`}>Exit 0</span>
                    ) : remainingCount !== null ? (
                      <span className={`px-1 rounded text-[9px] border ${deltaCls}`}>{remainingCount} err</span>
                    ) : null}
                    {cp.status === 'reverted-regression' && (
                      <span className="px-1 rounded text-[9px] bg-rose-950/80 text-rose-300 border border-rose-700/50">regressed</span>
                    )}
                    {cp.status === 'accepted' && (
                      <span className="px-1 rounded text-[9px] bg-emerald-950/80 text-emerald-300 border border-emerald-700/50">accepted</span>
                    )}
                    {cp.status === 'reverted' && (
                      <span className="px-1 rounded text-[9px] bg-slate-800 text-slate-400 border border-slate-700">reverted</span>
                    )}
                    {cp.status === 'superseded' && (
                      <span className="px-1 rounded text-[9px] bg-slate-800 text-slate-400 border border-slate-700" title="A later change you accepted builds on this round">superseded</span>
                    )}
                    {cp.status === 'applied' && cp.verified === false && (
                      <span
                        data-testid="cybeni-checkpoint-unverified"
                        className="px-1 rounded text-[9px] bg-amber-950/80 text-amber-300 border border-amber-700/50"
                        title="Not verified by acceptance tests and not saved. Accept Fix saves it; Revert discards it."
                      >
                        unverified · not saved
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            {selectedCp && (
              <div className="flex items-center gap-1.5 shrink-0">
                {onAcceptCheckpoint && canAcceptSelected && (
                  <button
                    data-testid="cybeni-cp-accept"
                    onClick={() => onAcceptCheckpoint(selectedCp.id)}
                    className="flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-700/40 border border-emerald-500/50 text-emerald-200 hover:bg-emerald-700/60"
                  >
                    <Check className="w-3 h-3" /> Accept Fix
                  </button>
                )}
                {onRevertCheckpoint && canRevertSelected && (
                  <button
                    data-testid="cybeni-cp-revert"
                    onClick={() => onRevertCheckpoint(selectedCp.id)}
                    className="flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-950/60 border border-amber-600/50 text-amber-200 hover:bg-amber-900/60"
                  >
                    <RotateCcw className="w-3 h-3" /> Revert Checkpoint
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* File Outline Bar */}
        {activePath && !binaryAsset && (fileOutline.length > 0 || activeDiagnostics.length > 0) && (
          <div className="px-2 py-1 border-b border-slate-800/80 bg-slate-950/80 flex items-center gap-1.5 overflow-x-auto shrink-0">
            <span className="text-[9.5px] uppercase tracking-wider text-slate-500 font-semibold shrink-0">Outline</span>
            <div className="flex items-center gap-1 overflow-x-auto flex-1 min-w-0">
              {fileOutline.slice(0, 24).map(sym => {
                const badge = kindBadge(sym.kind);
                return (
                  <button
                    key={sym.id || `${sym.line}:${sym.name}`}
                    onClick={() => jumpTo({ path: activePath, line: sym.line, column: sym.column })}
                    className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] bg-slate-900 border border-slate-800 hover:border-purple-500/50 text-slate-300 hover:text-white shrink-0"
                    title={`${sym.kind} ${sym.name} (line ${sym.line})`}
                  >
                    <span className={`px-1 rounded text-[8px] font-bold border ${badge.cls}`}>{badge.tag}</span>
                    <span>{sym.name}</span>
                  </button>
                );
              })}
            </div>
            {activeDiagnostics.length > 0 && (
              <button
                onClick={() => {
                  const first = activeDiagnostics[0];
                  jumpTo({ path: activePath, line: first.line || 1, column: first.column || 1 });
                }}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] bg-rose-950/60 border border-rose-700/50 text-rose-200 hover:bg-rose-950 shrink-0"
                title={activeDiagnostics[0]?.message}
              >
                <AlertCircle className="w-3 h-3" />
                <span>{activeDiagnostics.length} issue{activeDiagnostics.length === 1 ? '' : 's'}</span>
              </button>
            )}
          </div>
        )}

        {/* Editor / Binary Preview / Visual Inline Diff */}
        <div
          className="flex-1 min-h-0 flex flex-col"
          onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); onSave(); } }}
        >
          {activePath ? (
            binaryAsset ? (
              <div className="h-full overflow-auto p-6 flex flex-col items-center justify-center gap-4 bg-slate-950">
                {/^data:audio\//i.test(value) ? (
                  <audio controls src={value} className="max-w-md w-full" />
                ) : /^data:video\//i.test(value) ? (
                  <video controls src={value} className="max-w-full max-h-80 rounded-lg border border-slate-800" />
                ) : (
                  <div className="p-4 rounded-xl border border-slate-800 bg-[repeating-conic-gradient(#1e293b_0%_25%,#0f172a_0%_50%)] bg-[length:20px_20px]">
                    <img
                      src={value.trim().startsWith('<svg') ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(value)}` : value}
                      alt={activePath}
                      className="max-w-full max-h-72 object-contain"
                    />
                  </div>
                )}
                <div className="text-center space-y-1">
                  <div className="text-[12px] font-semibold text-slate-200">{activePath}</div>
                  <div className="text-[11px] font-mono text-cyan-300 bg-slate-900 border border-slate-800 px-3 py-1 rounded">
                    import asset from './{activePath}';
                  </div>
                </div>
              </div>
            ) : diffMode ? (
              <div data-testid="cybeni-inline-diff" className="flex-1 min-h-0 flex flex-col bg-slate-950">
                {/* Inline Diff Header */}
                <div className="px-3 py-1.5 border-b border-slate-800 bg-slate-900/70 flex flex-wrap items-center gap-2 shrink-0 text-[10.5px]">
                  <span className="font-mono text-slate-200 font-semibold">{activePath}</span>
                  {activeDiff && (
                    <span className="flex items-center gap-1 font-mono">
                      <span className="text-emerald-300">+{activeDiff.added}</span>
                      <span className="text-rose-300">-{activeDiff.removed}</span>
                    </span>
                  )}
                  <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-cyan-300 text-[10px]">
                    {activeDiffLabel}
                  </span>

                  {selectedCp?.changedPaths?.length > 0 && (
                    <div className="flex items-center gap-1 overflow-x-auto">
                      {selectedCp.changedPaths.map(cpPath => (
                        <button
                          key={cpPath}
                          onClick={() => onOpen?.(cpPath)}
                          className={`px-1.5 py-0.5 rounded text-[10px] font-mono border ${cpPath === activePath ? 'border-purple-500/70 bg-purple-950/60 text-purple-200' : 'border-slate-700 text-slate-400 hover:text-white'}`}
                        >
                          {cpPath.split('/').pop()}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="ml-auto flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => setDiffLayout(l => (l === 'unified' ? 'split' : 'unified'))}
                      className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-slate-700 text-slate-300 hover:text-white text-[10px]"
                      title="Switch between Unified and Side-by-Side diff"
                    >
                      {diffLayout === 'unified' ? <Columns2 className="w-3 h-3" /> : <AlignJustify className="w-3 h-3" />}
                      {diffLayout === 'unified' ? 'Side-by-Side' : 'Unified'}
                    </button>
                    {onAcceptFileDiff && (
                      <button
                        onClick={() => onAcceptFileDiff(activePath)}
                        className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-emerald-600/50 bg-emerald-950/50 text-emerald-200 hover:bg-emerald-900/60 text-[10px]"
                      >
                        <Check className="w-3 h-3" /> Accept
                      </button>
                    )}
                    {onRevertFile && hasBaseline && baselineText !== value && (
                      <button
                        onClick={() => onRevertFile(activePath)}
                        className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-amber-600/50 text-amber-200 hover:bg-amber-950/50 text-[10px]"
                      >
                        <RotateCcw className="w-3 h-3" /> Revert File
                      </button>
                    )}
                    <button
                      onClick={() => setDiffMode(false)}
                      className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-slate-700 text-slate-300 hover:text-white text-[10px]"
                    >
                      <Code2 className="w-3 h-3" /> Editor
                    </button>
                  </div>
                </div>

                {/* Diff Rows */}
                <div className="flex-1 overflow-auto font-mono text-[11.5px] leading-5 py-2">
                  {!activeDiff ? (
                    <div className="px-4 py-6 text-slate-500 text-center text-[11.5px]">
                      No differences in <span className="text-slate-300">{activePath}</span> for this checkpoint.
                    </div>
                  ) : diffLayout === 'split' ? (
                    <div className="min-w-[640px]">
                      {sideBySidePairs.map((pair, idx) => (
                        <div key={idx} className="grid grid-cols-2 border-b border-slate-900/50">
                          <div className={`flex px-2 whitespace-pre-wrap break-all border-r border-slate-800 ${pair.left?.type === 'del' ? 'bg-rose-950/45 text-rose-200' : 'text-slate-400'}`}>
                            <button
                              type="button"
                              onClick={() => pair.left?.oldLineNo && jumpTo({ path: activePath, line: pair.left.oldLineNo, column: 1 })}
                              className="w-8 shrink-0 text-right pr-2 text-slate-600 hover:text-cyan-300 select-none"
                              title="Jump to line in Monaco"
                            >
                              {pair.left?.oldLineNo ?? ''}
                            </button>
                            <span className="w-3 shrink-0 select-none">{pair.left?.type === 'del' ? '-' : ' '}</span>
                            <span className="flex-1">{pair.left ? (pair.left.line || ' ') : ''}</span>
                          </div>
                          <div className={`flex px-2 whitespace-pre-wrap break-all ${pair.right?.type === 'add' ? 'bg-emerald-950/45 text-emerald-200' : 'text-slate-400'}`}>
                            <button
                              type="button"
                              onClick={() => pair.right?.newLineNo && jumpTo({ path: activePath, line: pair.right.newLineNo, column: 1 })}
                              className="w-8 shrink-0 text-right pr-2 text-slate-600 hover:text-cyan-300 select-none"
                              title="Jump to line in Monaco"
                            >
                              {pair.right?.newLineNo ?? ''}
                            </button>
                            <span className="w-3 shrink-0 select-none">{pair.right?.type === 'add' ? '+' : ' '}</span>
                            <span className="flex-1">{pair.right ? (pair.right.line || ' ') : ''}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    activeDiff.lines.map((row, idx) => (
                      <div
                        key={idx}
                        className={`flex px-3 whitespace-pre-wrap break-all ${row.type === 'add' ? 'bg-emerald-950/45 text-emerald-200' : row.type === 'del' ? 'bg-rose-950/45 text-rose-200' : 'text-slate-400'}`}
                      >
                        <button
                          type="button"
                          onClick={() => row.oldLineNo && jumpTo({ path: activePath, line: row.oldLineNo, column: 1 })}
                          className="w-9 shrink-0 text-right pr-2 text-slate-600 hover:text-cyan-300 select-none"
                          title="Jump to line in Monaco"
                        >
                          {row.oldLineNo ?? ''}
                        </button>
                        <button
                          type="button"
                          onClick={() => row.newLineNo && jumpTo({ path: activePath, line: row.newLineNo, column: 1 })}
                          className="w-9 shrink-0 text-right pr-2 text-slate-600 hover:text-cyan-300 select-none"
                          title="Jump to line in Monaco"
                        >
                          {row.newLineNo ?? ''}
                        </button>
                        <span className="w-4 shrink-0 select-none">{row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' '}</span>
                        <span className="flex-1">{row.line || ' '}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : (
              <div className="flex-1 min-h-0">
                <Editor
                  path={`${projectSlug || 'ws'}/${activePath}`}
                  language={languageFor(activePath)}
                  value={value}
                  theme="vs-dark"
                  onMount={handleEditorMount}
                  onChange={(v) => onChange(activePath, v ?? '')}
                  options={{ fontSize: 12, minimap: { enabled: false }, wordWrap: 'on', scrollBeyondLastLine: false, automaticLayout: true }}
                />
              </div>
            )
          ) : (
            <div className="h-full flex items-center justify-center text-[12px] text-slate-500">Open a file from the tree.</div>
          )}
        </div>

        {/* Collapsible References Drawer */}
        {refsDrawer && (
          <div
            data-testid="cybeni-references-drawer"
            className="h-44 shrink-0 border-t border-slate-800 bg-slate-950 flex flex-col"
          >
            <div className="px-2.5 py-1 border-b border-slate-800 bg-slate-900/70 flex items-center gap-2 text-[10.5px] shrink-0">
              <Layers className="w-3.5 h-3.5 text-purple-300 shrink-0" />
              <span className="text-slate-200 font-semibold truncate">
                References for <span className="text-cyan-300 font-mono">{refsDrawer.symbolName}</span>{' '}
                <span className="text-slate-400 font-normal">
                  ({refsDrawer.hits.length} hits across {uniqueRefFilesCount} files)
                </span>
              </span>
              {refsDrawer.definitions?.length > 0 && (
                <button
                  onClick={() => {
                    const def = refsDrawer.definitions[0];
                    jumpTo({ path: def.path, line: def.line, column: def.column });
                  }}
                  className="ml-auto flex items-center gap-1 px-1.5 py-0.5 rounded border border-cyan-600/50 bg-cyan-950/50 text-cyan-200 hover:bg-cyan-900/50 text-[10px] shrink-0"
                >
                  <ArrowUpRight className="w-3 h-3" /> Go to Def
                </button>
              )}
              <button
                onClick={() => setRefsDrawer(null)}
                className={`${refsDrawer.definitions?.length ? '' : 'ml-auto'} p-0.5 text-slate-400 hover:text-white shrink-0`}
                title="Close References"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto py-1">
              {refsDrawer.hits.length === 0 ? (
                <div className="px-3 py-3 text-[11px] text-slate-500 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                  No references found for {refsDrawer.symbolName}.
                </div>
              ) : (
                refsDrawer.hits.map((hit, idx) => {
                  const rawKind = String(hit.kind || 'REF').toLowerCase();
                  const kind = REF_KIND_TAG[rawKind] || rawKind.toUpperCase();
                  const kindCls = REF_KIND_CLS[kind] || REF_KIND_CLS.REF;
                  return (
                    <button
                      key={`${hit.path}:${hit.line}:${hit.column}:${idx}`}
                      data-testid="cybeni-ref-item"
                      onClick={() => jumpTo({ path: hit.path, line: hit.line, column: hit.column || 1 })}
                      className="w-full text-left px-2.5 py-1 flex items-center gap-2 hover:bg-slate-900/90 border-b border-slate-900/60 text-[11px]"
                    >
                      <span className={`px-1 rounded text-[8.5px] font-bold border shrink-0 ${kindCls}`}>
                        {kind}
                      </span>
                      <span className="text-cyan-300 font-mono text-[10px] shrink-0">
                        {hit.path}:{hit.line}
                      </span>
                      <span className="font-mono text-[10.5px] text-slate-300 truncate flex-1">
                        {hit.preview || ''}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
