import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertTriangle, CheckCircle2, Cpu, ExternalLink, FolderKanban,
  Loader2, Play, Rocket, ShieldCheck, Sparkles, Terminal, Wand2,
} from 'lucide-react';
import {
  CORE_DIRECTOR_IDS,
  updateAgencyConfig,
} from '../../../../services/agency/agencyStore.js';
import {
  triageGoalIntoMission,
  runMissionSequence,
  runSafePcDiagnostics,
} from '../../../../services/agency/triAiTriage.js';
import { describeModelKey } from '../../../../services/cybeni/models.js';

const DIRECTORS = [
  {
    key: 'nova',
    name: 'Nova',
    title: 'CEO · Operations & Triage',
    description: 'Decomposes business & product goals into staged missions, budgets, and risk-gated schedules.',
    accent: 'border-purple-500/40 bg-purple-950/20',
    badgeClass: 'text-purple-300 bg-purple-950/60 border-purple-700/50',
    iconColor: 'text-purple-400',
  },
  {
    key: 'aura',
    name: 'Aura',
    title: 'CMO · Brand & Customer Care',
    description: 'Drafts launch copy, social/mail campaigns, and prompt-injection-shielded customer care replies.',
    accent: 'border-amber-500/40 bg-amber-950/20',
    badgeClass: 'text-amber-300 bg-amber-950/60 border-amber-700/50',
    iconColor: 'text-amber-400',
  },
  {
    key: 'cybeni',
    name: 'Cybeni',
    title: 'CTO · Builder & QA Lab',
    description: 'Builds full-stack web & native C++/C# apps, runs browser corner audits, and compiles .exe binaries.',
    accent: 'border-cyan-500/40 bg-cyan-950/20',
    badgeClass: 'text-cyan-300 bg-cyan-950/60 border-cyan-700/50',
    iconColor: 'text-cyan-400',
  },
];

const QUICK_GOALS = [
  'Build a SaaS landing page with pricing, waitlist signup, and customer care inbox flow',
  'Audit active Cybeni project end-to-end across desktop & mobile, fix issues, and verify controls',
  'Create a native C# desktop utility with CLI status flags and test-drive the compiled .exe',
];

function resolveDirectorId(directorKey) {
  if (Array.isArray(CORE_DIRECTOR_IDS)) {
    return CORE_DIRECTOR_IDS.find(id => String(id).toLowerCase().includes(directorKey)) || directorKey;
  }
  if (CORE_DIRECTOR_IDS && typeof CORE_DIRECTOR_IDS === 'object') {
    const upper = directorKey.toUpperCase();
    return CORE_DIRECTOR_IDS[upper] || CORE_DIRECTOR_IDS[directorKey] || directorKey;
  }
  return directorKey;
}

function GroupedModelSelect({ value, onChange, models }) {
  const groups = useMemo(() => {
    const map = new Map();
    for (const m of Array.isArray(models) ? models : []) {
      const grp = m.group || 'Available Models';
      if (!map.has(grp)) map.set(grp, []);
      map.get(grp).push(m);
    }
    return [...map.entries()];
  }, [models]);

  const known = (models || []).some(m => m.key === value);

  return (
    <select
      value={value || ''}
      onChange={(e) => onChange(e.target.value)}
      className="w-full bg-slate-950 border border-slate-700 rounded-md px-2 py-1.5 text-[11px] text-slate-200 focus:outline-none focus:border-cyan-500"
    >
      <option value="">Auto / Heuristic Fallback</option>
      {groups.map(([group, items]) => (
        <optgroup key={group} label={group}>
          {items.map((m) => (
            <option key={m.key} value={m.key}>
              {m.loaded ? '● ' : ''}{m.label}
            </option>
          ))}
        </optgroup>
      ))}
      {value && !known && (
        <option value={value}>{describeModelKey(value)} (offline / unavailable)</option>
      )}
    </select>
  );
}

export default function MissionControlTab({
  snapshot,
  projects = [],
  activeSlug = null,
  models = [],
  roles = {},
  airGapped = false,
  onRefreshProjects,
  onOpenProject,
  onSwitchTab,
  onNotify,
}) {
  const config = snapshot?.config || snapshot?.settings || {};
  const snapBots = snapshot?.bots;
  const bots = useMemo(() => (Array.isArray(snapBots) ? snapBots : []), [snapBots]);
  const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : [];

  const [missionMode, setMissionMode] = useState('new_app'); // 'new_app' | 'improve_project'
  const [manualTargetSlug, setManualTargetSlug] = useState('');
  const targetSlug = useMemo(() => {
    if (manualTargetSlug && projects.some(p => p.slug === manualTargetSlug)) return manualTargetSlug;
    if (activeSlug && projects.some(p => p.slug === activeSlug)) return activeSlug;
    return projects[0]?.slug || activeSlug || '';
  }, [activeSlug, manualTargetSlug, projects]);
  const [projectName, setProjectName] = useState('');
  const [goal, setGoal] = useState('');
  const [triageBusy, setTriageBusy] = useState(false);
  const [launchBusy, setLaunchBusy] = useState(false);
  const [diagBusy, setDiagBusy] = useState(false);
  const [lastPlan, setLastPlan] = useState(null);
  const [diagReport, setDiagReport] = useState(null);

  const mountedRef = useRef(true);
  const missionLockRef = useRef(false);
  const diagLockRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const directorModels = useMemo(() => {
    const fromCfg = config.directorModels || config.councilModels || {};
    const out = {};
    for (const d of DIRECTORS) {
      const id = resolveDirectorId(d.key);
      const bot = bots.find(b => b.id === id || b.id === d.key || String(b.name || '').toLowerCase() === d.key);
      out[d.key] = fromCfg[d.key] || fromCfg[id] || bot?.modelKey || '';
    }
    return out;
  }, [config.directorModels, config.councilModels, bots]);

  const handleDirectorModelChange = useCallback(async (directorKey, modelKey) => {
    try {
      const id = resolveDirectorId(directorKey);
      const nextMap = {
        ...(config.directorModels || {}),
        [id]: modelKey,
      };
      await updateAgencyConfig({ directorModels: nextMap });
      if (!mountedRef.current) return;
      onNotify?.(`Updated ${directorKey.toUpperCase()} model assignment.`, 'good');
    } catch (err) {
      if (mountedRef.current) {
        onNotify?.(`Failed to update director model: ${err?.message || 'error'}`, 'bad');
      }
    }
  }, [config.directorModels, onNotify]);

  const handleAutoAssignCouncil = useCallback(async () => {
    if (!models.length) {
      onNotify?.('No live AI models found (Ollama / LM Studio / BYOK). Agency will use deterministic fallback.', 'warn');
      return;
    }
    const loadedFirst = [...models].sort((a, b) => Number(Boolean(b.loaded)) - Number(Boolean(a.loaded)));
    const primary = loadedFirst[0]?.key || '';
    const secondary = loadedFirst[1]?.key || primary;
    const nextMap = {
      ...(config.directorModels || {}),
      [resolveDirectorId('nova')]: primary,
      [resolveDirectorId('aura')]: secondary,
      [resolveDirectorId('cybeni')]: roles?.developer || primary,
    };
    try {
      await updateAgencyConfig({ directorModels: nextMap });
      if (!mountedRef.current) return;
      onNotify?.('Auto-assigned Tri-AI Council models.', 'good');
    } catch (err) {
      if (mountedRef.current) {
        onNotify?.(`Auto-assign failed: ${err?.message || 'error'}`, 'bad');
      }
    }
  }, [config.directorModels, models, onNotify, roles?.developer]);

  const handleTriage = useCallback(async (executeAfter = false) => {
    const cleanGoal = goal.trim();
    if (!cleanGoal) {
      onNotify?.('Enter a mission goal first.', 'warn');
      return;
    }
    if (missionMode === 'improve_project' && !targetSlug) {
      onNotify?.('Select an existing Cybeni project to improve.', 'warn');
      return;
    }
    if (missionLockRef.current) return;
    missionLockRef.current = true;
    if (executeAfter) setLaunchBusy(true);
    else setTriageBusy(true);

    try {
      const triageResult = await triageGoalIntoMission({
        goal: cleanGoal,
        newProject: missionMode === 'new_app',
        projectSlug: missionMode === 'improve_project' ? targetSlug : (projectName.trim() || ''),
        existingProjects: projects,
        runImmediately: false,
      });

      if (!mountedRef.current) return;
      setLastPlan(triageResult || null);

      if (onRefreshProjects) {
        await Promise.resolve(onRefreshProjects()).catch(() => {});
      }

      if (executeAfter && triageResult?.missionId) {
        const execResult = await runMissionSequence(triageResult.missionId, { roles });
        if (!mountedRef.current) return;
        setLastPlan(prev => ({ ...(prev || {}), execution: execResult }));
        if (onRefreshProjects) {
          await Promise.resolve(onRefreshProjects()).catch(() => {});
        }
        onNotify?.(
          `Mission executed (${execResult?.results?.length ?? triageResult?.tasks?.length ?? 0} task(s)).`,
          execResult?.ok === false ? 'warn' : 'good',
        );
      } else {
        onNotify?.(
          `Triaged ${triageResult?.tasks?.length || 0} staged task(s). Review in Tasks & Schedules or Launch.`,
          'good',
        );
      }
    } catch (err) {
      if (mountedRef.current) {
        onNotify?.(`Mission ${executeAfter ? 'launch' : 'triage'} failed: ${err?.message || 'error'}`, 'bad');
      }
    } finally {
      missionLockRef.current = false;
      if (mountedRef.current) {
        setTriageBusy(false);
        setLaunchBusy(false);
      }
    }
  }, [goal, missionMode, onNotify, onRefreshProjects, projectName, projects, roles, targetSlug]);

  const handleDiagnostics = useCallback(async () => {
    if (diagLockRef.current) return;
    diagLockRef.current = true;
    setDiagBusy(true);
    try {
      const report = await runSafePcDiagnostics();
      if (!mountedRef.current) return;
      setDiagReport(report || { ok: true });
      onNotify?.('Safe PC & Sovereign diagnostics complete.', 'good');
    } catch (err) {
      if (mountedRef.current) {
        onNotify?.(`Diagnostics failed: ${err?.message || 'error'}`, 'bad');
      }
    } finally {
      diagLockRef.current = false;
      if (mountedRef.current) setDiagBusy(false);
    }
  }, [onNotify]);

  const busy = triageBusy || launchBusy;

  return (
    <div className="space-y-4 max-w-7xl mx-auto">
      {/* Tri-AI Council Cards */}
      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-cyan-400" />
              Tri-AI Executive Council
            </h2>
            <p className="text-[11px] text-slate-400">
              Assign Ollama, LM Studio, Built-in, Gemini, Vertex, or BYOK models per director. Persists automatically.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleAutoAssignCouncil}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-cyan-600/50 bg-cyan-950/30 text-[11px] text-cyan-200 hover:bg-cyan-900/40"
            >
              <Wand2 className="w-3 h-3" /> Auto-Assign Models
            </button>
            <button
              type="button"
              onClick={handleDiagnostics}
              disabled={diagBusy}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-700 bg-slate-900 text-[11px] text-slate-200 hover:border-slate-500 disabled:opacity-40"
            >
              {diagBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <ShieldCheck className="w-3 h-3 text-emerald-400" />}
              Run Safe PC Diagnostics
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {DIRECTORS.map((d) => {
            const currentModel = directorModels[d.key] || '';
            return (
              <div key={d.key} className={`rounded-xl border p-3 space-y-2.5 ${d.accent}`}>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <Sparkles className={`w-3.5 h-3.5 ${d.iconColor}`} />
                      <span className="text-sm font-bold text-white">{d.name}</span>
                    </div>
                    <div className="text-[11px] text-slate-300 font-medium">{d.title}</div>
                  </div>
                  <span className={`px-1.5 py-0.5 rounded border text-[9.5px] font-semibold uppercase ${d.badgeClass}`}>
                    Core
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">{d.description}</p>
                <div className="space-y-1">
                  <label className="block text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                    Director Model
                  </label>
                  <GroupedModelSelect
                    value={currentModel}
                    onChange={(val) => handleDirectorModelChange(d.key, val)}
                    models={models}
                  />
                  {!currentModel && (
                    <div className="text-[10px] text-amber-300/90">
                      Fallback active: deterministic rules when no model is selected.
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 1-Prompt Mission Launcher */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
              <Rocket className="w-4 h-4 text-purple-400" />
              1-Prompt Mission Launcher
            </h2>
            <p className="text-[11px] text-slate-400">
              Nova triages your objective into Cybeni build/QA tasks, Aura care/launch drafts, and approval-gated channel actions.
            </p>
          </div>
          <div className="flex rounded-lg border border-slate-700 bg-slate-950 p-0.5">
            <button
              type="button"
              onClick={() => setMissionMode('new_app')}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium ${
                missionMode === 'new_app' ? 'bg-purple-600/30 text-purple-200 border border-purple-500/40' : 'text-slate-400 hover:text-white'
              }`}
            >
              Launch New App / Company
            </button>
            <button
              type="button"
              onClick={() => setMissionMode('improve_project')}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium ${
                missionMode === 'improve_project' ? 'bg-cyan-600/30 text-cyan-200 border border-cyan-500/40' : 'text-slate-400 hover:text-white'
              }`}
            >
              Improve Existing Project
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {missionMode === 'new_app' ? (
            <div>
              <label className="block text-[10.5px] text-slate-400 mb-1">Optional Project Name</label>
              <input
                type="text"
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                maxLength={60}
                placeholder="e.g. Sovereign CRM Portal"
                className="w-full bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-[12px] text-white placeholder:text-slate-500 focus:outline-none focus:border-purple-500"
              />
            </div>
          ) : (
            <div>
              <label className="block text-[10.5px] text-slate-400 mb-1">Target Cybeni Project</label>
              <select
                value={targetSlug}
                onChange={(e) => setManualTargetSlug(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-[12px] text-white focus:outline-none focus:border-cyan-500"
              >
                {projects.length === 0 && <option value="">No projects available</option>}
                {projects.map((p) => (
                  <option key={p.slug} value={p.slug}>{p.name} ({p.slug})</option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="block text-[10.5px] text-slate-400 mb-1">Quick Mission Presets</label>
            <div className="flex flex-wrap gap-1.5">
              {QUICK_GOALS.map((preset, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => setGoal(preset)}
                  className="px-2 py-1 rounded bg-slate-950 border border-slate-800 text-[10.5px] text-slate-300 hover:border-slate-600 hover:text-white truncate max-w-[220px]"
                  title={preset}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div>
          <textarea
            data-testid="agency-mission-goal"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            rows={3}
            placeholder="Describe the company, product, or upgrade goal. Example: Build a dark-mode analytics SaaS app, audit mobile & desktop UI, draft launch post for X/Mesh, and set up daily care checks."
            className="w-full resize-y bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-[12.5px] text-white placeholder:text-slate-500 focus:outline-none focus:border-purple-500"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[11px] text-slate-400">
            {airGapped
              ? 'Air-Gapped Policy active: external channels stay staged & local models/fallbacks only.'
              : 'External dispatches obey current Autonomy Mode & Spend/Rate Caps.'}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="agency-triage-btn"
              disabled={busy || !goal.trim()}
              onClick={() => handleTriage(false)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-700 bg-slate-950 text-[12px] font-semibold text-slate-200 hover:border-slate-500 disabled:opacity-40"
            >
              {triageBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FolderKanban className="w-3.5 h-3.5 text-cyan-400" />}
              Triage Plan Only
            </button>
            <button
              type="button"
              data-testid="agency-launch-btn"
              disabled={busy || !goal.trim()}
              onClick={() => handleTriage(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-gradient-to-r from-purple-600 to-cyan-600 text-white text-[12px] font-semibold hover:brightness-110 disabled:opacity-40"
            >
              {launchBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
              Triage &amp; Execute Now
            </button>
          </div>
        </div>

        {lastPlan && (
          <div className="mt-2 rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[11.5px] font-semibold text-white">
                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                <span>Triaged Mission Plan</span>
                {lastPlan.executionMode && (
                  <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-[10px] text-cyan-300">
                    {lastPlan.executionMode}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {lastPlan.projectSlug && onOpenProject && (
                  <button
                    type="button"
                    onClick={() => onOpenProject(lastPlan.projectSlug)}
                    className="inline-flex items-center gap-1 text-[11px] text-cyan-300 hover:text-white"
                  >
                    <ExternalLink className="w-3 h-3" /> Open {lastPlan.projectSlug} in IDE
                  </button>
                )}
                {onSwitchTab && (
                  <button
                    type="button"
                    onClick={() => onSwitchTab('tasks')}
                    className="text-[11px] text-purple-300 hover:text-white underline"
                  >
                    View in Tasks &amp; Schedules
                  </button>
                )}
              </div>
            </div>
            {lastPlan.summary && <p className="text-[11px] text-slate-300">{lastPlan.summary}</p>}
            {Array.isArray(lastPlan.tasks) && lastPlan.tasks.length > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
                {lastPlan.tasks.map((t, idx) => (
                  <div key={t.id || idx} className="rounded border border-slate-800 bg-slate-900/60 px-2.5 py-1.5 text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-200 truncate">{t.title || t.type}</span>
                      <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-950 border border-slate-700 text-slate-300">
                        {t.status || 'staged'}
                      </span>
                    </div>
                    <div className="text-[10px] text-slate-400 truncate mt-0.5">
                      Bot: {t.botId || t.assignedBotId || 'dir_nova'} · Type: {t.type || 'build'}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Diagnostics + Audit Timeline */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Safe PC / Sovereign Diagnostics */}
        <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <Terminal className="w-3.5 h-3.5 text-emerald-400" />
              Safe PC &amp; Sovereign Diagnostics
            </h3>
            <button
              type="button"
              onClick={handleDiagnostics}
              disabled={diagBusy}
              className="text-[11px] text-cyan-300 hover:text-white disabled:opacity-40"
            >
              {diagBusy ? 'Scanning…' : 'Refresh'}
            </button>
          </div>
          {!diagReport ? (
            <div className="text-[11px] text-slate-400 py-6 text-center border border-dashed border-slate-800 rounded-lg">
              Click <strong>Run Safe PC Diagnostics</strong> to inspect Sovereign runtime, local AI servers, enclave readiness, and native compiler availability (read-only).
            </div>
          ) : (
            <div className="space-y-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`px-2 py-0.5 rounded border text-[10px] font-semibold ${
                  diagReport.ok === false
                    ? 'bg-amber-950/40 border-amber-600/50 text-amber-200'
                    : 'bg-emerald-950/40 border-emerald-600/50 text-emerald-200'
                }`}>
                  {diagReport.mode || (diagReport.ok === false ? 'Warnings Found' : 'Healthy')}
                </span>
                {(diagReport.checkedAt || diagReport.timestamp) && (
                  <span className="text-[10px] text-slate-500">
                    {new Date(diagReport.checkedAt || diagReport.timestamp).toLocaleString()}
                  </span>
                )}
              </div>
              {diagReport.summary && <div className="text-slate-200">{diagReport.summary}</div>}
              <pre className="max-h-52 overflow-auto rounded-lg bg-slate-950 border border-slate-800 p-2 font-mono text-[10.5px] text-slate-300">
                {JSON.stringify(diagReport, null, 2)}
              </pre>
            </div>
          )}
        </section>

        {/* Recent Agency Run Log & Sentinel Audit Timeline */}
        <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5 text-purple-400" />
              Agency Run Log &amp; Sentinel Audit
            </h3>
            <span className="text-[10.5px] text-slate-500">{runs.length} event(s)</span>
          </div>
          {runs.length === 0 ? (
            <div className="text-[11px] text-slate-400 py-6 text-center border border-dashed border-slate-800 rounded-lg">
              No agency runs recorded yet. Launch a mission or run a task to populate the audit timeline.
            </div>
          ) : (
            <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
              {runs.slice(0, 30).map((run, idx) => {
                const status = run.status || (run.staged ? 'staged' : run.ok === false ? 'failed' : 'done');
                const isError = run.ok === false || status === 'failed' || status === 'blocked' || status === 'rejected';
                const ts = run.timestamp ?? run.createdAt ?? run.at;
                return (
                  <div key={run.id || idx} className="rounded-lg border border-slate-800 bg-slate-950/80 p-2 text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {isError ? (
                          <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                        ) : (
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        )}
                        <span className="font-semibold text-slate-200 truncate">
                          {run.title || run.action || run.type || 'Agency Run'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {run.executionMode && (
                          <span className="px-1.5 py-0.2 rounded bg-slate-900 border border-slate-700 text-[9.5px] text-cyan-300">
                            {run.executionMode}
                          </span>
                        )}
                        <span className={`px-1.5 py-0.2 rounded border text-[9.5px] ${
                          isError
                            ? 'bg-rose-950/50 border-rose-700/50 text-rose-200'
                            : 'bg-emerald-950/50 border-emerald-700/50 text-emerald-200'
                        }`}>
                          {status}
                        </span>
                      </div>
                    </div>
                    {(run.summary || run.error) && (
                      <div className={`mt-1 line-clamp-2 ${run.error ? 'text-rose-300' : 'text-slate-400'}`}>
                        {run.summary || run.error}
                      </div>
                    )}
                    <div className="flex items-center justify-between mt-1 text-[10px] text-slate-500">
                      <span>
                        {run.actor || run.botId || 'agency'}
                        {ts ? ` · ${new Date(ts).toLocaleString()}` : ''}
                        {run.durationMs ? ` · ${run.durationMs}ms` : ''}
                      </span>
                      {run.projectSlug && onOpenProject && (
                        <button
                          type="button"
                          onClick={() => onOpenProject(run.projectSlug)}
                          className="text-cyan-400 hover:text-cyan-200"
                        >
                          Open {run.projectSlug}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
