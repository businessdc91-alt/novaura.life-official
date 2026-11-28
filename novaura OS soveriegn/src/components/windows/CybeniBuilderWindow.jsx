import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
// Binds @monaco-editor/react to the locally bundled Monaco (offline, no CDN).
import '../../config/monacoConfig.js';
import {
  Code2, Eye, Columns2, Plus, Trash2, Pencil, Download, ChevronDown, Sparkles, GitCommit, Globe, ShoppingBag,
  FileArchive, FileCode2, X, Gauge, Server, AppWindow, Cpu, Wrench, Loader2, Bot,
} from 'lucide-react';
import { db } from '../../database/sovereignDatabase.js';
import { novaHub } from '../../services/novaHubService.js';
import { publishHostedSite } from '../../services/sovereignMesh.js';
import { marketplacePublish } from '../../services/marketplacePublishService.js';
import { runPipeline, phasesFor, TESTS_PATH } from '../../services/cybeni/pipeline.js';
import { buildWorkspaceIndex, auditSymbolGraph } from '../../services/cybeni/symbolIndex.js';
import { applySuggestion, buildCheckpointDiffs, recheckWorkspace, runAutoFixLoop } from '../../services/cybeni/autoFixLoop.js';
import { listCybeniModels, runModel, suggestRoles } from '../../services/cybeni/models.js';
import { createAppAiBridge } from '../../services/cybeni/appAiBridge.js';
import { kernel } from '../../kernel/NovaKernel.js';
import { buildPreview, staticCheck } from '../../services/cybeni/previewBuilder.js';
import { publishPreview, clearPreview, verifyInHiddenFrame, newSessionId, isNoise } from '../../services/cybeni/previewHost.js';
import { normalizeTests } from '../../services/cybeni/testAgent.js';
import { generateFullStackServerFiles, buildNovappManifest } from '../../services/cybeni/fullStackRuntime.js';
import { detectNativeLanguage } from '../../services/cybeni/nativeReference.js';
import { compileNativeProject, buildNativeSourceBundleFiles, base64ToUint8Array } from '../../services/cybeni/nativeCompiler.js';
import { integrateAsApp } from '../../services/forge/forgeService.js';
import {
  TEMPLATES, listProjects, createProject, updateProject, deleteProject, loadProjectFiles, saveProjectFile,
  deleteProjectFile, replaceProjectFiles, createCheckpoint, restoreCheckpoint, buildZip, downloadBytes,
} from '../../services/cybeni/projectStore.js';
import AgentPanel from './cybeni/AgentPanel.jsx';
import PreviewPane from './cybeni/PreviewPane.jsx';
import CodePane from './cybeni/CodePane.jsx';
import CybeniIntegrationsModal from './cybeni/CybeniIntegrationsModal.jsx';
import BenchmarkModal from './cybeni/BenchmarkModal.jsx';
import AgencyWorkspace from './cybeni/agency/AgencyWorkspace.jsx';
import {
  ensureAgencyInitialized,
  getAgencySnapshot,
  subscribeAgency,
  cascadeProjectDeleted,
} from '../../services/agency/agencyStore.js';
import { startAgencyRuntime, stopAgencyRuntime } from '../../services/agency/triAiTriage.js';

const SETTINGS_KEY = 'cybeni_settings';
const DEFAULT_SETTINGS = {
  mode: 'standard',
  roles: { architect: '', developer: '', reviewer: '', designer: '' },
  security: 'hardened',
  quality: 'strict',
  design: '',
  autoVerify: true,
  maxFixRounds: 3,
};
const MAX_RUNS = 25;

export default function CybeniBuilderWindow({ props: windowProps } = {}) {
  const [projects, setProjects] = useState([]);
  const [slug, setSlug] = useState(null);
  const [files, setFiles] = useState([]);
  const [drafts, setDrafts] = useState({});
  const [openTabs, setOpenTabs] = useState([]);
  const [activePath, setActivePath] = useState(null);
  const [view, setView] = useState('split');
  const [lastIdeView, setLastIdeView] = useState('split');
  const [agencyCounts, setAgencyCounts] = useState({ pendingApprovals: 0, runningTasks: 0 });
  const [notice, setNotice] = useState(null);

  const [settings, setSettingsState] = useState(DEFAULT_SETTINGS);
  const [models, setModels] = useState([]);

  const [running, setRunning] = useState(false);
  const [phases, setPhases] = useState([]);
  const [logs, setLogs] = useState([]);
  const [question, setQuestion] = useState(null);
  const [lastResult, setLastResult] = useState(null);
  const [changedPaths, setChangedPaths] = useState([]);
  const [lastCheckpointFiles, setLastCheckpointFiles] = useState(null);
  const [streamingInfo, setStreamingInfo] = useState(null);
  const cancelRef = useRef(false);

  const sessionRef = useRef(newSessionId());
  const frameRef = useRef(null);
  const [previewDoc, setPreviewDoc] = useState(null);
  const [previewBuilding, setPreviewBuilding] = useState(false);
  const [consoleEntries, setConsoleEntries] = useState([]);
  const [staticIssues, setStaticIssues] = useState([]);
  const [inspecting, setInspecting] = useState(false);
  const [pickedElement, setPickedElement] = useState(null);
  const [dbState, setDbState] = useState({ tables: {}, users: [], currentUser: null });
  const [visualIssues, setVisualIssues] = useState([]);
  const [checkReport, setCheckReport] = useState(null);
  const [jumpTarget, setJumpTarget] = useState(null);
  const [autoFixMode, setAutoFixMode] = useState('auto');
  const [autoFixCheckpoints, setAutoFixCheckpoints] = useState([]);
  const [activeCheckpointId, setActiveCheckpointId] = useState(null);
  const [openAutoFixDockNonce, setOpenAutoFixDockNonce] = useState(0);
  const [inspectCheckpointNonce, setInspectCheckpointNonce] = useState(0);
  const [autoFixState, setAutoFixState] = useState({
    running: false,
    exitCode: null,
    roundsRun: 0,
    terminalLogs: [],
    checkpoints: [],
    diagnostics: [],
    summary: '',
    mode: 'auto',
  });
  const autoFixCancelRef = useRef(false);
  const activeSlugRef = useRef(slug);
  const runTokenRef = useRef(null);
  const autoFixTokenRef = useRef(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const liveTimer = useRef(null);
  const indexTimerRef = useRef(null);

  useEffect(() => {
    activeSlugRef.current = slug;
  }, [slug]);

  // ai.chat() in the preview runs on the person's chosen OS model, like an installed app:
  // no companion memory, no cached answers.
  const [aiBridge] = useState(() => createAppAiBridge({
    chat: (messages, opts) => {
      if (!kernel?.ai?.chat) throw new Error('The AI subsystem is not ready yet.');
      return kernel.ai.chat(messages, { ...opts, useRag: false, noCache: true });
    },
  }));

  const [showNewProject, setShowNewProject] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [showLibrary, setShowLibrary] = useState(false);
  const [showBenchmark, setShowBenchmark] = useState(false);

  const project = projects.find(p => p.slug === slug) || null;
  const say = useCallback((text, tone = 'info') => {
    setNotice({ text, tone });
    setTimeout(() => setNotice(n => (n?.text === text ? null : n)), 5000);
  }, []);

  // ── Settings & models ─────────────────────────────────────────────────────

  const setSettings = useCallback((next) => {
    setSettingsState(next);
    db.setSetting(SETTINGS_KEY, next).catch(() => {});
  }, []);

  const rescanModels = useCallback(async () => {
    const list = await listCybeniModels();
    setModels(list);
    return list;
  }, []);

  useEffect(() => {
    (async () => {
      const saved = await db.getSetting(SETTINGS_KEY, null).catch(() => null);
      const merged = { ...DEFAULT_SETTINGS, ...(saved || {}), roles: { ...DEFAULT_SETTINGS.roles, ...(saved?.roles || {}) } };
      const list = await rescanModels();
      const available = new Set(list.map(m => m.key));
      if (Object.values(merged.roles).some(k => !k || !available.has(k))) {
        const suggested = suggestRoles(list);
        for (const role of Object.keys(merged.roles)) {
          if (!merged.roles[role] || !available.has(merged.roles[role])) merged.roles[role] = suggested[role];
        }
      }
      setSettingsState(merged);
    })();
  }, [rescanModels]);

  // ── Projects ──────────────────────────────────────────────────────────────

  const refreshProjects = useCallback(async () => {
    const list = await listProjects();
    setProjects(list);
    return list;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    (async () => {
      let list = await refreshProjects();
      if (!mountedRef.current) return;
      if (!list.length) {
        await createProject('My first app', 'react');
        list = await refreshProjects();
        if (!mountedRef.current) return;
      }
      // Opened from the Forge or a user app with a specific project.
      const wanted = windowProps?.project && list.find(p => p.slug === windowProps.project);
      setSlug(wanted ? wanted.slug : list[0].slug);
    })();
    const session = sessionRef.current;
    const onOpenProject = async (e) => {
      if ((runTokenRef.current && !runTokenRef.current.cancelled) || (autoFixTokenRef.current && !autoFixTokenRef.current.cancelled)) {
        return;
      }
      const list = await refreshProjects();
      if (mountedRef.current && list.some(p => p.slug === e.detail)) setSlug(e.detail);
    };
    window.addEventListener('novaura:cybeni_open_project', onOpenProject);
    return () => {
      mountedRef.current = false;
      cancelRef.current = true;
      autoFixCancelRef.current = true;
      if (runTokenRef.current) runTokenRef.current.cancelled = true;
      if (autoFixTokenRef.current) autoFixTokenRef.current.cancelled = true;
      clearTimeout(liveTimer.current);
      clearTimeout(indexTimerRef.current);
      clearPreview(session);
      window.removeEventListener('novaura:cybeni_open_project', onOpenProject);
    };
  }, [refreshProjects]); // windowProps is read once, on first open

  useEffect(() => {
    let active = true;
    window.__novauraAgencyMountCount = (window.__novauraAgencyMountCount || 0) + 1;
    const syncCounts = (snap) => {
      if (!active || !snap) return;
      const approvals = Array.isArray(snap.approvals) ? snap.approvals : [];
      const tasks = Array.isArray(snap.tasks) ? snap.tasks : [];
      const pendingApprovals = approvals.filter(a => a?.status === 'pending').length;
      const runningTasks = tasks.filter(t => t?.status === 'running' || t?.status === 'qa_verifying').length;
      setAgencyCounts({ pendingApprovals, runningTasks });
    };
    Promise.resolve(ensureAgencyInitialized())
      .then(() => {
        if (!active) return;
        startAgencyRuntime?.();
        return getAgencySnapshot();
      })
      .then(syncCounts)
      .catch(() => {});
    const unsub = subscribeAgency(() => {
      if (!active) return;
      getAgencySnapshot().then(syncCounts).catch(() => {});
    });
    return () => {
      active = false;
      unsub?.();
      window.__novauraAgencyMountCount = Math.max(0, (window.__novauraAgencyMountCount || 1) - 1);
      if (window.__novauraAgencyMountCount === 0) {
        stopAgencyRuntime?.();
      }
    };
  }, []);

  // appId names the project so its @cybeni/backend data stays its own on the shared origin.
  const refreshPreview = useCallback(async (projectFiles, appId) => {
    if (!mountedRef.current || (appId && activeSlugRef.current && activeSlugRef.current !== appId)) return;
    setPreviewBuilding(true);
    setInspecting(false);
    setPickedElement(null);
    setVisualIssues([]);
    try {
      const published = await publishPreview(sessionRef.current, projectFiles, { appId });
      if (!mountedRef.current || (appId && activeSlugRef.current && activeSlugRef.current !== appId)) return;
      setStaticIssues(published.issues);
      setConsoleEntries([]);
      setPreviewDoc({ ...published, key: Date.now() });
    } catch (err) {
      if (mountedRef.current) say(`Preview failed: ${err.message}`, 'bad');
    } finally {
      if (mountedRef.current) setPreviewBuilding(false);
    }
  }, [say]);

  const loadFiles = useCallback(async (projectSlug, { preview = true, clearDrafts = false } = {}) => {
    const seq = ++loadSeqRef.current;
    const list = await loadProjectFiles(projectSlug);
    if (!mountedRef.current || activeSlugRef.current !== projectSlug || seq !== loadSeqRef.current) {
      return list;
    }
    const pathSet = new Set(list.map(f => f.path));
    setFiles(list);
    if (clearDrafts) {
      setDrafts({});
    } else {
      setDrafts(prev => {
        const next = {};
        let changed = false;
        for (const [p, content] of Object.entries(prev)) {
          if (pathSet.has(p)) next[p] = content;
          else changed = true;
        }
        return changed ? next : prev;
      });
    }
    setOpenTabs(prev => {
      const filtered = prev.filter(p => pathSet.has(p));
      return filtered.length === prev.length ? prev : filtered;
    });
    setActivePath(prev => (prev && !pathSet.has(prev) ? (list[0]?.path || null) : prev));
    if (preview) refreshPreview(list, projectSlug);
    return list;
  }, [refreshPreview]);

  useEffect(() => {
    if (!slug) return;
    const targetSlug = slug;
    cancelRef.current = true;
    autoFixCancelRef.current = true;
    if (runTokenRef.current) runTokenRef.current.cancelled = true;
    if (autoFixTokenRef.current) autoFixTokenRef.current.cancelled = true;
    clearTimeout(liveTimer.current);
    setOpenTabs([]);
    setActivePath(null);
    setDrafts({});
    setPhases([]);
    setLastResult(null);
    setChangedPaths([]);
    setLastCheckpointFiles(null);
    setStreamingInfo(null);
    setInspecting(false);
    setPickedElement(null);
    setDbState({ tables: {}, users: [], currentUser: null });
    setVisualIssues([]);
    setCheckReport(null);
    setJumpTarget(null);
    setAutoFixCheckpoints([]);
    setActiveCheckpointId(null);
    setAutoFixState({
      running: false,
      exitCode: null,
      roundsRun: 0,
      terminalLogs: [],
      checkpoints: [],
      diagnostics: [],
      summary: '',
      mode: 'auto',
    });
    loadFiles(targetSlug, { clearDrafts: true }).then(list => {
      if (!mountedRef.current || activeSlugRef.current !== targetSlug) return;
      const first = list.find(f => /App\.(j|t)sx?$/.test(f.path)) || list.find(f => f.path === 'index.html') || list[0];
      if (first) {
        setOpenTabs([first.path]);
        setActivePath(first.path);
      }
    });
  }, [slug, loadFiles]);

  const postToPreview = useCallback((payload) => {
    const win = frameRef.current?.contentWindow;
    if (!win) return;
    const targetOrigin = previewDoc?.origin && previewDoc.origin !== 'null' ? previewDoc.origin : '*';
    win.postMessage(payload, targetOrigin);
  }, [previewDoc]);

  // Preview console + @cybeni/backend DB sync + Visual Audit + Element Inspector + AI bridge
  useEffect(() => {
    const onMessage = async (e) => {
      if (!frameRef.current || e.source !== frameRef.current.contentWindow || !e.data?.__cybeni) return;
      const d = e.data;
      const replyOrigin = e.origin && e.origin !== 'null' ? e.origin : '*';

      if (d.type === 'error') {
        setConsoleEntries(c => [
          ...c.slice(-199),
          {
            level: 'error',
            text: `${d.message}${d.line ? ` (line ${d.line})` : ''}`,
            source: String(d.source || ''),
            stack: String(d.stack || ''),
            line: Number(d.line) || 0,
            column: Number(d.column) || 0,
          },
        ]);
      } else if (d.type === 'console' && !isNoise(d.text)) {
        setConsoleEntries(c => [...c.slice(-199), { level: d.level, text: d.text }]);
      } else if (d.type === 'ready') {
        if (d.empty) setConsoleEntries(c => [...c, { level: 'warn', text: 'The app rendered a blank page.' }]);
        if (Array.isArray(d.visualIssues)) setVisualIssues(d.visualIssues);
        try {
          frameRef.current?.contentWindow?.postMessage({ __cybeniDbAdmin: true, action: 'request-sync' }, replyOrigin);
        } catch { /* ignore */ }
      } else if (d.type === 'visual-audit') {
        if (Array.isArray(d.visualIssues)) setVisualIssues(d.visualIssues);
      } else if (d.type === 'db-sync') {
        setDbState({
          tables: d.tables || {},
          users: Array.isArray(d.users) ? d.users : [],
          currentUser: d.currentUser || null,
        });
      } else if (d.type === 'element-picked') {
        setPickedElement(d.element || null);
        setInspecting(false);
      } else if (d.type === 'inspect-cancelled') {
        setInspecting(false);
      } else if (d.type === 'ai-request' && d.requestId) {
        const target = e.source;
        aiBridge.handle(d, (payload) => {
          try { target?.postMessage(payload, replyOrigin); } catch { /* the preview was replaced */ }
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [aiBridge]);

  // ── Editing ───────────────────────────────────────────────────────────────

  const openFile = (path) => {
    setOpenTabs(t => (t.includes(path) ? t : [...t, path]));
    setActivePath(path);
  };
  const closeTab = (path) => {
    const next = openTabs.filter(p => p !== path);
    setOpenTabs(next);
    if (activePath === path) {
      setActivePath(next[next.length - 1] || null);
    }
  };
  const saveActive = async () => {
    if (!slug || !activePath || !(activePath in drafts)) return;
    const targetPath = activePath;
    const savedContent = drafts[targetPath];
    await saveProjectFile(slug, targetPath, savedContent);
    setDrafts(d => {
      if (!(targetPath in d)) return d;
      const { [targetPath]: _saved, ...rest } = d;
      return rest;
    });
    return loadFiles(slug, { clearDrafts: false });
  };
  const flushDrafts = async () => {
    if (!slug) return;
    const pending = { ...drafts };
    const existingSet = new Set(files.map(f => f.path));
    for (const [path, content] of Object.entries(pending)) {
      if (!existingSet.has(path)) continue;
      await saveProjectFile(slug, path, content);
    }
    setDrafts(d => {
      const next = { ...d };
      for (const path of Object.keys(pending)) {
        if (next[path] === pending[path]) delete next[path];
      }
      return next;
    });
  };
  const newFile = async () => {
    const path = window.prompt('New file path (for example src/components/Card.jsx):');
    if (!path?.trim()) return;
    const cleanPath = path.trim().replace(/^\/+/, '');
    await saveProjectFile(slug, cleanPath, '');
    await loadFiles(slug, { preview: false, clearDrafts: false });
    openFile(cleanPath);
  };
  const removeFile = async (path) => {
    if (!window.confirm(`Delete ${path}?`)) return;
    await deleteProjectFile(slug, path);
    setDrafts(d => {
      if (!(path in d)) return d;
      const { [path]: _drop, ...rest } = d;
      return rest;
    });
    setChangedPaths(cs => cs.filter(p => p !== path));
    closeTab(path);
    await loadFiles(slug, { clearDrafts: false });
  };
  const renameFile = async (path) => {
    const next = window.prompt('Rename to:', path);
    if (!next?.trim() || next.trim() === path) return;
    const cleanNext = next.trim().replace(/^\/+/, '');
    const content = drafts[path] ?? files.find(f => f.path === path)?.content ?? '';
    await saveProjectFile(slug, cleanNext, content);
    await deleteProjectFile(slug, path);
    setDrafts(d => {
      if (!(path in d)) return d;
      const { [path]: _drop, ...rest } = d;
      return rest;
    });
    setChangedPaths(cs => cs.filter(p => p !== path));
    closeTab(path);
    await loadFiles(slug, { clearDrafts: false });
    openFile(cleanNext);
  };

  const revertFile = async (path) => {
    if (!slug || !lastCheckpointFiles || !Object.prototype.hasOwnProperty.call(lastCheckpointFiles, path)) return;
    await saveProjectFile(slug, path, lastCheckpointFiles[path]);
    setDrafts(d => {
      const { [path]: _drop, ...rest } = d;
      return rest;
    });
    setChangedPaths(cs => cs.filter(p => p !== path));
    await loadFiles(slug, { clearDrafts: false });
    say(`Reverted ${path} to pre-run state.`, 'good');
  };

  const uploadAssets = async (fileList) => {
    if (!slug || !fileList?.length) return;
    const added = [];
    for (const file of Array.from(fileList)) {
      const cleanName = String(file.name || 'asset').replace(/[^a-zA-Z0-9._-]+/g, '-');
      const assetPath = `assets/${cleanName}`;
      const content = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => resolve('');
        if (/\.svg$/i.test(cleanName)) reader.readAsText(file);
        else reader.readAsDataURL(file);
      });
      if (!content) continue;
      await saveProjectFile(slug, assetPath, content);
      added.push(assetPath);
    }
    if (added.length) {
      await loadFiles(slug, { clearDrafts: false });
      openFile(added[0]);
      say(`Added ${added.length} asset(s) under assets/. Import with "./${added[0]}" or src="${added[0]}".`, 'good');
    }
  };

  // ── Pipeline ──────────────────────────────────────────────────────────────

  const startRun = async (mode, request, images = []) => {
    if (!slug || running || autoFixState.running) return;
    const runSlug = slug;
    const token = { id: Date.now() + Math.random(), slug: runSlug, cancelled: false };
    runTokenRef.current = token;
    const isStale = () => token.cancelled || !mountedRef.current || activeSlugRef.current !== runSlug || runTokenRef.current !== token;

    await flushDrafts();
    if (isStale()) return;
    const before = await loadProjectFiles(runSlug);
    if (isStale()) return;
    setLastCheckpointFiles(Object.fromEntries(before.map(f => [f.path, f.content])));
    const checkpointId = await createCheckpoint(runSlug, request, before);
    if (isStale()) return;
    setPhases(phasesFor(mode).map(p => ({ ...p, status: 'pending' })));
    setLogs([]);
    setLastResult(null);
    setChangedPaths([]);
    setPickedElement(null);
    setInspecting(false);
    setStreamingInfo(null);
    cancelRef.current = false;
    setRunning(true);

    try {
      const result = await runPipeline({
        request,
        images,
        files: before,
        mode,
        roles: settings.roles,
        design: settings.design,
        security: settings.security,
        quality: settings.quality,
        maxFixRounds: settings.maxFixRounds,
      }, {
        runModel,
        verify: settings.autoVerify ? (snapshot, opts) => verifyInHiddenFrame(snapshot, opts) : undefined,
        compileNative: settings.autoVerify ? (snapshot) => compileNativeProject(runSlug, snapshot, { checkOnly: true }) : undefined,
        onPhase: (id, patch) => {
          if (!isStale()) setPhases(ps => ps.map(p => (p.id === id ? { ...p, ...patch } : p)));
        },
        onStream: (info) => {
          if (!isStale()) setStreamingInfo(info);
        },
        onLog: (text) => {
          if (!isStale()) setLogs(l => [...l.slice(-400), { text, at: Date.now() }]);
        },
        onFiles: (snapshot, changed) => {
          if (isStale()) return;
          setFiles(snapshot);
          setChangedPaths(changed);
          // Watch it come together: refresh the visible preview as files land.
          clearTimeout(liveTimer.current);
          liveTimer.current = setTimeout(() => {
            if (!isStale()) refreshPreview(snapshot, runSlug);
          }, 1200);
        },
        ask: (text) => new Promise(resolve => {
          if (isStale()) { resolve('Stop.'); return; }
          setQuestion({ text, resolve });
        }),
        isCancelled: () => cancelRef.current || token.cancelled || !mountedRef.current || activeSlugRef.current !== runSlug,
      });

      clearTimeout(liveTimer.current);
      if (runTokenRef.current === token) runTokenRef.current = null;
      // Keep the work on the project it belonged to; never write into a newly-switched project.
      if (!token.cancelled || result.files?.length) {
        await replaceProjectFiles(runSlug, result.files);
      }
      const run = {
        id: checkpointId,
        prompt: request.slice(0, 400),
        mode,
        status: result.status,
        approved: result.approved,
        tests: result.testResults ? { passed: result.testResults.filter(r => r.passed).length, total: result.tests.length } : null,
        changed: result.changed,
        summary: (result.summary || result.error || '').slice(0, 1500),
        checkpointId,
        at: Date.now(),
      };
      const updated = await updateProject(runSlug, { runs: [run, ...(project?.runs || [])].slice(0, MAX_RUNS) });
      if (!mountedRef.current) return;
      setProjects(ps => ps.map(p => (p.slug === runSlug ? updated : p)));
      if (activeSlugRef.current !== runSlug) {
        setRunning(false);
        return;
      }
      setLastResult(result);
      setChangedPaths(result.changed);
      if (Array.isArray(result.visualIssues)) setVisualIssues(result.visualIssues);
      setStreamingInfo(null);
      setRunning(false);
      setQuestion(null);
      await loadFiles(runSlug, { clearDrafts: true });
      if (result.status === 'done') say(`Build finished: ${result.changed.length} file(s) changed.`, 'good');
    } catch (err) {
      clearTimeout(liveTimer.current);
      if (runTokenRef.current === token) runTokenRef.current = null;
      if (mountedRef.current && activeSlugRef.current === runSlug) {
        setStreamingInfo(null);
        setRunning(false);
        setQuestion(null);
        await loadFiles(runSlug, { clearDrafts: true }).catch(() => {});
        say(`Build failed: ${err?.message || err}`, 'bad');
      }
    }
  };

  const stopRun = () => {
    cancelRef.current = true;
    if (runTokenRef.current) runTokenRef.current.cancelled = true;
    if (question) {
      question.resolve('Stop.');
      setQuestion(null);
    }
  };

  const answerQuestion = (text) => {
    question?.resolve(text);
    setQuestion(null);
  };

  const previewErrors = consoleEntries.filter(e => e.level === 'error');
  const fixPreviewErrors = () => {
    const list = [...new Set(previewErrors.map(e => e.text))].slice(0, 10);
    startRun('fix', `The preview reported these problems. Fix them:\n${list.map((t, i) => `${i + 1}. ${t}`).join('\n')}`);
  };

  const fixVisualIssues = () => {
    if (!visualIssues.length) return;
    startRun('fix', `Fix these visual layout & DOM rendering issues reported by the preview audit:\n${visualIssues.map((v, i) => `${i + 1}. [${v.kind}] ${v.message}${v.selector ? ` (selector: ${v.selector})` : ''}`).join('\n')}`);
  };

  const toggleInspect = () => {
    const next = !inspecting;
    setInspecting(next);
    postToPreview({ __cybeniInspect: next });
  };

  const applyElementEdit = (element, editPrompt) => {
    const details = [
      `Target element: ${element.selector || element.tag}`,
      element.component ? `React component: <${element.component}>` : '',
      element.fileHint ? `Likely file: ${element.fileHint}` : '',
      element.text ? `Visible text: "${element.text}"` : '',
      element.placeholder ? `Placeholder: "${element.placeholder}"` : '',
      element.classes ? `Current classes: "${element.classes}"` : '',
    ].filter(Boolean).join('\n');
    startRun('quick', `Make this targeted change ONLY to the inspected element below while keeping everything else working:\n\n${details}\n\nRequested change: ${editPrompt}`);
  };

  const handleDbAdmin = (payload) => {
    postToPreview({ __cybeniDbAdmin: true, ...payload });
  };

  const requestDbSync = () => {
    postToPreview({ __cybeniDbAdmin: true, action: 'request-sync' });
  };

  const refreshAudit = () => {
    postToPreview({ __cybeniAudit: true });
  };

  const runProjectChecks = async () => {
    if (!slug) return;
    setCheckReport(r => ({ ...(r || {}), running: true }));
    try {
      await flushDrafts();
      const current = await loadProjectFiles(slug);
      const staticList = staticCheck(current);
      const testsFile = current.find(f => f.path === TESTS_PATH);
      let tests = [];
      if (testsFile) {
        try { tests = normalizeTests(JSON.parse(testsFile.content)); } catch { tests = []; }
      }
      const nativeResult = detectNativeLanguage('', current.map(f => f.path))
        ? await compileNativeProject(slug, current, { checkOnly: true }).catch(err => ({ ok: false, lang: 'native', compiler: 'error', errors: [err.message] }))
        : null;
      const verifyRes = await verifyInHiddenFrame(current, { tests });
      if (Array.isArray(verifyRes.visualIssues)) setVisualIssues(verifyRes.visualIssues);
      setCheckReport({
        running: false,
        staticIssues: staticList,
        nativeResult,
        runtimeErrors: verifyRes.errors || [],
        testResults: verifyRes.tests || [],
        visualIssues: verifyRes.visualIssues || [],
        ranAt: Date.now(),
      });
    } catch (err) {
      setCheckReport({
        running: false,
        staticIssues: [],
        runtimeErrors: [err.message || 'Verification failed.'],
        testResults: [],
        visualIssues: [],
        ranAt: Date.now(),
      });
    }
  };

  const restore = async (checkpointId) => {
    if (!slug || running || autoFixState.running) return;
    if (!window.confirm('Restore the project to how it was before that run? Current files will be replaced (a new checkpoint is saved first).')) return;
    await createCheckpoint(slug, 'Before restoring a checkpoint', await loadProjectFiles(slug));
    await restoreCheckpoint(slug, checkpointId);
    setDrafts({});
    setChangedPaths([]);
    setCheckReport(null);
    setAutoFixCheckpoints([]);
    setActiveCheckpointId(null);
    setAutoFixState(prev => ({ ...prev, exitCode: null, checkpoints: [], diagnostics: [] }));
    await loadFiles(slug, { clearDrafts: true });
    say('Project restored.', 'good');
  };

  // ── Pillar 5: Symbol Index, Diagnostics, Auto-Fix & Checkpoints ───────────

  const effectiveFiles = useMemo(() => {
    if (!drafts || Object.keys(drafts).length === 0) return files;
    return files.map(f => (f.path in drafts ? { ...f, content: drafts[f.path] } : f));
  }, [files, drafts]);

  // Debounce workspace indexing (~250ms) when typing in drafts; update immediately when `files` changes.
  const [indexedFiles, setIndexedFiles] = useState(files);
  const prevFilesForIndexRef = useRef(files);
  useEffect(() => {
    clearTimeout(indexTimerRef.current);
    const hasDrafts = drafts && Object.keys(drafts).length > 0;
    const merged = hasDrafts
      ? files.map(f => (f.path in drafts ? { ...f, content: drafts[f.path] } : f))
      : files;
    if (prevFilesForIndexRef.current !== files || !hasDrafts) {
      prevFilesForIndexRef.current = files;
      setIndexedFiles(merged);
      return;
    }
    indexTimerRef.current = setTimeout(() => {
      setIndexedFiles(merged);
    }, 250);
    return () => clearTimeout(indexTimerRef.current);
  }, [files, drafts]);

  const workspaceIndex = useMemo(() => {
    try {
      return buildWorkspaceIndex(indexedFiles);
    } catch {
      return null;
    }
  }, [indexedFiles]);

  const diagnostics = useMemo(() => {
    const out = [];
    const seen = new Set();
    const parseLoc = (msg) => {
      const m = /\(line\s+(\d+)(?:,\s*column\s+(\d+))?/i.exec(String(msg || ''));
      return { line: Math.max(1, Number(m?.[1]) || 1), column: Math.max(1, Number(m?.[2]) || 1) };
    };
    const parseRuntimeLoc = (text, sourceStr = '', stackStr = '') => {
      const combined = `${sourceStr}\n${stackStr}\n${text}`;
      const cyMatch = /@cy\/([^\s:)]+?(?:\.(?:m?jsx?|tsx?|css|json)))(?:\.(?:cssmod|jsonmod|assetmod)\.js)?(?::(\d+)(?::(\d+))?)?/i.exec(combined);
      if (cyMatch) {
        return {
          path: cyMatch[1].replace(/^\/+/, ''),
          line: Math.max(1, Number(cyMatch[2]) || 1),
          column: Math.max(1, Number(cyMatch[3]) || 1),
        };
      }
      const loc = parseLoc(text);
      return { path: '', line: loc.line, column: loc.column };
    };
    const parseNativeLoc = (text) => {
      const str = String(text || '');
      const gcc = /^([^:\n]+\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|cs)):(\d+)(?::(\d+))?:/i.exec(str);
      if (gcc) {
        return {
          path: gcc[1].replace(/^\/+/, '').replace(/\\/g, '/'),
          line: Math.max(1, Number(gcc[2]) || 1),
          column: Math.max(1, Number(gcc[3]) || 1),
        };
      }
      const ms = /^([^(:\n]+\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|cs))\((\d+)(?:,(\d+))?\):/i.exec(str);
      if (ms) {
        return {
          path: ms[1].replace(/^\/+/, '').replace(/\\/g, '/'),
          line: Math.max(1, Number(ms[2]) || 1),
          column: Math.max(1, Number(ms[3]) || 1),
        };
      }
      const loc = parseLoc(str);
      return { path: '', line: loc.line, column: loc.column };
    };
    const pushDiag = (d) => {
      if (!d || !d.message) return;
      const key = `${d.path || ''}:${d.line || 1}:${d.message}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(d);
    };
    const coveredMissingImports = new Set();
    if (workspaceIndex) {
      try {
        const symDiags = auditSymbolGraph(workspaceIndex) || [];
        for (const sd of symDiags) {
          if ((sd.code === 'CY-SEM-IMPORT' || sd.code === 'unresolved-import') && sd.spec) {
            coveredMissingImports.add(`${sd.path || ''}:${sd.spec}`);
          }
          pushDiag(sd);
        }
      } catch {
        /* ignore symbol audit failures */
      }
    }

    for (let idx = 0; idx < staticIssues.length; idx++) {
      const issue = staticIssues[idx];
      const loc = parseLoc(issue.message);
      if (issue.type === 'missing-import') {
        const specMatch = /"([^"]+)"/.exec(issue.message || '');
        if (specMatch?.[1] && coveredMissingImports.has(`${issue.path || ''}:${specMatch[1]}`)) {
          continue;
        }
      }
      pushDiag({
        id: `static-${idx}-${issue.path || 'ws'}`,
        source: 'static',
        severity: 'error',
        path: issue.path || '',
        line: issue.line || loc.line,
        column: issue.column || loc.column,
        code: issue.type || 'static',
        message: issue.message,
      });
    }

    if (checkReport && !checkReport.running) {
      (checkReport.runtimeErrors || []).forEach((errText, idx) => {
        const loc = parseRuntimeLoc(errText);
        pushDiag({
          id: `check-rt-${idx}`,
          source: 'runtime',
          severity: 'error',
          path: loc.path,
          line: loc.line,
          column: loc.column,
          code: 'runtime',
          message: String(errText),
        });
      });
      if (checkReport.nativeResult && !checkReport.nativeResult.skipped && !checkReport.nativeResult.ok) {
        (checkReport.nativeResult.errors || []).forEach((errText, idx) => {
          const loc = parseNativeLoc(errText);
          pushDiag({
            id: `check-native-${idx}`,
            source: 'native',
            severity: 'error',
            path: loc.path,
            line: loc.line,
            column: loc.column,
            code: checkReport.nativeResult.lang || 'native',
            message: String(errText),
          });
        });
      }
      (checkReport.visualIssues || []).forEach((v, idx) => {
        pushDiag({
          id: `check-vis-${idx}`,
          source: 'visual',
          severity: 'warning',
          path: '',
          line: 1,
          column: 1,
          code: v.kind || 'visual',
          message: v.message,
        });
      });
    }

    for (const d of autoFixState.diagnostics || []) {
      if (d.source === 'static' || d.source === 'symbol' || d.source === 'semantic') continue;
      pushDiag(d);
    }

    for (let idx = 0; idx < previewErrors.length; idx++) {
      const err = previewErrors[idx];
      const loc = parseRuntimeLoc(err.text, err.source, err.stack);
      pushDiag({
        id: `preview-err-${idx}`,
        source: 'runtime',
        severity: 'error',
        path: loc.path,
        line: err.line || loc.line,
        column: err.column || loc.column,
        code: 'runtime',
        message: err.text,
      });
    }

    return out;
  }, [staticIssues, workspaceIndex, checkReport, autoFixState.diagnostics, previewErrors]);

  const diagErrorCount = useMemo(
    () => diagnostics.filter(d => d?.severity !== 'warning' && d?.severity !== 'warn' && d?.severity !== 'info').length,
    [diagnostics]
  );

  const jumpToLocation = useCallback(({ path, line, column } = {}) => {
    setView(v => (v === 'preview' ? 'split' : v));
    if (path) {
      setOpenTabs(t => (t.includes(path) ? t : [...t, path]));
      setActivePath(path);
    }
    setJumpTarget({
      path: path || activePath,
      line: Math.max(1, Number(line) || 1),
      column: Math.max(1, Number(column) || 1),
      nonce: Date.now() + Math.random(),
    });
  }, [activePath]);

  const handleJumpToDiagnostic = useCallback((diag) => {
    if (!diag) return;
    if (!diag.path) return;
    jumpToLocation({ path: diag.path, line: diag.line || 1, column: diag.column || 1 });
  }, [jumpToLocation]);

  const stopAutoFix = useCallback(() => {
    autoFixCancelRef.current = true;
    if (autoFixTokenRef.current) autoFixTokenRef.current.cancelled = true;
  }, []);

  const runAutoFix = async (opts = {}) => {
    if (!slug || running || autoFixState.running) return;
    const runSlug = slug;
    const rawMode = opts?.mode || autoFixMode;
    const chosenMode = rawMode === 'offline' ? 'deterministic' : rawMode;
    const token = { id: Date.now() + Math.random(), slug: runSlug, cancelled: false };
    autoFixTokenRef.current = token;
    autoFixCancelRef.current = false;
    const isStale = () => token.cancelled || !mountedRef.current || activeSlugRef.current !== runSlug || autoFixTokenRef.current !== token;

    setOpenAutoFixDockNonce(n => n + 1);
    setCheckReport(null);
    await flushDrafts();
    if (isStale()) return;
    const before = await loadProjectFiles(runSlug);
    if (isStale()) return;
    setLastCheckpointFiles(Object.fromEntries(before.map(f => [f.path, f.content])));
    await createCheckpoint(runSlug, 'Before Auto-Fix Loop', before);
    if (isStale()) return;

    const testsFile = before.find(f => f.path === TESTS_PATH);
    let tests = [];
    if (testsFile) {
      try { tests = normalizeTests(JSON.parse(testsFile.content)); } catch { tests = []; }
    }

    const streamedLogs = [];
    setAutoFixCheckpoints([]);
    setActiveCheckpointId(null);
    setAutoFixState({
      running: true,
      exitCode: null,
      roundsRun: 0,
      terminalLogs: [],
      checkpoints: [],
      diagnostics: [],
      summary: '',
      mode: chosenMode,
    });

    try {
      const res = await runAutoFixLoop({
        files: before,
        slug: runSlug,
        maxRounds: settings.maxFixRounds || 4,
        roles: settings.roles,
        mode: chosenMode,
        tests,
      }, {
        runModel,
        verify: (snap, o) => verifyInHiddenFrame(snap, o),
        compileNative: (snap) => compileNativeProject(runSlug, snap, { checkOnly: true }),
        onLog: (entry) => {
          if (isStale()) return;
          const normalized = typeof entry === 'string'
            ? { text: entry, at: Date.now() }
            : { ...entry, at: entry?.at || Date.now() };
          streamedLogs.push(normalized);
          if (streamedLogs.length > 300) streamedLogs.shift();
          setAutoFixState(prev => ({
            ...prev,
            terminalLogs: [...streamedLogs],
          }));
        },
        onCheckpoint: (cp) => {
          if (isStale()) return;
          setAutoFixCheckpoints(prev => {
            const idx = prev.findIndex(x => x.id === cp.id);
            return idx >= 0 ? prev.map(x => (x.id === cp.id ? cp : x)) : [...prev, cp];
          });
          setAutoFixState(prev => {
            const idx = prev.checkpoints.findIndex(x => x.id === cp.id);
            const nextCps = idx >= 0 ? prev.checkpoints.map(x => (x.id === cp.id ? cp : x)) : [...prev.checkpoints, cp];
            return { ...prev, checkpoints: nextCps };
          });
        },
        onFiles: (snap, changed) => {
          if (isStale()) return;
          setFiles(snap);
          if (Array.isArray(changed)) setChangedPaths(changed);
        },
        isCancelled: () => autoFixCancelRef.current || token.cancelled || !mountedRef.current || activeSlugRef.current !== runSlug,
      });

      if (autoFixTokenRef.current === token) autoFixTokenRef.current = null;
      if (token.cancelled || !mountedRef.current || activeSlugRef.current !== runSlug) {
        return;
      }

      // I10: res.files is the last verified state. Unverified AI changes stay in their checkpoint
      // (Accept saves them), so nothing unverified is written here.
      const finalFiles = Array.isArray(res.files) ? res.files : before;
      if (res.changedPaths?.length) {
        await replaceProjectFiles(runSlug, finalFiles);
        await createCheckpoint(runSlug, `Auto-Fix (${res.ok ? 'Exit 0' : `Exit ${res.exitCode ?? 1}`})`, finalFiles);
      }
      if (!mountedRef.current || activeSlugRef.current !== runSlug) return;
      setCheckReport(null);
      await loadFiles(runSlug, { clearDrafts: true });
      setChangedPaths(res.changedPaths || []);

      const finalCps = Array.isArray(res.checkpoints) ? res.checkpoints : [];
      setAutoFixCheckpoints(finalCps);
      const appliedCp = [...finalCps].reverse().find(c => c.changedPaths?.length > 0 && c.status !== 'reverted-regression')
        || finalCps[finalCps.length - 1]
        || null;
      setActiveCheckpointId(appliedCp?.id || null);
      if (appliedCp?.changedPaths?.length && !appliedCp.changedPaths.includes(activePath)) {
        openFile(appliedCp.changedPaths[0]);
      }

      const finalLogs = streamedLogs.length > 0
        ? streamedLogs
        : (Array.isArray(res.terminalLogs)
          ? res.terminalLogs.map(t => (typeof t === 'string' ? { text: t, at: Date.now() } : t))
          : []);

      setAutoFixState(prev => ({
        ...prev,
        running: false,
        exitCode: res.exitCode ?? (res.ok ? 0 : 1),
        roundsRun: res.roundsRun ?? 0,
        terminalLogs: finalLogs.length ? finalLogs : prev.terminalLogs,
        checkpoints: finalCps.length ? finalCps : prev.checkpoints,
        diagnostics: Array.isArray(res.savedDiagnostics) ? res.savedDiagnostics : (Array.isArray(res.diagnostics) ? res.diagnostics : []),
        suggestions: Array.isArray(res.suggestions) ? res.suggestions : [],
        status: res.status || null,
        summary: res.summary || '',
        mode: chosenMode,
      }));

      if (res.ok) {
        say(res.summary || `Auto-Fix complete (Exit 0) — resolved ${res.resolvedErrors || 0} issue(s).`, 'good');
      } else {
        say(res.summary || `Auto-Fix finished (Exit ${res.exitCode ?? 1}) — ${res.remainingErrors ?? 0} issue(s) remaining.`, 'warn');
      }
    } catch (err) {
      if (autoFixTokenRef.current === token) autoFixTokenRef.current = null;
      if (!mountedRef.current || activeSlugRef.current !== runSlug) return;
      const wasCancelled = err?.message === 'CANCELLED' || token.cancelled;
      // Reload cleanly from IndexedDB so UI files never diverge from persisted state after partial rounds
      await loadFiles(runSlug, { clearDrafts: true }).catch(() => {});
      if (!mountedRef.current || activeSlugRef.current !== runSlug) return;
      if (wasCancelled) {
        setAutoFixState(prev => ({
          ...prev,
          running: false,
          exitCode: null,
          terminalLogs: [...prev.terminalLogs, { text: '[EXIT] Stopped by user.', level: 'warn', at: Date.now() }],
          summary: 'Stopped by user.',
        }));
        say('Stopped by user.', 'info');
      } else {
        setAutoFixState(prev => ({
          ...prev,
          running: false,
          exitCode: 1,
          terminalLogs: [...prev.terminalLogs, { text: `[EXIT] Auto-Fix failed: ${err.message}`, level: 'error', at: Date.now() }],
          summary: err.message || 'Auto-Fix failed.',
        }));
        say(`Auto-Fix failed: ${err.message}`, 'bad');
      }
    }
  };

  // I10: a suggestion (a fix that may change behavior) is applied only when the user accepts it.
  // It is saved with a checkpoint to undo it, and then every check runs again.
  const applyAutoFixSuggestion = async (suggestion) => {
    if (!slug || !suggestion || running || autoFixState.running) return;
    const runSlug = slug;
    await flushDrafts();
    const current = await loadProjectFiles(runSlug);
    let next;
    try {
      next = applySuggestion(current, suggestion);
    } catch (err) {
      say(err.message, 'warn');
      return;
    }
    await createCheckpoint(runSlug, `Before suggestion: ${suggestion.title}`.slice(0, 120), current);
    await replaceProjectFiles(runSlug, next.files);
    if (!mountedRef.current || activeSlugRef.current !== runSlug) return;
    await loadFiles(runSlug, { clearDrafts: true });
    setChangedPaths(next.changedPaths);
    // Earlier Auto-Fix rounds no longer include this change, so "Accept" on them would drop it:
    // mark them superseded and record the accepted suggestion as its own checkpoint.
    const userCp = {
      id: `cp_user_${Date.now()}`,
      round: (autoFixCheckpoints.reduce((m, c) => Math.max(m, Number(c.round) || 0), 0)) + 1,
      label: 'Your accepted suggestion',
      engine: 'user-accepted',
      status: 'accepted',
      timestamp: new Date().toISOString(),
      changedPaths: next.changedPaths,
      diffs: buildCheckpointDiffs(current, next.files, next.changedPaths),
      filesBefore: current,
      files: next.files,
      summary: suggestion.title,
    };
    const supersede = list => [...list.map(c => (c.status === 'applied' ? { ...c, status: 'superseded' } : c)), userCp];
    setAutoFixCheckpoints(supersede);
    setActiveCheckpointId(userCp.id);
    const testsFile = next.files.find(f => f.path === TESTS_PATH);
    let tests = [];
    if (testsFile) {
      try { tests = normalizeTests(JSON.parse(testsFile.content)); } catch { tests = []; }
    }
    setAutoFixState(prev => ({
      ...prev,
      running: true,
      suggestions: [],
      checkpoints: supersede(prev.checkpoints || []),
      terminalLogs: [...prev.terminalLogs, { text: `[PATCH] Applied the suggestion you accepted: ${suggestion.path} — ${suggestion.title}`, at: Date.now() }],
    }));
    try {
      const rc = await recheckWorkspace(next.files, {
        verify: (snap, o) => verifyInHiddenFrame(snap, o),
        compileNative: (snap) => compileNativeProject(runSlug, snap, { checkOnly: true }),
      }, { tests, accepted: [suggestion] });
      if (!mountedRef.current || activeSlugRef.current !== runSlug) return;
      setAutoFixState(prev => ({
        ...prev,
        running: false,
        exitCode: rc.exitCode,
        status: rc.status,
        diagnostics: rc.diagnostics,
        suggestions: rc.suggestions,
        terminalLogs: [...prev.terminalLogs, ...rc.logs.map(text => ({ text, at: Date.now() }))],
        summary: rc.exitLine,
      }));
      say(rc.exitLine.replace(/^EXIT \d+ — /, ''), rc.ok ? 'good' : 'warn');
    } catch (err) {
      if (!mountedRef.current) return;
      setAutoFixState(prev => ({
        ...prev,
        running: false,
        terminalLogs: [...prev.terminalLogs, { text: `[WARN] Re-check after the accepted suggestion failed: ${err.message}`, level: 'warn', at: Date.now() }],
      }));
      say(`Re-check failed: ${err.message}`, 'bad');
    }
  };

  const toFileList = (collection) => {
    if (Array.isArray(collection)) return collection.map(f => ({ path: f.path, content: String(f.content ?? '') }));
    if (collection && typeof collection === 'object') {
      return Object.entries(collection).map(([path, content]) => ({ path, content: String(content ?? '') }));
    }
    return [];
  };

  const handleAcceptCheckpoint = async (cpId) => {
    if (!slug || running || autoFixState.running) return;
    const cp = autoFixCheckpoints.find(c => c.id === cpId);
    if (!cp) return;
    const isBaseline = cp.round === 0 || cp.id === 'cp_0' || cp.status === 'baseline';
    if (isBaseline || cp.status === 'reverted-regression' || cp.status === 'accepted' || cp.status === 'reverted' || cp.status === 'superseded') {
      return;
    }
    const targetList = toFileList(cp.files);
    const nextFiles = targetList.length ? targetList : effectiveFiles;
    await replaceProjectFiles(slug, nextFiles);
    setChangedPaths([]);
    setLastCheckpointFiles(Object.fromEntries(nextFiles.map(f => [f.path, f.content])));
    await loadFiles(slug, { clearDrafts: true });
    const markAccepted = list => list.map(c => (c.id === cpId ? { ...c, status: 'accepted' } : c));
    setAutoFixCheckpoints(markAccepted);
    setActiveCheckpointId(null);
    setAutoFixState(prev => ({ ...prev, checkpoints: markAccepted(prev.checkpoints) }));
    say(cp.verified === false
      ? `Saved "${cp.label || cp.id}" because you accepted it — its behavior was not verified by acceptance tests.`
      : `Accepted checkpoint "${cp.label || cp.id}" as clean baseline.`, cp.verified === false ? 'warn' : 'good');
  };

  const handleRevertCheckpoint = async (cpId) => {
    if (!slug || running || autoFixState.running) return;
    const cpIdx = autoFixCheckpoints.findIndex(c => c.id === cpId);
    if (cpIdx < 0) return;
    const cp = autoFixCheckpoints[cpIdx];
    if (cp.status === 'reverted' || cp.status === 'reverted-regression') return;
    const isBaseline = cp.round === 0 || cp.id === 'cp_0';
    let rawTarget = isBaseline ? cp.files : (cp.filesBefore || autoFixCheckpoints[cpIdx - 1]?.files);
    if (!rawTarget && cp.diffs && typeof cp.diffs === 'object') {
      const baseFiles = toFileList(cp.files || files);
      const map = new Map(baseFiles.map(f => [f.path, f.content]));
      for (const [p, diff] of Object.entries(cp.diffs)) {
        if (diff && typeof diff.before === 'string') map.set(p, diff.before);
      }
      rawTarget = [...map.entries()].map(([path, content]) => ({ path, content }));
    }
    const targetList = toFileList(rawTarget || cp.files);
    if (!targetList.length) return;
    await createCheckpoint(slug, `Before reverting ${cp.label || cp.id}`, await loadProjectFiles(slug));
    await replaceProjectFiles(slug, targetList);
    setDrafts({});
    setChangedPaths([]);
    setCheckReport(null);
    setActiveCheckpointId(null);
    await loadFiles(slug, { clearDrafts: true });
    const markReverted = list => list.map((c, idx) => (idx >= cpIdx ? { ...c, status: 'reverted' } : c));
    setAutoFixCheckpoints(markReverted);
    setAutoFixState(prev => ({ ...prev, exitCode: null, checkpoints: markReverted(prev.checkpoints), diagnostics: [] }));
    say(`Reverted to ${isBaseline ? 'Baseline' : `state before "${cp.label || cp.id}"`}.`, 'info');
  };

  const handleAcceptFileDiff = async (path) => {
    if (!slug || !path) return;
    const content = path in drafts ? drafts[path] : (files.find(f => f.path === path)?.content ?? '');
    await saveProjectFile(slug, path, content);
    setDrafts(d => {
      const { [path]: _saved, ...rest } = d;
      return rest;
    });
    setLastCheckpointFiles(prev => ({ ...(prev || {}), [path]: content }));
    setChangedPaths(cs => cs.filter(p => p !== path));
    setActiveCheckpointId(null);
    await loadFiles(slug, { clearDrafts: false });
    say(`Accepted changes in ${path}.`, 'good');
  };

  const handleInspectCheckpoint = (cpId) => {
    if (view === 'preview') setView('split');
    setActiveCheckpointId(cpId);
    setInspectCheckpointNonce(n => n + 1);
    const cp = autoFixCheckpoints.find(c => c.id === cpId);
    if (cp?.changedPaths?.length && !cp.changedPaths.includes(activePath)) {
      openFile(cp.changedPaths[0]);
    }
  };

  // ── Projects UI actions ──────────────────────────────────────────────────

  const openBenchmarkBuild = async (buildFiles, name) => {
    const p = await createProject(name, 'react');
    await replaceProjectFiles(p.slug, buildFiles);
    await refreshProjects();
    setSlug(p.slug);
    setShowBenchmark(false);
    say(`Opened "${name}" as a project.`, 'good');
  };

  const makeProject = async (name, template) => {
    const p = await createProject(name, template);
    await refreshProjects();
    setSlug(p.slug);
    setShowNewProject(false);
  };
  const renameProject = async () => {
    const name = window.prompt('Project name:', project?.name);
    if (!name?.trim()) return;
    const cleanName = name.trim().slice(0, 60);
    await updateProject(slug, { name: cleanName });
    await refreshProjects();
  };
  const handleAgencyProjectUpdated = useCallback(async (targetSlug) => {
    await refreshProjects();
    if (mountedRef.current && targetSlug && activeSlugRef.current === targetSlug) {
      await loadFiles(targetSlug, { preview: true, clearDrafts: false });
    }
  }, [loadFiles, refreshProjects]);
  const removeProject = async () => {
    if (!window.confirm(`Delete project "${project?.name}" and all its files and checkpoints?`)) return;
    const deletedSlug = slug;
    await deleteProject(deletedSlug);
    await Promise.resolve(cascadeProjectDeleted?.(deletedSlug)).catch(() => {});
    const list = await refreshProjects();
    if (list.length) setSlug(list[0].slug);
    else {
      const p = await createProject('My first app', 'react');
      await refreshProjects();
      setSlug(p.slug);
    }
  };

  // ── Export & Deploy ──────────────────────────────────────────────────────

  const currentFiles = async () => {
    await flushDrafts();
    return loadProjectFiles(slug);
  };
  const exportZip = async () => {
    downloadBytes(`${slug}.zip`, buildZip(await currentFiles()), 'application/zip');
    setShowExport(false);
  };
  const exportFullStackZip = async () => {
    setShowExport(false);
    try {
      const list = await currentFiles();
      const { html } = buildPreview(list, { mode: 'inline' });
      const serverFiles = generateFullStackServerFiles(project?.name || slug, list);
      const novapp = buildNovappManifest(project?.name || slug, slug, list);
      const map = new Map(list.map(f => [f.path, f.content]));
      map.set('standalone.html', html);
      map.set('novapp.json', `${JSON.stringify(novapp, null, 2)}\n`);
      for (const sf of serverFiles) map.set(sf.path, sf.content);
      const bundle = [...map.entries()].map(([path, content]) => ({ path, content }));
      downloadBytes(`${slug}-fullstack.zip`, buildZip(bundle), 'application/zip');
      say(`Exported full-stack Node.js + SQLite bundle (${bundle.length} files). Run with "npm start".`, 'good');
    } catch (err) {
      say(`Full-stack export failed: ${err.message}`, 'bad');
    }
  };
  const compileStandaloneExe = async () => {
    setShowExport(false);
    try {
      const list = await currentFiles();
      const lang = detectNativeLanguage('', list.map(f => f.path));
      if (!lang) {
        say('Add C++ (.cpp) or C# (.cs) source files (or create a C++/C# template project) to compile a native executable.', 'warn');
        return;
      }
      say(`Compiling standalone ${lang.toUpperCase()} binary…`, 'info');
      const res = await compileNativeProject(slug, list, { checkOnly: false });
      // A .NET build is the .exe plus the .dll and runtime files it needs: hand them over together.
      const artifacts = Array.isArray(res.artifacts) ? res.artifacts : [];
      if (res.ok && artifacts.length > 1) {
        const folder = String(res.exeName || slug).replace(/\.exe$/i, '');
        const entries = artifacts.map(a => ({ path: `${folder}/${a.name}`, bytes: base64ToUint8Array(a.base64) }));
        downloadBytes(`${folder}-windows.zip`, buildZip(entries), 'application/zip');
        say(`Compiled ${res.exeName} with ${res.compiler}. Keep the files in the zip together; it runs on Windows with the .NET runtime installed.`, 'good');
        return;
      }
      if (res.ok && res.exeBase64) {
        downloadBytes(res.exeName, base64ToUint8Array(res.exeBase64), 'application/octet-stream');
        say(`Compiled ${res.exeName} (${Math.max(1, Math.round(res.exeSize / 1024))} KB) with ${res.compiler}.`, 'good');
        return;
      }
      if (!res.ok) {
        say(`Native compile failed (${res.errors?.[0] || 'check C++/C# syntax'}).`, 'bad');
        setCheckReport(r => ({ ...(r || {}), running: false, nativeResult: res }));
        return;
      }
      const bundle = buildNativeSourceBundleFiles(project?.name || slug, list);
      downloadBytes(`${slug}-native-src.zip`, buildZip(bundle.files), 'application/zip');
      say(res.output || `Exported ready-to-build ${bundle.lang.toUpperCase()} bundle (run build.ps1 inside Sovereign Desktop or Windows terminal).`, 'good');
    } catch (err) {
      say(`Native compile failed: ${err.message}`, 'bad');
    }
  };
  const installToSovereignOs = async () => {
    setShowExport(false);
    try {
      const list = await currentFiles();
      const manifest = buildNovappManifest(project?.name || slug, slug, list);
      await saveProjectFile(slug, 'novapp.json', `${JSON.stringify(manifest, null, 2)}\n`);
      await integrateAsApp(slug, { name: project?.name || slug });
      await loadFiles(slug, { preview: false, clearDrafts: false });
      say(`Installed "${project?.name || slug}" to Sovereign OS Apps.`, 'good');
    } catch (err) {
      say(`Install failed: ${err.message}`, 'bad');
    }
  };
  const exportHtml = async () => {
    const { html, issues } = buildPreview(await currentFiles(), { mode: 'inline' });
    downloadBytes(`${slug}.html`, new TextEncoder().encode(html), 'text/html');
    if (issues.length) say(`Exported with ${issues.length} known issue(s).`, 'warn');
    setShowExport(false);
  };
  const pushHub = async () => {
    setShowExport(false);
    try {
      const list = await currentFiles();
      const message = window.prompt('Commit message:', `Update ${project?.name}`);
      if (message === null) return;
      let repoId = project?.repoId;
      if (!repoId || !(await novaHub.getRepository(repoId))) {
        const repo = await novaHub.createRepository({ name: slug, description: `${project?.name} (built with Cybeni)`, initialFiles: list });
        repoId = repo.id;
        await updateProject(slug, { repoId });
        await refreshProjects();
        say(`Created NovaHub repository ${repo.name}.`, 'good');
        return;
      }
      const commit = await novaHub.commitProjectFiles({ repoId, projectPath: `/projects/cybeni/${slug}`, message: message || `Update ${project?.name}` });
      say(`Committed ${commit.hash.slice(0, 7)} to NovaHub.`, 'good');
    } catch (err) {
      say(`NovaHub push failed: ${err.message}`, 'bad');
    }
  };
  const publishMesh = async () => {
    setShowExport(false);
    const domain = window.prompt('Mesh site address:', `${slug}.nova`);
    if (!domain?.trim()) return;
    try {
      const { html } = buildPreview(await currentFiles(), { mode: 'inline' });
      const site = await publishHostedSite({ domain: domain.trim(), title: project?.name, htmlContent: html });
      say(`Published to the mesh as nova://${site.domain}.`, 'good');
    } catch (err) {
      say(`Mesh publish failed: ${err.message}`, 'bad');
    }
  };
  const publishMarket = async () => {
    setShowExport(false);
    try {
      const list = await currentFiles();
      await marketplacePublish.publishCreation({
        title: project?.name || slug,
        category: 'apps',
        description: lastResult?.summary || `App built with Cybeni (${list.length} files).`,
        tags: ['cybeni', 'app'],
        content: JSON.stringify({ format: 'cybeni-project-v1', files: list }),
      });
      say('Published to the Marketplace.', 'good');
    } catch (err) {
      say(`Marketplace publish failed: ${err.message}`, 'bad');
    }
  };

  // ── Integrations library ─────────────────────────────────────────────────

  const integrationPath = (integration) => {
    const raw = String(integration.suggestedPath || 'integration.js').replace(/\\/g, '/');
    if (raw.startsWith('/projects/cybeni/')) return raw.slice('/projects/cybeni/'.length);
    return `integrations/${raw.split('/').pop()}`;
  };
  const applyIntegration = async (integration) => {
    const path = integrationPath(integration);
    await saveProjectFile(slug, path, integration.code);
    await loadFiles(slug, { preview: false, clearDrafts: false });
    openFile(path);
    setShowLibrary(false);
    say(`Added ${integration.title} as ${path}.`, 'good');
  };
  const askAiToIntegrate = async (integration) => {
    await applyIntegration(integration);
    startRun('quick', `Integrate ${integration.title} (${integration.vendor}) into the app using the reference in ${integrationPath(integration)}. ${integration.aiPrompt || ''}`.trim());
  };

  const busy = running || autoFixState.running;
  const runs = project?.runs || [];
  const toneClass = { good: 'bg-emerald-900/80 border-emerald-500/50 text-emerald-100', bad: 'bg-rose-900/80 border-rose-500/50 text-rose-100', warn: 'bg-amber-900/80 border-amber-500/50 text-amber-100', info: 'bg-slate-800 border-slate-600 text-slate-100' };

  const agencyBadgeCount = agencyCounts.pendingApprovals + agencyCounts.runningTasks;
  const workspace = useMemo(() => ({
    code: view === 'code' || view === 'split',
    preview: view === 'preview' || view === 'split',
    agency: view === 'agency',
  }), [view]);
  const showCodePane = workspace.code || (workspace.agency && (lastIdeView === 'code' || lastIdeView === 'split'));
  const showPreviewPane = workspace.preview || (workspace.agency && (lastIdeView === 'preview' || lastIdeView === 'split'));

  return (
    <div data-testid="cybeni-builder-window" className="flex flex-col h-full bg-slate-950 text-slate-100 overflow-hidden font-sans relative">
      {/* Header */}
      <div className="h-11 px-3 bg-slate-900/90 border-b border-slate-800 flex items-center gap-2 shrink-0">
        <Code2 className="w-5 h-5 text-purple-400 shrink-0" />
        <span className="font-bold text-xs text-white hidden md:inline">Cybeni</span>
        <select
          value={slug || ''}
          onChange={e => setSlug(e.target.value)}
          disabled={busy}
          className="bg-slate-950 border border-slate-700 rounded-md px-2 py-1 text-[12px] text-white max-w-[180px] disabled:opacity-40"
        >
          {projects.map(p => <option key={p.slug} value={p.slug}>{p.name}</option>)}
        </select>
        <button onClick={() => setShowNewProject(true)} disabled={busy} title="New project" className="p-1 rounded text-slate-400 hover:text-white disabled:opacity-40"><Plus className="w-4 h-4" /></button>
        <button onClick={renameProject} disabled={busy} title="Rename project" className="p-1 rounded text-slate-400 hover:text-white disabled:opacity-40"><Pencil className="w-3.5 h-3.5" /></button>
        <button onClick={removeProject} disabled={busy} title="Delete project" className="p-1 rounded text-slate-400 hover:text-rose-300 disabled:opacity-40"><Trash2 className="w-3.5 h-3.5" /></button>

        <div className="ml-auto flex items-center gap-1.5">
          <div className="flex rounded-md border border-slate-700 overflow-hidden">
            {[['preview', Eye, 'Preview'], ['split', Columns2, 'Split'], ['code', Code2, 'Code'], ['agency', Bot, 'Agency']].map(([id, Icon, label]) => (
              <button
                key={id}
                data-testid={`cybeni-view-${id}`}
                onClick={() => {
                  if (id !== 'agency') setLastIdeView(id);
                  setView(id);
                }}
                title={label}
                className={`px-2 py-1 flex items-center gap-1 ${view === id ? 'bg-purple-700/50 text-white' : 'text-slate-400 hover:text-white'}`}
              >
                <Icon className="w-3.5 h-3.5" />
                {id === 'agency' && <span className="text-[11px] font-medium hidden sm:inline">{label}</span>}
                {id === 'agency' && agencyBadgeCount > 0 && (
                  <span className="px-1 rounded bg-amber-500/20 border border-amber-500/50 text-amber-200 text-[9.5px] font-bold">
                    {agencyBadgeCount}
                  </span>
                )}
              </button>
            ))}
          </div>
          <button
            data-testid="cybeni-header-autofix"
            onClick={() => {
              if (autoFixState.running) {
                stopAutoFix();
              } else {
                if (view === 'code' || view === 'agency') {
                  setLastIdeView('split');
                  setView('split');
                }
                setOpenAutoFixDockNonce(n => n + 1);
                runAutoFix({ mode: autoFixMode });
              }
            }}
            disabled={running}
            title="Run autonomous terminal auto-fix loop"
            className={`flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] transition-colors disabled:opacity-40 ${autoFixState.running ? 'border-cyan-400 bg-cyan-950/70 text-cyan-200' : diagErrorCount > 0 ? 'border-rose-500/60 bg-rose-950/40 text-rose-200 hover:bg-rose-900/50' : 'border-cyan-600/50 text-cyan-200 hover:bg-cyan-950/40'}`}
          >
            {autoFixState.running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wrench className="w-3.5 h-3.5" />}
            <span>Auto-Fix</span>
            {diagErrorCount > 0 && (
              <span className="px-1 rounded bg-rose-950 border border-rose-700/60 text-rose-200 text-[9.5px] font-bold">
                {diagErrorCount}
              </span>
            )}
          </button>
          <button onClick={() => setShowLibrary(true)} disabled={busy} className="flex items-center gap-1 px-2 py-1 rounded-md border border-purple-600/50 text-purple-200 text-[11px] hover:bg-purple-900/40 disabled:opacity-40">
            <Sparkles className="w-3.5 h-3.5" /> Library
          </button>
          <button onClick={() => setShowBenchmark(true)} disabled={busy} title="Measure Cybeni on a fixed set of apps" className="flex items-center gap-1 px-2 py-1 rounded-md border border-slate-700 text-slate-300 text-[11px] hover:bg-slate-800 disabled:opacity-40">
            <Gauge className="w-3.5 h-3.5" /> Benchmark
          </button>
          <div className="relative">
            <button onClick={() => setShowExport(s => !s)} className="flex items-center gap-1 px-2 py-1 rounded-md bg-cyan-700/40 border border-cyan-600/50 text-cyan-100 text-[11px]">
              <Download className="w-3.5 h-3.5" /> Ship <ChevronDown className="w-3 h-3" />
            </button>
            {showExport && (
              <div className="absolute right-0 top-full mt-1 w-64 bg-slate-900 border border-slate-700 rounded-lg shadow-2xl z-50 py-1 text-[12px]">
                <button onClick={installToSovereignOs} className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-slate-800 text-emerald-300"><AppWindow className="w-3.5 h-3.5" /> Install to Sovereign OS</button>
                <button onClick={exportFullStackZip} className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-slate-800 text-cyan-200"><Server className="w-3.5 h-3.5" /> Full-Stack Server (.zip)</button>
                <button onClick={compileStandaloneExe} className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-slate-800 text-purple-200"><Cpu className="w-3.5 h-3.5" /> Compile Standalone .exe (C++/C#)</button>
                <div className="my-1 border-t border-slate-800" />
                <button onClick={exportZip} className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-slate-800"><FileArchive className="w-3.5 h-3.5 text-slate-400" /> Download project (.zip)</button>
                <button onClick={exportHtml} className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-slate-800"><FileCode2 className="w-3.5 h-3.5 text-slate-400" /> Download as one HTML file</button>
                <button onClick={pushHub} className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-slate-800"><GitCommit className="w-3.5 h-3.5 text-slate-400" /> Push to NovaHub</button>
                <button onClick={publishMesh} className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-slate-800"><Globe className="w-3.5 h-3.5 text-slate-400" /> Publish to the mesh web</button>
                <button onClick={publishMarket} className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-slate-800"><ShoppingBag className="w-3.5 h-3.5 text-slate-400" /> Publish to the Marketplace</button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Body (keep both IDE & Agency mounted so Monaco drafts, preview iframe & agency tasks persist across tab switches) */}
      <div className={view === 'agency' ? 'hidden' : 'flex-1 min-h-0 flex'}>
        <div className="w-[320px] shrink-0 min-h-0">
          <AgentPanel
            settings={settings}
            setSettings={setSettings}
            models={models}
            onSuggestRoles={() => setSettings({ ...settings, roles: suggestRoles(models) })}
            onRescanModels={rescanModels}
            running={busy}
            phases={phases}
            logs={logs}
            question={question}
            onAnswer={answerQuestion}
            onRun={startRun}
            onStop={running ? stopRun : stopAutoFix}
            previewErrorCount={previewErrors.length}
            onFixErrors={fixPreviewErrors}
            runs={runs}
            onRestoreCheckpoint={restore}
            lastResult={lastResult}
            streamingInfo={streamingInfo}
          />
        </div>
        <div className="flex-1 min-w-0 min-h-0 flex">
          {showCodePane && (
            <div className={`${showPreviewPane ? 'w-1/2 border-r border-slate-800' : 'flex-1'} min-w-0 min-h-0`}>
              <CodePane
                projectSlug={slug || ''}
                files={files}
                openTabs={openTabs}
                activePath={activePath}
                drafts={drafts}
                changedPaths={changedPaths}
                checkpointFiles={lastCheckpointFiles}
                onOpen={openFile}
                onClose={closeTab}
                onChange={(path, value) => setDrafts(d => ({ ...d, [path]: value }))}
                onSave={saveActive}
                onNewFile={newFile}
                onDeleteFile={removeFile}
                onRenameFile={renameFile}
                onRevertFile={revertFile}
                onUploadAsset={uploadAssets}
                workspaceIndex={workspaceIndex}
                diagnostics={diagnostics}
                jumpTarget={jumpTarget}
                onJumpToLocation={jumpToLocation}
                checkpoints={autoFixCheckpoints}
                activeCheckpointId={activeCheckpointId}
                inspectCheckpointNonce={inspectCheckpointNonce}
                onSelectCheckpoint={setActiveCheckpointId}
                onAcceptCheckpoint={handleAcceptCheckpoint}
                onRevertCheckpoint={handleRevertCheckpoint}
                onAcceptFileDiff={handleAcceptFileDiff}
              />
            </div>
          )}
          {showPreviewPane && (
            <div className="flex-1 min-w-0 min-h-0">
              <PreviewPane
                doc={previewDoc}
                frameRef={frameRef}
                consoleEntries={consoleEntries}
                onClearConsole={() => setConsoleEntries([])}
                onReload={async () => { await flushDrafts(); refreshPreview(await loadProjectFiles(slug), slug); }}
                building={previewBuilding}
                staticIssues={staticIssues}
                inspecting={inspecting}
                onToggleInspect={toggleInspect}
                pickedElement={pickedElement}
                onClearPicked={() => setPickedElement(null)}
                onApplyElementEdit={applyElementEdit}
                dbState={dbState}
                onDbAdmin={handleDbAdmin}
                onRequestDbSync={requestDbSync}
                visualIssues={visualIssues}
                onFixVisualIssues={fixVisualIssues}
                onRefreshAudit={refreshAudit}
                onRunChecks={runProjectChecks}
                checkReport={checkReport}
                diagnostics={diagnostics}
                autoFixState={autoFixState}
                onRunAutoFix={runAutoFix}
                onStopAutoFix={stopAutoFix}
                onApplySuggestion={applyAutoFixSuggestion}
                onJumpToDiagnostic={handleJumpToDiagnostic}
                onInspectCheckpoint={handleInspectCheckpoint}
                autoFixMode={autoFixMode}
                onChangeAutoFixMode={setAutoFixMode}
                openAutoFixDockNonce={openAutoFixDockNonce}
              />
            </div>
          )}
        </div>
      </div>

      <div className={view === 'agency' ? 'flex-1 min-h-0 flex' : 'hidden'}>
        <AgencyWorkspace
          projects={projects}
          activeSlug={slug}
          files={effectiveFiles}
          models={models}
          roles={settings.roles}
          onRefreshProjects={refreshProjects}
          onProjectUpdated={handleAgencyProjectUpdated}
          onOpenProject={(targetSlug) => {
            setSlug(targetSlug);
            setLastIdeView('split');
            setView('split');
          }}
          onNotify={say}
        />
      </div>

      {notice && (
        <div className={`absolute bottom-3 left-1/2 -translate-x-1/2 px-3 py-1.5 rounded-lg border text-[12px] shadow-xl z-50 ${toneClass[notice.tone] || toneClass.info}`}>
          {notice.text}
        </div>
      )}

      {showNewProject && <NewProjectDialog onCreate={makeProject} onClose={() => setShowNewProject(false)} />}

      {showBenchmark && <BenchmarkModal roles={settings.roles} onClose={() => setShowBenchmark(false)} onOpenBuild={openBenchmarkBuild} />}

      <CybeniIntegrationsModal
        isOpen={showLibrary}
        onClose={() => setShowLibrary(false)}
        onApplyIntegration={applyIntegration}
        onAskAiToIntegrate={askAiToIntegrate}
      />
    </div>
  );
}

function NewProjectDialog({ onCreate, onClose }) {
  const [name, setName] = useState('');
  const [template, setTemplate] = useState('react');
  return (
    <div className="absolute inset-0 bg-black/60 flex items-center justify-center z-50" onClick={onClose}>
      <form
        onClick={e => e.stopPropagation()}
        onSubmit={(e) => { e.preventDefault(); if (name.trim()) onCreate(name.trim(), template); }}
        className="w-80 bg-slate-900 border border-slate-700 rounded-xl p-4 space-y-3"
      >
        <div className="flex items-center text-sm font-bold">New project<button type="button" onClick={onClose} className="ml-auto text-slate-400 hover:text-white"><X className="w-4 h-4" /></button></div>
        <input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="Project name" className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-[12px]" />
        <div className="space-y-1">
          {Object.entries(TEMPLATES).map(([id, t]) => (
            <label key={id} className="flex items-center gap-2 text-[12px] cursor-pointer">
              <input type="radio" name="template" checked={template === id} onChange={() => setTemplate(id)} /> {t.label}
            </label>
          ))}
        </div>
        <button disabled={!name.trim()} className="w-full py-1.5 rounded-md bg-purple-600 text-white text-[12px] font-semibold disabled:opacity-40">Create</button>
      </form>
    </div>
  );
}
