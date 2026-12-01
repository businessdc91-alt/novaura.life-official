import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, Bot, CheckCircle2, Clock, Cpu, DollarSign, Inbox, Layers,
  ListTodo, PauseCircle, PlayCircle, Radio, RefreshCw, Rocket, ShieldAlert,
  ShieldCheck, Terminal, WifiOff,
} from 'lucide-react';
import {
  AUTONOMY_MODES,
  ensureAgencyInitialized,
  getAgencySnapshot,
  subscribeAgency,
  setAutonomyMode,
  toggleAgencyPause,
} from '../../../../services/agency/agencyStore.js';
import { syncCustomerCareTickets } from '../../../../services/agency/customerCareEngine.js';
import { getSecurityPolicy } from '../../../../services/security/complianceService.js';
import MissionControlTab from './MissionControlTab.jsx';
import TaskQueueTab from './TaskQueueTab.jsx';
import BuildABotTab from './BuildABotTab.jsx';
import QaAndExeLabTab from './QaAndExeLabTab.jsx';
import ChannelsAndCareTab from './ChannelsAndCareTab.jsx';

const SUB_TABS = [
  { id: 'mission', label: 'Mission Control', icon: Rocket, testId: 'agency-tab-mission' },
  { id: 'tasks', label: 'Tasks & Schedules', icon: ListTodo, testId: 'agency-tab-tasks' },
  { id: 'bots', label: 'Build-a-Bot', icon: Bot, testId: 'agency-tab-bots' },
  { id: 'qa', label: 'QA & .exe Lab', icon: Terminal, testId: 'agency-tab-qa' },
  { id: 'channels', label: 'Channels & Care', icon: Radio, testId: 'agency-tab-channels' },
];

const MODE_FALLBACK = [
  { id: 'supervised', label: 'Supervised', hint: 'Human approves outbound actions and risky changes' },
  { id: 'staged_auto', label: 'Staged Auto', hint: 'Auto-executes builds & QA; stages external outbound' },
  { id: 'autonomous', label: 'Autonomous', hint: 'Executes allowed channels within spend & rate caps' },
];

function normalizeAutonomyModes(raw) {
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((item) => {
      if (typeof item === 'string') {
        const found = MODE_FALLBACK.find(m => m.id === item);
        return found || { id: item, label: item, hint: '' };
      }
      return {
        id: item.id || item.value || String(item.label || '').toLowerCase(),
        label: item.label || item.name || item.id,
        hint: item.description || item.hint || '',
      };
    });
  }
  if (raw && typeof raw === 'object') {
    const entries = Object.entries(raw);
    if (entries.length > 0) {
      return entries.map(([key, val]) => {
        if (typeof val === 'string') {
          const found = MODE_FALLBACK.find(m => m.id === val);
          return found || { id: val, label: key, hint: '' };
        }
        return {
          id: val?.id || key,
          label: val?.label || key,
          hint: val?.description || val?.hint || '',
        };
      });
    }
  }
  return MODE_FALLBACK;
}

export default function AgencyWorkspace({
  projects = [],
  activeSlug = null,
  files = [],
  models = [],
  roles = {},
  onRefreshProjects,
  onProjectUpdated,
  onOpenProject,
  onNotify,
}) {
  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(true);
  const [subTab, setSubTab] = useState('mission');
  const [syncingCare, setSyncingCare] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [airGapped, setAirGapped] = useState(() => Boolean(getSecurityPolicy()?.airGappedAiOnly));

  const mountedRef = useRef(true);
  const modeLockRef = useRef(false);
  const pauseLockRef = useRef(false);
  const syncLockRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    Promise.resolve(ensureAgencyInitialized())
      .then(() => getAgencySnapshot())
      .then((snap) => {
        if (!mountedRef.current) return;
        setSnapshot(snap || {});
        setLoading(false);
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        setLoading(false);
        onNotify?.(`Agency init failed: ${err?.message || 'Unknown error'}`, 'bad');
      });

    const unsub = subscribeAgency(() => {
      if (!mountedRef.current) return;
      setAirGapped(Boolean(getSecurityPolicy()?.airGappedAiOnly));
      getAgencySnapshot()
        .then((nextSnap) => {
          if (mountedRef.current) setSnapshot(nextSnap || {});
        })
        .catch(() => {});
    });

    const onPolicyOrStorage = () => {
      if (mountedRef.current) {
        setAirGapped(Boolean(getSecurityPolicy()?.airGappedAiOnly));
      }
    };
    window.addEventListener('storage', onPolicyOrStorage);
    window.addEventListener('novaura:security_policy_changed', onPolicyOrStorage);

    return () => {
      mountedRef.current = false;
      unsub?.();
      window.removeEventListener('storage', onPolicyOrStorage);
      window.removeEventListener('novaura:security_policy_changed', onPolicyOrStorage);
    };
  }, [onNotify]);

  const config = snapshot?.config || snapshot?.settings || {};
  const currentMode = config.autonomyMode || snapshot?.autonomyMode || 'supervised';
  const isPaused = Boolean(config.paused ?? snapshot?.paused);

  const modes = useMemo(() => normalizeAutonomyModes(AUTONOMY_MODES), []);

  const kpis = useMemo(() => {
    const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
    const approvals = Array.isArray(snapshot?.approvals) ? snapshot.approvals : [];
    const tickets = Array.isArray(snapshot?.tickets) ? snapshot.tickets : [];

    const tasksDone = tasks.filter(t => t?.status === 'done').length;
    const runningTasks = tasks.filter(t => t?.status === 'running' || t?.status === 'qa_verifying').length;
    const pendingApprovals = approvals.filter(a => a?.status === 'pending').length;
    const openTickets = tickets.filter(t => t?.status !== 'resolved' && t?.status !== 'closed').length;
    const rawCents = snapshot?.kpis?.todaySpendCents ?? snapshot?.todaySpendCents;
    const spendCents = rawCents !== undefined && rawCents !== null ? Number(rawCents) : NaN;
    const spendRaw = Number.isFinite(spendCents) && spendCents >= 0
      ? spendCents / 100
      : Number(config.spendTodayUsd ?? 0);
    const spendTodayUsd = Number.isFinite(spendRaw) && spendRaw >= 0 ? spendRaw : 0;

    return { tasksDone, runningTasks, pendingApprovals, openTickets, spendTodayUsd };
  }, [snapshot, config.spendTodayUsd]);

  const handleModeChange = useCallback(async (modeId) => {
    if (!modeId || modeId === currentMode || modeLockRef.current) return;
    modeLockRef.current = true;
    setModeBusy(true);
    try {
      await setAutonomyMode(modeId);
      const nextSnap = await getAgencySnapshot();
      if (mountedRef.current) {
        setSnapshot(nextSnap || {});
        onNotify?.(`Agency autonomy set to ${modes.find(m => m.id === modeId)?.label || modeId}.`, 'info');
      }
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Failed to change autonomy mode: ${err?.message || 'error'}`, 'bad');
    } finally {
      modeLockRef.current = false;
      if (mountedRef.current) setModeBusy(false);
    }
  }, [currentMode, modes, onNotify]);

  const handleTogglePause = useCallback(async () => {
    if (pauseLockRef.current) return;
    pauseLockRef.current = true;
    setPauseBusy(true);
    try {
      await toggleAgencyPause();
      const nextSnap = await getAgencySnapshot();
      if (mountedRef.current) {
        setSnapshot(nextSnap || {});
        const nowPaused = Boolean(nextSnap?.config?.paused ?? nextSnap?.paused);
        onNotify?.(nowPaused ? 'Agency paused (Kill Switch active).' : 'Agency resumed.', nowPaused ? 'warn' : 'good');
      }
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Pause toggle failed: ${err?.message || 'error'}`, 'bad');
    } finally {
      pauseLockRef.current = false;
      if (mountedRef.current) setPauseBusy(false);
    }
  }, [onNotify]);

  const handleSyncCare = useCallback(async () => {
    if (syncLockRef.current) return;
    syncLockRef.current = true;
    setSyncingCare(true);
    try {
      const res = await syncCustomerCareTickets();
      const nextSnap = await getAgencySnapshot();
      if (mountedRef.current) {
        setSnapshot(nextSnap || {});
        const count = Array.isArray(res) ? res.length : Number(res?.added ?? res?.synced ?? 0);
        onNotify?.(
          count > 0 ? `Synced ${count} customer care ticket(s).` : 'Customer care inbox is up to date.',
          'good',
        );
      }
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Customer care sync failed: ${err?.message || 'error'}`, 'bad');
    } finally {
      syncLockRef.current = false;
      if (mountedRef.current) setSyncingCare(false);
    }
  }, [onNotify]);

  const hasModels = Array.isArray(models) && models.length > 0;

  return (
    <div data-testid="cybeni-agency-workspace" className="flex flex-col flex-1 min-w-0 min-h-0 bg-slate-950 text-slate-100 overflow-hidden">
      {/* Global Agency Control Bar */}
      <div className="px-3 py-2 bg-slate-900/90 border-b border-slate-800 flex flex-wrap items-center gap-2 shrink-0">
        <div className="flex items-center gap-2 mr-2">
          <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-purple-600/40 to-cyan-500/30 border border-purple-500/40 flex items-center justify-center shrink-0">
            <Layers className="w-4 h-4 text-cyan-300" />
          </div>
          <div>
            <div className="text-[12px] font-bold text-white leading-tight">Tri-AI Sovereign Agency</div>
            <div className="text-[10px] text-slate-400 leading-tight">Nova (CEO) · Aura (CMO) · Cybeni (CTO)</div>
          </div>
        </div>

        {/* Autonomy Mode Selector */}
        <div className="flex items-center rounded-lg border border-slate-700 bg-slate-950 p-0.5">
          {modes.map((m) => {
            const active = currentMode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                disabled={modeBusy}
                title={m.hint || m.label}
                onClick={() => handleModeChange(m.id)}
                className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors disabled:opacity-50 ${
                  active
                    ? m.id === 'autonomous'
                      ? 'bg-amber-600/30 border border-amber-500/50 text-amber-200'
                      : m.id === 'staged_auto'
                        ? 'bg-cyan-600/30 border border-cyan-500/50 text-cyan-200'
                        : 'bg-purple-600/30 border border-purple-500/50 text-purple-200'
                    : 'text-slate-400 hover:text-white border border-transparent'
                }`}
              >
                {m.label}
              </button>
            );
          })}
        </div>

        {/* Global Kill Switch / Pause */}
        <button
          type="button"
          data-testid="agency-pause-toggle"
          disabled={pauseBusy}
          onClick={handleTogglePause}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-semibold transition-colors disabled:opacity-50 ${
            isPaused
              ? 'bg-rose-950/70 border-rose-500/70 text-rose-200 hover:bg-rose-900/60'
              : 'bg-emerald-950/50 border-emerald-600/50 text-emerald-200 hover:bg-emerald-900/40'
          }`}
          title="Global Kill Switch — immediately pauses scheduled & autonomous agency execution"
        >
          {isPaused ? <PlayCircle className="w-3.5 h-3.5" /> : <PauseCircle className="w-3.5 h-3.5" />}
          <span>{isPaused ? 'Agency Paused (Resume)' : 'Agency Active (Kill Switch)'}</span>
        </button>

        {/* Air-Gap & Fallback Indicator */}
        <div className="flex items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[10.5px] font-medium ${
              airGapped
                ? 'bg-amber-950/40 border-amber-600/50 text-amber-200'
                : 'bg-slate-950 border-slate-700 text-slate-300'
            }`}
            title={airGapped ? 'Air-Gapped Mode: external cloud AI & webhooks are blocked' : 'Local + configured external channels active'}
          >
            {airGapped ? <WifiOff className="w-3 h-3" /> : <ShieldCheck className="w-3 h-3 text-emerald-400" />}
            {airGapped ? 'Air-Gap Enforced' : 'Online Policy'}
          </span>

          {!hasModels && (
            <span
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-700 bg-slate-950 text-slate-300 text-[10.5px]"
              title="No local or cloud AI models detected; deterministic heuristic fallback active"
            >
              <Cpu className="w-3 h-3 text-amber-300" />
              Heuristic Fallback
            </span>
          )}
        </div>

        {/* KPI Pills */}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSubTab('tasks')}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-slate-950 border border-slate-800 text-[10.5px] text-slate-300 hover:border-slate-700"
          >
            <CheckCircle2 className="w-3 h-3 text-emerald-400" />
            <span>Done:</span>
            <strong className="text-white">{kpis.tasksDone}</strong>
            {kpis.runningTasks > 0 && (
              <span className="ml-1 text-cyan-300">({kpis.runningTasks} running)</span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setSubTab('channels')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[10.5px] ${
              kpis.pendingApprovals > 0
                ? 'bg-amber-950/40 border-amber-500/50 text-amber-200'
                : 'bg-slate-950 border-slate-800 text-slate-300'
            }`}
          >
            <Clock className="w-3 h-3" />
            <span>Approvals:</span>
            <strong>{kpis.pendingApprovals}</strong>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('channels')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[10.5px] ${
              kpis.openTickets > 0
                ? 'bg-cyan-950/40 border-cyan-600/50 text-cyan-200'
                : 'bg-slate-950 border-slate-800 text-slate-300'
            }`}
          >
            <Inbox className="w-3 h-3" />
            <span>Open Tickets:</span>
            <strong>{kpis.openTickets}</strong>
          </button>

          <span className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-slate-950 border border-slate-800 text-[10.5px] text-slate-300">
            <DollarSign className="w-3 h-3 text-emerald-400" />
            <span>Spend:</span>
            <strong className="text-white">${kpis.spendTodayUsd.toFixed(2)}</strong>
          </span>

          <button
            type="button"
            onClick={handleSyncCare}
            disabled={syncingCare}
            title="Sync sovereign inbox & commerce orders into Customer Care Desk"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-700 bg-slate-950 text-[10.5px] text-slate-300 hover:text-white disabled:opacity-40"
          >
            <RefreshCw className={`w-3 h-3 ${syncingCare ? 'animate-spin' : ''}`} />
            <span>Sync Care</span>
          </button>
        </div>
      </div>

      {/* Paused Warning Banner */}
      {isPaused && (
        <div className="px-3 py-1.5 bg-rose-950/50 border-b border-rose-800/70 flex items-center gap-2 text-[11px] text-rose-200 shrink-0">
          <ShieldAlert className="w-3.5 h-3.5 shrink-0 text-rose-400" />
          <span>Global Kill Switch is active. Automated schedules and autonomous outbound dispatches are halted until resumed.</span>
        </div>
      )}

      {/* Sub-Tabs Navigation */}
      <div className="px-3 bg-slate-900/60 border-b border-slate-800 flex items-center gap-1 overflow-x-auto shrink-0">
        {SUB_TABS.map((tab) => {
          const Icon = tab.icon;
          const active = subTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              data-testid={tab.testId}
              onClick={() => setSubTab(tab.id)}
              className={`flex items-center gap-1.5 px-3 py-2 text-[11.5px] font-medium border-b-2 transition-colors whitespace-nowrap ${
                active
                  ? 'border-cyan-400 text-white bg-slate-800/40'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
              {tab.id === 'channels' && (kpis.pendingApprovals + kpis.openTickets) > 0 && (
                <span className="px-1.5 py-0.2 rounded-full bg-amber-500/20 text-amber-200 text-[10px] font-bold">
                  {kpis.pendingApprovals + kpis.openTickets}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Active Sub-Tab Body */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3">
        {loading && !snapshot ? (
          <div className="h-full flex items-center justify-center text-slate-400 text-xs gap-2">
            <Activity className="w-4 h-4 animate-pulse text-cyan-400" />
            Initializing Tri-AI Sovereign Agency…
          </div>
        ) : (
          <>
            {subTab === 'mission' && (
              <MissionControlTab
                snapshot={snapshot || {}}
                projects={projects}
                activeSlug={activeSlug}
                models={models}
                roles={roles}
                airGapped={airGapped}
                onRefreshProjects={onRefreshProjects}
                onOpenProject={onOpenProject}
                onSwitchTab={setSubTab}
                onNotify={onNotify}
              />
            )}
            {subTab === 'tasks' && (
              <TaskQueueTab
                snapshot={snapshot || {}}
                projects={projects}
                activeSlug={activeSlug}
                models={models}
                roles={roles}
                onOpenProject={onOpenProject}
                onNotify={onNotify}
              />
            )}
            {subTab === 'bots' && (
              <BuildABotTab
                snapshot={snapshot || {}}
                models={models}
                onNotify={onNotify}
              />
            )}
            {subTab === 'qa' && (
              <QaAndExeLabTab
                snapshot={snapshot || {}}
                projects={projects}
                activeSlug={activeSlug}
                files={files}
                roles={roles}
                onProjectUpdated={onProjectUpdated}
                onOpenProject={onOpenProject}
                onNotify={onNotify}
              />
            )}
            {subTab === 'channels' && (
              <ChannelsAndCareTab
                snapshot={snapshot || {}}
                airGapped={airGapped}
                onNotify={onNotify}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
