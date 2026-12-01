import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarClock, CheckCircle2, ChevronDown, ChevronRight, Clock, ExternalLink,
  Loader2, Moon, Pause, Play, Plus, ShieldCheck, Square, Trash2, XCircle,
} from 'lucide-react';
import {
  CORE_DIRECTOR_IDS,
  TASK_TYPES,
  createTask,
  updateTask,
  deleteTask,
  updateAgencyConfig,
} from '../../../../services/agency/agencyStore.js';
import {
  PREPROMPT_TEMPLATES,
  parseCronExpression,
  computeNextRunAt,
  createAgencySchedule,
  toggleScheduleEnabled,
  removeAgencySchedule,
  runScheduleNow,
} from '../../../../services/agency/cronScheduler.js';
import * as triAiTriage from '../../../../services/agency/triAiTriage.js';

const STATUS_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'staged', label: 'Staged' },
  { id: 'running', label: 'Running' },
  { id: 'qa_verifying', label: 'QA Verifying' },
  { id: 'awaiting_approval', label: 'Awaiting Approval' },
  { id: 'done', label: 'Done' },
  { id: 'failed', label: 'Failed' },
];

const DEFAULT_TASK_TYPES = [
  { id: 'build_app', label: 'Build / Edit App' },
  { id: 'qa_audit', label: 'Browser QA Audit' },
  { id: 'native_exe_qa', label: 'Native .exe Test-Drive' },
  { id: 'marketing_campaign', label: 'Marketing / Outbound Campaign' },
  { id: 'customer_care', label: 'Customer Care Triage' },
  { id: 'pc_diagnostics', label: 'Safe PC Diagnostics' },
];

function normalizeTaskTypes(raw) {
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((item) =>
      typeof item === 'string'
        ? { id: item, label: item.replace(/_/g, ' ') }
        : { id: item.id || item.value || item.type, label: item.label || item.name || item.id },
    );
  }
  if (raw && typeof raw === 'object') {
    const entries = Object.entries(raw);
    if (entries.length > 0) {
      return entries.map(([k, v]) =>
        typeof v === 'string'
          ? { id: v, label: v.replace(/_/g, ' ') }
          : { id: v?.id || k, label: v?.label || k },
      );
    }
  }
  return DEFAULT_TASK_TYPES;
}

function normalizeTemplates(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    return Object.entries(raw).map(([id, val]) => ({ id, ...(val || {}) }));
  }
  return [];
}

function statusBadgeStyle(status) {
  switch (status) {
    case 'done':
      return 'bg-emerald-950/50 border-emerald-600/50 text-emerald-200';
    case 'running':
    case 'qa_verifying':
      return 'bg-cyan-950/60 border-cyan-500/60 text-cyan-200';
    case 'awaiting_approval':
      return 'bg-amber-950/50 border-amber-500/60 text-amber-200';
    case 'failed':
    case 'cancelled':
      return 'bg-rose-950/50 border-rose-600/50 text-rose-200';
    default:
      return 'bg-slate-900 border-slate-700 text-slate-300';
  }
}

export default function TaskQueueTab({
  snapshot,
  projects = [],
  activeSlug = null,
  roles = {},
  onOpenProject,
  onNotify,
}) {
  const snapTasks = snapshot?.tasks;
  const snapSchedules = snapshot?.schedules;
  const snapBots = snapshot?.bots;
  const tasks = useMemo(() => (Array.isArray(snapTasks) ? snapTasks : []), [snapTasks]);
  const schedules = useMemo(() => (Array.isArray(snapSchedules) ? snapSchedules : []), [snapSchedules]);
  const bots = useMemo(() => (Array.isArray(snapBots) ? snapBots : []), [snapBots]);
  const taskTypes = useMemo(() => normalizeTaskTypes(TASK_TYPES), []);
  const templates = useMemo(() => normalizeTemplates(PREPROMPT_TEMPLATES), []);

  const [statusFilter, setStatusFilter] = useState('all');
  const [showStageForm, setShowStageForm] = useState(false);
  const [expandedProofs, setExpandedProofs] = useState({});
  const [runningTaskIds, setRunningTaskIds] = useState({});
  const [runningScheduleIds, setRunningScheduleIds] = useState({});

  const [taskForm, setTaskForm] = useState({
    title: '',
    prompt: '',
    type: taskTypes[0]?.id || 'build_app',
    projectSlug: activeSlug || '',
    assignedBotId: bots[0]?.id || CORE_DIRECTOR_IDS?.NOVA || 'dir_nova',
  });

  const [schedForm, setSchedForm] = useState({
    title: '',
    kind: 'cron', // 'cron' | 'interval' | 'once'
    cronExpr: '0 9 * * *',
    intervalMinutes: 60,
    runAt: '',
    taskType: taskTypes[0]?.id || 'qa_audit',
    projectSlug: activeSlug || '',
    assignedBotId: bots[0]?.id || CORE_DIRECTOR_IDS?.CYBENI || 'dir_cybeni',
    prompt: '',
    ignoreQuietHours: false,
  });

  const configQuiet = snapshot?.config?.quietHours || {};
  const [quietOverride, setQuietOverride] = useState(null);
  const [savingQuiet, setSavingQuiet] = useState(false);
  const quietEnabled = quietOverride?.enabled ?? Boolean(configQuiet.enabled);
  const quietStartHour = quietOverride?.startHour ?? Number(configQuiet.startHour ?? 22);
  const quietEndHour = quietOverride?.endHour ?? Number(configQuiet.endHour ?? 7);

  const mountedRef = useRef(true);
  const taskLocksRef = useRef(new Set());
  const schedLocksRef = useRef(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const effectiveTaskSlug = useMemo(() => {
    if (!taskForm.projectSlug) return '';
    if (projects.length === 0 || projects.some(p => p.slug === taskForm.projectSlug)) return taskForm.projectSlug;
    return activeSlug || '';
  }, [activeSlug, projects, taskForm.projectSlug]);

  const effectiveSchedSlug = useMemo(() => {
    if (!schedForm.projectSlug) return '';
    if (projects.length === 0 || projects.some(p => p.slug === schedForm.projectSlug)) return schedForm.projectSlug;
    return activeSlug || '';
  }, [activeSlug, projects, schedForm.projectSlug]);

  const statusCounts = useMemo(() => {
    const counts = { all: tasks.length };
    for (const f of STATUS_FILTERS) {
      if (f.id !== 'all') counts[f.id] = 0;
    }
    for (const t of tasks) {
      const s = t?.status || 'staged';
      counts[s] = (counts[s] || 0) + 1;
    }
    return counts;
  }, [tasks]);

  const filteredTasks = useMemo(() => {
    if (statusFilter === 'all') return tasks;
    return tasks.filter(t => (t?.status || 'staged') === statusFilter);
  }, [statusFilter, tasks]);

  const cronPreview = useMemo(() => {
    if (schedForm.kind !== 'cron') {
      if (schedForm.kind === 'interval') {
        const mins = Math.max(1, Math.min(10080, Math.floor(Number(schedForm.intervalMinutes) || 0)));
        try {
          const next = computeNextRunAt({ kind: 'interval', intervalMinutes: mins });
          return { valid: true, nextAt: next };
        } catch {
          return { valid: true, nextAt: null, label: `Every ${mins} minute(s)` };
        }
      }
      if (schedForm.kind === 'once') {
        const ts = schedForm.runAt ? new Date(schedForm.runAt).getTime() : NaN;
        if (!Number.isFinite(ts)) {
          return { valid: false, error: 'Pick a future date & time.' };
        }
        return { valid: true, nextAt: ts };
      }
      return { valid: true, nextAt: null };
    }

    const expr = String(schedForm.cronExpr || '').trim();
    if (!expr) return { valid: false, error: 'Cron expression required (e.g. 0 9 * * *).' };
    try {
      const parsed = parseCronExpression(expr);
      if (parsed === false || parsed?.valid === false || parsed?.error) {
        return { valid: false, error: parsed?.error || 'Invalid 5-field cron expression.' };
      }
      const nextAt = computeNextRunAt({ kind: 'cron', cronExpr: expr, expr });
      return { valid: true, nextAt };
    } catch (err) {
      return { valid: false, error: err?.message || 'Invalid cron expression.' };
    }
  }, [schedForm.cronExpr, schedForm.intervalMinutes, schedForm.kind, schedForm.runAt]);

  const handleStageTask = useCallback(async (e) => {
    e?.preventDefault();
    const title = taskForm.title.trim().slice(0, 120);
    const prompt = taskForm.prompt.trim();
    if (!title || !prompt) {
      onNotify?.('Both task title and prompt are required.', 'warn');
      return;
    }
    try {
      await createTask({
        title,
        prompt,
        type: taskForm.type,
        projectSlug: effectiveTaskSlug || '',
        botId: taskForm.assignedBotId || 'dir_nova',
        status: 'staged',
      });
      if (!mountedRef.current) return;
      setTaskForm(prev => ({ ...prev, title: '', prompt: '' }));
      setShowStageForm(false);
      onNotify?.(`Staged task "${title}".`, 'good');
    } catch (err) {
      onNotify?.(`Failed to stage task: ${err?.message || 'error'}`, 'bad');
    }
  }, [effectiveTaskSlug, onNotify, taskForm]);

  const handleRunTask = useCallback(async (task) => {
    if (!task?.id || taskLocksRef.current.has(task.id)) return;
    taskLocksRef.current.add(task.id);
    setRunningTaskIds(prev => ({ ...prev, [task.id]: true }));
    try {
      const res = await triAiTriage.executeAgencyTask(task.id, { roles });
      if (!mountedRef.current) return;
      onNotify?.(
        res?.ok === false
          ? `Task "${task.title}" finished with warnings: ${res?.error || 'check diagnostics'}`
          : `Executed task "${task.title}".`,
        res?.ok === false ? 'warn' : 'good',
      );
    } catch (err) {
      if (mountedRef.current) {
        onNotify?.(`Task execution failed: ${err?.message || 'error'}`, 'bad');
      }
    } finally {
      taskLocksRef.current.delete(task.id);
      if (mountedRef.current) {
        setRunningTaskIds(prev => {
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
      }
    }
  }, [onNotify, roles]);

  const handleCancelTask = useCallback(async (taskId) => {
    try {
      if (typeof triAiTriage.cancelAgencyTask === 'function') {
        await triAiTriage.cancelAgencyTask(taskId);
      } else {
        await updateTask(taskId, { status: 'cancelled' });
      }
      if (mountedRef.current) onNotify?.('Task cancelled.', 'info');
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Cancel failed: ${err?.message || 'error'}`, 'bad');
    }
  }, [onNotify]);

  const handleDeleteTask = useCallback(async (taskId) => {
    try {
      await deleteTask(taskId);
      onNotify?.('Task removed.', 'info');
    } catch (err) {
      onNotify?.(`Delete failed: ${err?.message || 'error'}`, 'bad');
    }
  }, [onNotify]);

  const applyTemplate = useCallback((tpl) => {
    setSchedForm((prev) => ({
      ...prev,
      title: tpl.title || tpl.label || prev.title,
      kind: tpl.kind || 'cron',
      cronExpr: tpl.cronExpr || tpl.cron || prev.cronExpr,
      intervalMinutes: tpl.intervalMinutes || prev.intervalMinutes,
      taskType: tpl.taskType || tpl.type || prev.taskType,
      assignedBotId: tpl.assignedBotId || tpl.botId || prev.assignedBotId,
      prompt: tpl.prompt || '',
    }));
    onNotify?.(`Loaded template "${tpl.title || tpl.label || tpl.id}".`, 'info');
  }, [onNotify]);

  const handleCreateSchedule = useCallback(async (e) => {
    e?.preventDefault();
    const title = schedForm.title.trim().slice(0, 120);
    const prompt = schedForm.prompt.trim();
    if (!title || !prompt) {
      onNotify?.('Schedule title and prompt are required.', 'warn');
      return;
    }
    if (!cronPreview.valid) {
      onNotify?.(cronPreview.error || 'Fix schedule timing before saving.', 'warn');
      return;
    }
    if (schedForm.kind === 'once') {
      const ts = schedForm.runAt ? new Date(schedForm.runAt).getTime() : NaN;
      if (!Number.isFinite(ts) || ts <= Date.now()) {
        onNotify?.('One-shot schedule date & time must be in the future.', 'warn');
        return;
      }
    }

    const intervalMinutes = Math.max(1, Math.min(10080, Math.floor(Number(schedForm.intervalMinutes) || 60)));

    try {
      await createAgencySchedule({
        name: title,
        kind: schedForm.kind,
        cronExpr: schedForm.kind === 'cron' ? schedForm.cronExpr.trim() : undefined,
        intervalMinutes: schedForm.kind === 'interval' ? intervalMinutes : undefined,
        runAt: schedForm.kind === 'once' && schedForm.runAt ? new Date(schedForm.runAt).getTime() : undefined,
        taskType: schedForm.taskType,
        projectSlug: effectiveSchedSlug || '',
        botId: schedForm.assignedBotId || CORE_DIRECTOR_IDS?.CYBENI || 'dir_cybeni',
        prompt,
        enabled: true,
        ignoreQuietHours: Boolean(schedForm.ignoreQuietHours),
      });
      if (!mountedRef.current) return;
      setSchedForm(prev => ({ ...prev, title: '', prompt: '' }));
      onNotify?.(`Created schedule "${title}".`, 'good');
    } catch (err) {
      onNotify?.(`Failed to create schedule: ${err?.message || 'error'}`, 'bad');
    }
  }, [cronPreview, effectiveSchedSlug, onNotify, schedForm]);

  const handleSaveQuietHours = useCallback(async () => {
    const startHour = Math.max(0, Math.min(23, Math.floor(Number(quietStartHour) || 0)));
    const endHour = Math.max(0, Math.min(23, Math.floor(Number(quietEndHour) || 0)));
    setSavingQuiet(true);
    try {
      await updateAgencyConfig({
        quietHours: {
          enabled: Boolean(quietEnabled),
          startHour,
          endHour,
        },
      });
      if (!mountedRef.current) return;
      setQuietOverride(null);
      onNotify?.(
        quietEnabled ? `Saved Quiet Hours (${startHour}:00 - ${endHour}:00).` : 'Quiet Hours disabled.',
        'good',
      );
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Failed to save Quiet Hours: ${err?.message || 'error'}`, 'bad');
    } finally {
      if (mountedRef.current) setSavingQuiet(false);
    }
  }, [onNotify, quietEnabled, quietEndHour, quietStartHour]);

  const handleRunScheduleNow = useCallback(async (sched) => {
    if (!sched?.id || schedLocksRef.current.has(sched.id)) return;
    schedLocksRef.current.add(sched.id);
    setRunningScheduleIds(prev => ({ ...prev, [sched.id]: true }));
    try {
      await runScheduleNow(sched.id);
      if (mountedRef.current) onNotify?.(`Executed schedule "${sched.name || sched.title || sched.taskType}".`, 'good');
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Schedule run failed: ${err?.message || 'error'}`, 'bad');
    } finally {
      schedLocksRef.current.delete(sched.id);
      if (mountedRef.current) {
        setRunningScheduleIds(prev => {
          const next = { ...prev };
          delete next[sched.id];
          return next;
        });
      }
    }
  }, [onNotify]);

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 max-w-7xl mx-auto">
      {/* Left/Top: Task Queue & Manual Staging */}
      <section className="xl:col-span-7 space-y-3">
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-xs font-bold uppercase tracking-wider text-white">Task Queue &amp; Manual Staging</h2>
              <p className="text-[11px] text-slate-400">
                Inspect staged, active, and verified tasks with execution proofs.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowStageForm(s => !s)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-purple-600/30 border border-purple-500/50 text-purple-100 text-[11px] font-semibold hover:bg-purple-600/40"
            >
              <Plus className="w-3.5 h-3.5" />
              Stage Pre-Prompted Task
            </button>
          </div>

          {showStageForm && (
            <form onSubmit={handleStageTask} className="rounded-lg border border-slate-700 bg-slate-950 p-3 space-y-2.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">Task Title</label>
                  <input
                    type="text"
                    value={taskForm.title}
                    onChange={(e) => setTaskForm(f => ({ ...f, title: e.target.value }))}
                    placeholder="e.g. Harden Checkout Validation"
                    className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11.5px] text-white"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">Task Type</label>
                  <select
                    value={taskForm.type}
                    onChange={(e) => setTaskForm(f => ({ ...f, type: e.target.value }))}
                    className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11.5px] text-white"
                  >
                    {taskTypes.map((t) => (
                      <option key={t.id} value={t.id}>{t.label}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">Project Slug</label>
                  <select
                    value={effectiveTaskSlug}
                    onChange={(e) => setTaskForm(f => ({ ...f, projectSlug: e.target.value }))}
                    className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11.5px] text-white"
                  >
                    <option value="">(OS-Wide / No Project)</option>
                    {projects.map((p) => (
                      <option key={p.slug} value={p.slug}>{p.name} ({p.slug})</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">Assigned Bot / Director</label>
                  <select
                    value={taskForm.assignedBotId}
                    onChange={(e) => setTaskForm(f => ({ ...f, assignedBotId: e.target.value }))}
                    className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11.5px] text-white"
                  >
                    {bots.length === 0 && <option value={CORE_DIRECTOR_IDS?.NOVA || 'dir_nova'}>Nova</option>}
                    {bots.map((b) => (
                      <option key={b.id} value={b.id}>{b.name} ({b.role || 'bot'})</option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-[10px] text-slate-400 mb-1">Task Prompt</label>
                <textarea
                  rows={2}
                  value={taskForm.prompt}
                  onChange={(e) => setTaskForm(f => ({ ...f, prompt: e.target.value }))}
                  placeholder="Exact instructions for the assigned bot..."
                  className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-[11.5px] text-white"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setShowStageForm(false)} className="px-2.5 py-1 rounded border border-slate-700 text-[11px] text-slate-300">
                  Cancel
                </button>
                <button type="submit" className="px-3 py-1 rounded bg-purple-600 text-white text-[11px] font-semibold">
                  Stage Task
                </button>
              </div>
            </form>
          )}

          {/* Status Filter Pills */}
          <div className="flex flex-wrap gap-1">
            {STATUS_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setStatusFilter(f.id)}
                className={`px-2 py-1 rounded-md border text-[10.5px] font-medium transition-colors ${
                  statusFilter === f.id
                    ? 'bg-cyan-600/30 border-cyan-500/60 text-cyan-100'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                {f.label} <span className="text-slate-500">({statusCounts[f.id] || 0})</span>
              </button>
            ))}
          </div>

          {/* Task Cards */}
          {filteredTasks.length === 0 ? (
            <div className="py-8 text-center text-[11.5px] text-slate-400 border border-dashed border-slate-800 rounded-lg">
              No tasks in "{statusFilter}" view. Stage a task manually or launch a mission.
            </div>
          ) : (
            <div className="space-y-2 max-h-[580px] overflow-y-auto pr-1">
              {filteredTasks.map((task) => {
                const status = task.status || 'staged';
                const isRunning = Boolean(runningTaskIds[task.id]) || status === 'running' || status === 'qa_verifying';
                const proofOpen = Boolean(expandedProofs[task.id]);
                const proofPayload = task.proof || task.diagnostics || task.result || (task.verificationSummary ? { summary: task.verificationSummary } : null);
                const execMode = task.executionMode || proofPayload?.executionMode;
                const qaBadge = task.qaResult?.status
                  || (task.qaResult?.passed === true ? 'pass' : task.qaResult?.passed === false ? 'fail' : null)
                  || (status === 'done' && task.verificationSummary ? 'pass' : null);

                return (
                  <div key={task.id} className="rounded-lg border border-slate-800 bg-slate-950/80 p-3 space-y-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[12px] font-semibold text-white">{task.title}</span>
                          <span className={`px-1.5 py-0.2 rounded border text-[9.5px] font-semibold ${statusBadgeStyle(status)}`}>
                            {status}
                          </span>
                          <span className="px-1.5 py-0.2 rounded bg-slate-900 border border-slate-700 text-[9.5px] text-slate-300">
                            {task.type || 'task'}
                          </span>
                          {execMode && (
                            <span className="px-1.5 py-0.2 rounded bg-purple-950/40 border border-purple-700/50 text-[9.5px] text-purple-200">
                              {execMode}
                            </span>
                          )}
                          {qaBadge && (
                            <span className={`inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded border text-[9.5px] ${
                              qaBadge === 'pass' || qaBadge === 'passed'
                                ? 'bg-emerald-950/40 border-emerald-600/50 text-emerald-200'
                                : 'bg-rose-950/40 border-rose-600/50 text-rose-200'
                            }`}>
                              {qaBadge === 'pass' || qaBadge === 'passed' ? <CheckCircle2 className="w-2.5 h-2.5" /> : <XCircle className="w-2.5 h-2.5" />}
                              QA: {qaBadge}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400 mt-1 line-clamp-2">{task.prompt}</div>
                        <div className="flex flex-wrap items-center gap-3 mt-1 text-[10px] text-slate-500">
                          <span>Bot: <strong className="text-slate-300">{task.botId || task.assignedBotId || 'dir_nova'}</strong></span>
                          {task.projectSlug && (
                            <button
                              type="button"
                              onClick={() => onOpenProject?.(task.projectSlug)}
                              className="inline-flex items-center gap-1 text-cyan-400 hover:text-cyan-200"
                            >
                              <ExternalLink className="w-2.5 h-2.5" /> {task.projectSlug}
                            </button>
                          )}
                          {task.updatedAt && <span>{new Date(task.updatedAt).toLocaleString()}</span>}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={isRunning}
                          onClick={() => handleRunTask(task)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded bg-cyan-700/30 border border-cyan-600/50 text-cyan-100 text-[10.5px] hover:bg-cyan-700/50 disabled:opacity-40"
                        >
                          {isRunning ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                          Run Now
                        </button>
                        {(status === 'staged' || status === 'running' || status === 'awaiting_approval') && (
                          <button
                            type="button"
                            onClick={() => handleCancelTask(task.id)}
                            title="Cancel task"
                            className="p-1 rounded border border-slate-700 text-amber-300 hover:bg-slate-800"
                          >
                            <Square className="w-3 h-3" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleDeleteTask(task.id)}
                          title="Delete task"
                          className="p-1 rounded border border-slate-700 text-slate-400 hover:text-rose-300 hover:border-rose-700"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>

                    {(proofPayload || task.error || task.lastError) && (
                      <div>
                        <button
                          type="button"
                          onClick={() => setExpandedProofs(p => ({ ...p, [task.id]: !p[task.id] }))}
                          className="inline-flex items-center gap-1 text-[10.5px] text-slate-400 hover:text-white"
                        >
                          {proofOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                          <ShieldCheck className="w-3 h-3 text-emerald-400" />
                          Execution Proof &amp; Diagnostics
                        </button>
                        {proofOpen && (
                          <pre className="mt-1.5 max-h-48 overflow-auto rounded bg-slate-900 border border-slate-800 p-2 font-mono text-[10px] text-slate-300">
                            {JSON.stringify({ executionMode: execMode, qaResult: task.qaResult, error: task.error || task.lastError, proof: proofPayload }, null, 2)}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Right/Bottom: Timed Prompt Scheduler */}
      <section className="xl:col-span-5 space-y-3">
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-3">
          <div>
            <h2 className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
              <CalendarClock className="w-4 h-4 text-cyan-400" />
              Timed Prompt Scheduler
            </h2>
            <p className="text-[11px] text-slate-400">
              Schedule recurring cron prompts, intervals, or one-shot jobs with quiet-hour gating.
            </p>
          </div>

          {/* 1-Click Pre-Prompt Template Loader */}
          {templates.length > 0 && (
            <div className="space-y-1">
              <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
                1-Click Pre-Prompt Templates
              </div>
              <div className="flex flex-wrap gap-1.5">
                {templates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => applyTemplate(tpl)}
                    className="px-2 py-1 rounded border border-slate-700 bg-slate-950 text-[10.5px] text-cyan-200 hover:border-cyan-500/60"
                  >
                    {tpl.title || tpl.label || tpl.id}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Create Schedule Form */}
          <form onSubmit={handleCreateSchedule} className="rounded-lg border border-slate-800 bg-slate-950 p-3 space-y-2.5">
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">Schedule Title</label>
              <input
                type="text"
                value={schedForm.title}
                onChange={(e) => setSchedForm(f => ({ ...f, title: e.target.value }))}
                placeholder="e.g. Nightly QA & Inbox Sweep"
                className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11.5px] text-white"
              />
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block text-[10px] text-slate-400 mb-1">Kind</label>
                <select
                  value={schedForm.kind}
                  onChange={(e) => setSchedForm(f => ({ ...f, kind: e.target.value }))}
                  className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11px] text-white"
                >
                  <option value="cron">Cron</option>
                  <option value="interval">Interval</option>
                  <option value="once">Once</option>
                </select>
              </div>
              <div className="col-span-2">
                {schedForm.kind === 'cron' && (
                  <>
                    <label className="block text-[10px] text-slate-400 mb-1">Cron Expression (5-field)</label>
                    <input
                      type="text"
                      value={schedForm.cronExpr}
                      onChange={(e) => setSchedForm(f => ({ ...f, cronExpr: e.target.value }))}
                      placeholder="0 9 * * *"
                      className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 font-mono text-[11px] text-white"
                    />
                  </>
                )}
                {schedForm.kind === 'interval' && (
                  <>
                    <label className="block text-[10px] text-slate-400 mb-1">Every N Minutes</label>
                    <input
                      type="number"
                      min={1}
                      max={10080}
                      value={schedForm.intervalMinutes}
                      onChange={(e) => setSchedForm(f => ({ ...f, intervalMinutes: e.target.value }))}
                      className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11px] text-white"
                    />
                  </>
                )}
                {schedForm.kind === 'once' && (
                  <>
                    <label className="block text-[10px] text-slate-400 mb-1">Run At</label>
                    <input
                      type="datetime-local"
                      value={schedForm.runAt}
                      onChange={(e) => setSchedForm(f => ({ ...f, runAt: e.target.value }))}
                      className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11px] text-white"
                    />
                  </>
                )}
              </div>
            </div>

            {/* Live Next-Run Preview */}
            <div className={`px-2 py-1 rounded border text-[10.5px] flex items-center gap-1.5 ${
              cronPreview.valid
                ? 'bg-emerald-950/30 border-emerald-700/50 text-emerald-200'
                : 'bg-rose-950/30 border-rose-700/50 text-rose-200'
            }`}>
              <Clock className="w-3 h-3 shrink-0" />
              {cronPreview.valid ? (
                <span>
                  Next run:{' '}
                  <strong>
                    {cronPreview.nextAt ? new Date(cronPreview.nextAt).toLocaleString() : (cronPreview.label || 'Computed on save')}
                  </strong>
                </span>
              ) : (
                <span>{cronPreview.error}</span>
              )}
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block text-[10px] text-slate-400 mb-1">Task Type</label>
                <select
                  value={schedForm.taskType}
                  onChange={(e) => setSchedForm(f => ({ ...f, taskType: e.target.value }))}
                  className="w-full bg-slate-900 border border-slate-700 rounded px-1.5 py-1 text-[11px] text-white"
                >
                  {taskTypes.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[10px] text-slate-400 mb-1">Project</label>
                <select
                  value={effectiveSchedSlug}
                  onChange={(e) => setSchedForm(f => ({ ...f, projectSlug: e.target.value }))}
                  className="w-full bg-slate-900 border border-slate-700 rounded px-1.5 py-1 text-[11px] text-white"
                >
                  <option value="">OS-Wide</option>
                  {projects.map(p => <option key={p.slug} value={p.slug}>{p.name}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[10px] text-slate-400 mb-1">Assigned Bot</label>
                <select
                  value={schedForm.assignedBotId}
                  onChange={(e) => setSchedForm(f => ({ ...f, assignedBotId: e.target.value }))}
                  className="w-full bg-slate-900 border border-slate-700 rounded px-1.5 py-1 text-[11px] text-white"
                >
                  {bots.length === 0 && <option value={CORE_DIRECTOR_IDS?.CYBENI || 'dir_cybeni'}>Cybeni</option>}
                  {bots.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </div>
            </div>

            <div>
              <label className="block text-[10px] text-slate-400 mb-1">Scheduled Prompt</label>
              <textarea
                rows={2}
                value={schedForm.prompt}
                onChange={(e) => setSchedForm(f => ({ ...f, prompt: e.target.value }))}
                placeholder="Prompt executed on schedule trigger..."
                className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-[11.5px] text-white"
              />
            </div>

            {/* Per-schedule Quiet Hours override + Save Schedule */}
            <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-800">
              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={schedForm.ignoreQuietHours}
                  onChange={(e) => setSchedForm(f => ({ ...f, ignoreQuietHours: e.target.checked }))}
                />
                <span>Run even during Quiet Hours</span>
              </label>
              <button
                type="submit"
                disabled={!cronPreview.valid || !schedForm.title.trim() || !schedForm.prompt.trim()}
                className="ml-auto px-3 py-1 rounded bg-cyan-600 text-white text-[11px] font-semibold hover:bg-cyan-500 disabled:opacity-40"
              >
                Save Schedule
              </button>
            </div>
          </form>

          {/* Dedicated Global Quiet Hours Bar */}
          <div className="rounded-lg border border-slate-800 bg-slate-950 p-2.5 flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={quietEnabled}
                onChange={(e) => setQuietOverride({ enabled: e.target.checked, startHour: quietStartHour, endHour: quietEndHour })}
              />
              <Moon className="w-3 h-3 text-indigo-300" />
              Global Quiet Hours
            </label>
            {quietEnabled && (
              <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                <input
                  type="number"
                  min={0}
                  max={23}
                  value={quietStartHour}
                  onChange={(e) => setQuietOverride({ enabled: quietEnabled, startHour: e.target.value, endHour: quietEndHour })}
                  className="w-14 bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 text-white"
                />
                <span>to</span>
                <input
                  type="number"
                  min={0}
                  max={23}
                  value={quietEndHour}
                  onChange={(e) => setQuietOverride({ enabled: quietEnabled, startHour: quietStartHour, endHour: e.target.value })}
                  className="w-14 bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 text-white"
                />
                <span>(0-23h)</span>
              </div>
            )}
            <button
              type="button"
              disabled={savingQuiet}
              onClick={handleSaveQuietHours}
              className="ml-auto px-2.5 py-1 rounded border border-indigo-600/50 bg-indigo-950/30 text-[10.5px] text-indigo-200 hover:bg-indigo-900/40 disabled:opacity-40"
            >
              {savingQuiet ? 'Saving…' : 'Save Quiet Hours'}
            </button>
          </div>

          {/* Existing Schedules List */}
          <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
            {schedules.length === 0 ? (
              <div className="py-5 text-center text-[11px] text-slate-500 border border-dashed border-slate-800 rounded-lg">
                No schedules saved yet. Load a template or create a timed prompt above.
              </div>
            ) : (
              schedules.map((s) => {
                const runningNow = Boolean(runningScheduleIds[s.id]);
                const enabled = s.enabled !== false;
                return (
                  <div key={s.id} className="rounded-lg border border-slate-800 bg-slate-950/80 p-2.5 text-[11px] space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-white truncate">{s.name || s.title}</span>
                          <span className={`px-1.5 py-0.2 rounded border text-[9.5px] ${
                            enabled
                              ? 'bg-emerald-950/40 border-emerald-700/50 text-emerald-200'
                              : 'bg-slate-900 border-slate-700 text-slate-400'
                          }`}>
                            {enabled ? 'Enabled' : 'Paused'}
                          </span>
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5">
                          {s.kind === 'cron' ? `Cron: ${s.cronExpr}` : s.kind === 'interval' ? `Every ${s.intervalMinutes}m` : 'One-shot'}
                          {s.ignoreQuietHours ? ' · Ignores Quiet Hours' : ''}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => toggleScheduleEnabled(s.id)}
                          title={enabled ? 'Pause schedule' : 'Enable schedule'}
                          className="p-1 rounded border border-slate-700 text-slate-300 hover:text-white"
                        >
                          {enabled ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                        </button>
                        <button
                          type="button"
                          disabled={runningNow}
                          onClick={() => handleRunScheduleNow(s)}
                          className="px-2 py-0.5 rounded border border-cyan-600/50 bg-cyan-950/30 text-cyan-200 text-[10px] hover:bg-cyan-900/40 disabled:opacity-40"
                        >
                          {runningNow ? 'Running…' : 'Run Now'}
                        </button>
                        <button
                          type="button"
                          onClick={() => removeAgencySchedule(s.id)}
                          title="Delete schedule"
                          className="p-1 rounded border border-slate-700 text-slate-400 hover:text-rose-300"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-slate-500">
                      <span>Bot: {s.botId || s.assignedBotId || 'dir_cybeni'}</span>
                      <span>Next: {s.nextRunAt ? new Date(s.nextRunAt).toLocaleString() : '—'}</span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
