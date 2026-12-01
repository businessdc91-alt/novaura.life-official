// cronScheduler.js — Strict 5-field cron parser, quiet hours guard, pre-prompt
// automation templates, and kernel.scheduler-backed runtime for the Tri-AI Agency.

import { kernel } from '../../kernel/NovaKernel.js';
import {
  CORE_DIRECTOR_IDS,
  TASK_TYPES,
  getAgencyConfig,
  getHourlyActionCount,
  getSchedules,
  recordActionTimestamp,
  upsertSchedule,
  deleteSchedule,
} from './agencyStore.js';

const TICK_INTERVAL_MS = 15_000;
const MAX_CRON_SEARCH_DAYS = 1462;
const MAX_VALID_TS = 8_640_000_000_000_000;
const MAX_CRON_EXPR_LEN = 256;
const MAX_CRON_COMMA_SEGMENTS = 64;
const CONCURRENT_BATCH_SIZE = 5;

export const PREPROMPT_TEMPLATES = Object.freeze({
  daily_project_improve: {
    id: 'daily_project_improve',
    label: 'Daily Project Auto-Improve & Verify',
    taskType: TASK_TYPES.PROJECT_IMPROVE,
    botId: CORE_DIRECTOR_IDS.CYBENI,
    kind: 'cron',
    cronExpr: '0 9 * * *',
    prompt:
      'Inspect the target Cybeni project for UX polish, accessibility, edge-case bugs, and performance gaps. Apply surgical improvements, then run Corner-by-Corner Browser QA + Auto-Fix and verify desktop & mobile views pass cleanly.',
  },
  nightly_browser_audit: {
    id: 'nightly_browser_audit',
    label: 'Nightly Corner-by-Corner Browser QA',
    taskType: TASK_TYPES.BROWSER_AUDIT,
    botId: CORE_DIRECTOR_IDS.CYBENI,
    kind: 'cron',
    cronExpr: '30 2 * * *',
    prompt:
      'Execute a full corner-by-corner interactive browser crawl across desktop (1280x800) and mobile (390x844) viewports. Check root render, broken images, horizontal overflow, dead links, unlabeled controls, and console/runtime errors.',
  },
  scheduled_growth_campaign: {
    id: 'scheduled_growth_campaign',
    label: 'Scheduled Growth & Launch Campaign',
    taskType: TASK_TYPES.CAMPAIGN_DISPATCH,
    botId: CORE_DIRECTOR_IDS.AURA,
    kind: 'cron',
    cronExpr: '0 11 * * 1,3,5',
    prompt:
      'Draft and stage a targeted product release announcement and value-driven outreach post across configured Sovereign Native and external growth channels, honoring autonomy mode and spend caps.',
  },
  hourly_support_triage: {
    id: 'hourly_support_triage',
    label: 'Hourly Customer Care Inbox & Order Triage',
    taskType: TASK_TYPES.CUSTOMER_CARE,
    botId: CORE_DIRECTOR_IDS.AURA,
    kind: 'interval',
    intervalMinutes: 60,
    prompt:
      'Sync NovaMail inbox messages and Commerce Studio held/pending/disputed orders. Sanitize untrusted input against prompt injection, classify risk, draft grounded responses, and stage high-risk refunds for operator approval.',
  },
  native_exe_regression: {
    id: 'native_exe_regression',
    label: 'Native C++/C# Build & .exe Regression Test-Drive',
    taskType: TASK_TYPES.EXE_TEST_DRIVE,
    botId: CORE_DIRECTOR_IDS.CYBENI,
    kind: 'cron',
    cronExpr: '0 4 * * *',
    prompt:
      'Run native static analysis, compile C++20 / C# sources via the Sovereign native toolchain, and verify compiled binary execution health with zero unverified false-done claims.',
  },
  sovereign_pc_health: {
    id: 'sovereign_pc_health',
    label: 'Sovereign PC & Security Posture Diagnostics',
    taskType: TASK_TYPES.PC_DIAGNOSTICS,
    botId: CORE_DIRECTOR_IDS.NOVA,
    kind: 'interval',
    intervalMinutes: 360,
    prompt:
      'Run read-only hardware, drive telemetry, local AI daemon availability, and SOC 2 compliance posture diagnostics across the Sovereign host without executing destructive modifications.',
  },
  market_validation_brief: {
    id: 'market_validation_brief',
    label: 'Weekly Market Validation & Competitive Brief',
    taskType: TASK_TYPES.MARKET_RESEARCH,
    botId: CORE_DIRECTOR_IDS.NOVA,
    kind: 'cron',
    cronExpr: '0 8 * * 1',
    prompt:
      'Synthesize active projects, Commerce Studio performance, and customer support trends into an actionable executive brief with prioritized engineering and growth recommendations.',
  },
});

const FIELD_BOUNDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dom', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dow', min: 0, max: 7 },
];

function parseStrictInt(token) {
  if (!/^\d+$/.test(token)) return null;
  const n = Number(token);
  return Number.isSafeInteger(n) ? n : null;
}

function parseCronField(rawField, { min, max }, normalizeDow = false) {
  const field = String(rawField || '').trim();
  if (!field) return null;

  const isWildcard = field === '*';
  const values = new Set();
  const parts = field.split(',');
  if (parts.length > MAX_CRON_COMMA_SEGMENTS) return null;

  for (const part of parts) {
    if (!part) return null;
    const slashSplit = part.split('/');
    if (slashSplit.length > 2) return null;

    const rangePart = slashSplit[0];
    let step = 1;
    if (slashSplit.length === 2) {
      const parsedStep = parseStrictInt(slashSplit[1]);
      if (parsedStep === null || parsedStep <= 0) return null;
      step = parsedStep;
    }

    let start;
    let end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2) return null;
      start = parseStrictInt(bounds[0]);
      end = parseStrictInt(bounds[1]);
      if (start === null || end === null || start > end) return null;
    } else {
      const single = parseStrictInt(rangePart);
      if (single === null) return null;
      start = single;
      end = slashSplit.length === 2 ? max : single;
    }

    if (start < min || end > max) return null;

    for (let v = start; v <= end; v += step) {
      values.add(normalizeDow && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) return null;
  return { values, isWildcard };
}

/**
 * Strictly parse a 5-field cron expression (`minute hour dom month dow`).
 * Fail-closed: returns `null` on any malformed field, out-of-range integer, `NaN`, or zero step.
 */
export function parseCronExpression(expr) {
  if (typeof expr !== 'string') return null;
  if (expr.length > MAX_CRON_EXPR_LEN) return null;
  const trimmed = expr.trim();
  if (!trimmed) return null;
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) return null;

  const minute = parseCronField(fields[0], FIELD_BOUNDS[0], false);
  const hour = parseCronField(fields[1], FIELD_BOUNDS[1], false);
  const dom = parseCronField(fields[2], FIELD_BOUNDS[2], false);
  const month = parseCronField(fields[3], FIELD_BOUNDS[3], false);
  const dow = parseCronField(fields[4], FIELD_BOUNDS[4], true);

  if (!minute || !hour || !dom || !month || !dow) return null;

  return {
    minute: minute.values,
    hour: hour.values,
    dom: dom.values,
    month: month.values,
    dow: dow.values,
    domWildcard: dom.isWildcard,
    dowWildcard: dow.isWildcard,
  };
}

/**
 * Compute next run timestamp (ms) strictly after `fromMs` for `cron`, `interval`, or `once`.
 * Returns `null` on invalid inputs (fail-closed).
 */
export function computeNextRunAt(schedule, fromMs = Date.now()) {
  if (!schedule || typeof schedule !== 'object') return null;
  const baseMs = Number(fromMs);
  if (!Number.isFinite(baseMs) || baseMs < 0 || baseMs > MAX_VALID_TS) return null;

  const kind = String(schedule.kind || '');

  if (kind === 'interval') {
    const rawMins = Number(schedule.intervalMinutes);
    if (!Number.isFinite(rawMins) || rawMins <= 0) return null;
    const mins = Math.max(1, Math.round(rawMins));
    const next = baseMs + mins * 60_000;
    return Number.isFinite(next) && next <= MAX_VALID_TS ? next : null;
  }

  if (kind === 'once') {
    const runAt = Number(schedule.runAt);
    if (!Number.isFinite(runAt) || runAt <= 0 || runAt > MAX_VALID_TS || runAt <= baseMs) return null;
    return runAt;
  }

  if (kind === 'cron') {
    const parsed = parseCronExpression(schedule.cronExpr ?? schedule.expr);
    if (!parsed) return null;

    const startMs = (Math.floor(baseMs / 60_000) + 1) * 60_000;
    if (startMs > MAX_VALID_TS) return null;
    const limitMs = Math.min(MAX_VALID_TS, startMs + MAX_CRON_SEARCH_DAYS * 24 * 60 * 60_000);
    const d = new Date(startMs);
    if (Number.isNaN(d.getTime())) return null;
    let iterations = 0;
    const maxIterations = MAX_CRON_SEARCH_DAYS * 24 * 60;

    while (d.getTime() <= limitMs && iterations < maxIterations) {
      iterations++;
      const mon = d.getMonth() + 1;
      if (!parsed.month.has(mon)) {
        d.setMonth(d.getMonth() + 1, 1);
        d.setHours(0, 0, 0, 0);
        continue;
      }

      const domOk = parsed.dom.has(d.getDate());
      const dowOk = parsed.dow.has(d.getDay());
      const dayMatches = (parsed.domWildcard || parsed.dowWildcard)
        ? (domOk && dowOk)
        : (domOk || dowOk);

      if (!dayMatches) {
        d.setDate(d.getDate() + 1);
        d.setHours(0, 0, 0, 0);
        continue;
      }

      if (!parsed.hour.has(d.getHours())) {
        d.setHours(d.getHours() + 1, 0, 0, 0);
        continue;
      }

      if (!parsed.minute.has(d.getMinutes())) {
        d.setMinutes(d.getMinutes() + 1, 0, 0);
        continue;
      }

      return d.getTime();
    }
    return null;
  }

  return null;
}

/**
 * Determine whether `nowDate` falls inside configured quiet hours (including overnight ranges).
 */
export function isInsideQuietHours(nowDate, quietHours) {
  if (!quietHours || !quietHours.enabled) return false;
  const start = Number(quietHours.startHour);
  const end = Number(quietHours.endHour);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > 23 || end < 0 || end > 23) {
    return false;
  }
  if (start === end) return false;

  const rawDate = nowDate ?? Date.now();
  if (typeof rawDate === 'number' && (!Number.isFinite(rawDate) || rawDate < 0 || rawDate > MAX_VALID_TS)) {
    return false;
  }
  const d = rawDate instanceof Date ? rawDate : new Date(rawDate);
  if (Number.isNaN(d.getTime()) || Math.abs(d.getTime()) > MAX_VALID_TS) return false;
  const hour = d.getHours();

  if (start < end) {
    return hour >= start && hour < end;
  }
  return hour >= start || hour < end;
}

export async function createAgencySchedule(input = {}) {
  if (!input || typeof input !== 'object') throw new Error('Schedule input is required.');
  const template = input.templateId ? PREPROMPT_TEMPLATES[input.templateId] : null;
  const kind = String(input.kind || template?.kind || '');
  if (!['cron', 'interval', 'once'].includes(kind)) {
    throw new Error(`Unsupported schedule kind "${kind}". Expected cron, interval, or once.`);
  }

  const candidate = {
    name: String(input.name || template?.label || 'Scheduled Agency Run').trim().slice(0, 120),
    kind,
    cronExpr: kind === 'cron' ? String(input.cronExpr ?? input.expr ?? template?.cronExpr ?? '').trim() : '',
    intervalMinutes: kind === 'interval' ? Math.max(1, Math.round(Number(input.intervalMinutes ?? template?.intervalMinutes))) : undefined,
    runAt: kind === 'once' ? Number(input.runAt) : undefined,
    taskType: String(input.taskType || template?.taskType || TASK_TYPES.TRIAGE),
    botId: String(input.botId || template?.botId || CORE_DIRECTOR_IDS.NOVA),
    projectSlug: String(input.projectSlug || ''),
    prompt: String(input.prompt || template?.prompt || '').trim(),
    payload: input.payload && typeof input.payload === 'object' ? { ...input.payload } : {},
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : true,
    ignoreQuietHours: Boolean(input.ignoreQuietHours),
  };

  if (kind === 'interval') {
    const rawMins = Number(input.intervalMinutes ?? template?.intervalMinutes);
    if (!Number.isFinite(rawMins) || rawMins <= 0) {
      throw new Error('Interval schedule requires intervalMinutes > 0.');
    }
    candidate.intervalMinutes = Math.max(1, Math.round(rawMins));
  }

  const nextRunAt = computeNextRunAt(candidate, Date.now());
  if (nextRunAt === null) {
    throw new Error('Invalid schedule specification: could not compute a valid future run time.');
  }

  return upsertSchedule({
    ...candidate,
    id: input.id,
    nextRunAt,
    runCount: 0,
    lastRunAt: null,
  });
}

export async function toggleScheduleEnabled(id, enabled) {
  const list = await getSchedules();
  const existing = list.find(s => s?.id === id);
  if (!existing) throw new Error(`Schedule "${id}" not found.`);
  const nextEnabled = typeof enabled === 'boolean' ? enabled : !existing.enabled;
  const now = Date.now();
  let nextRunAt = existing.nextRunAt;
  if (nextEnabled && (!nextRunAt || nextRunAt <= now)) {
    nextRunAt = computeNextRunAt(existing, now);
  }
  return upsertSchedule({
    ...existing,
    enabled: nextEnabled,
    nextRunAt,
  });
}

export async function removeAgencySchedule(id) {
  return deleteSchedule(id);
}

export class AgencySchedulerRuntime {
  constructor() {
    this.inFlightIds = new Set();
    this._schedulerTaskId = null;
    this._fallbackTimer = null;
    this._executor = null;
    this._ticking = false;
  }

  setExecutor(executor) {
    this._executor = typeof executor === 'function' ? executor : null;
  }

  start(executor = null) {
    if (typeof executor === 'function') {
      this._executor = executor;
    }
    if (this._schedulerTaskId || this._fallbackTimer) return;

    if (kernel?.scheduler && typeof kernel.scheduler.schedule === 'function') {
      this._schedulerTaskId = kernel.scheduler.schedule(
        'agency:cron_tick',
        () => this.tick(),
        { interval: TICK_INTERVAL_MS, tags: ['agency', 'cron'] }
      );
    } else {
      this._fallbackTimer = setInterval(() => {
        this.tick().catch(() => {});
      }, TICK_INTERVAL_MS);
      this._fallbackTimer.unref?.();
    }
  }

  stop() {
    if (this._schedulerTaskId && kernel?.scheduler?.cancel) {
      kernel.scheduler.cancel(this._schedulerTaskId);
      this._schedulerTaskId = null;
    }
    if (this._fallbackTimer) {
      clearInterval(this._fallbackTimer);
      this._fallbackTimer = null;
    }
  }

  destroy() {
    this.stop();
    this.inFlightIds.clear();
    this._executor = null;
  }

  async executeSchedule(sched, executorOverride = null, nowMs = Date.now()) {
    if (!sched || !sched.id) return { ok: false, error: 'Invalid schedule.' };
    if (this.inFlightIds.has(sched.id)) {
      return { ok: false, inFlight: true, scheduleId: sched.id };
    }

    const fn = typeof executorOverride === 'function' ? executorOverride : this._executor;
    this.inFlightIds.add(sched.id);

    try {
      // Re-check existence before mutating so a concurrently deleted schedule is never resurrected.
      const stillExists = (await getSchedules()).find(s => s?.id === sched.id);
      if (!stillExists) {
        return { ok: false, deleted: true, scheduleId: sched.id, error: 'Schedule was deleted.' };
      }

      // Advance nextRunAt strictly past nowMs (coalescing any overdue backlog to 1 run).
      const initialNext = stillExists.kind === 'once' ? null : computeNextRunAt(stillExists, nowMs);
      const nextEnabled = stillExists.kind === 'once' ? false : Boolean(stillExists.enabled);
      await upsertSchedule({
        ...stillExists,
        enabled: nextEnabled,
        lastRunAt: nowMs,
        nextRunAt: initialNext,
        runCount: (Number(stillExists.runCount) || 0) + 1,
      });

      await recordActionTimestamp(nowMs);
      let execResult = { ok: true, dryRun: !fn };
      if (fn) {
        execResult = await fn(stillExists);
      }

      // Re-check existence after execution and ensure fast crons (e.g. * * * * *) advance strictly past Date.now().
      const postExists = (await getSchedules()).find(s => s?.id === sched.id);
      if (postExists) {
        const postNow = Math.max(nowMs, Date.now());
        const postNextRun = postExists.kind === 'once'
          ? null
          : (postExists.nextRunAt && postExists.nextRunAt > postNow
            ? postExists.nextRunAt
            : computeNextRunAt(postExists, postNow));
        await upsertSchedule({
          ...postExists,
          nextRunAt: postNextRun,
          lastStatus: execResult?.ok === false ? 'failed' : 'ok',
          lastError: execResult?.error ? String(execResult.error).slice(0, 300) : '',
        });
      }
      return { ok: execResult?.ok !== false, scheduleId: sched.id, result: execResult };
    } catch (err) {
      const stillPresent = (await getSchedules().catch(() => [])).some(s => s?.id === sched.id);
      if (stillPresent) {
        await upsertSchedule({
          id: sched.id,
          lastStatus: 'failed',
          lastError: String(err?.message || err).slice(0, 300),
        }).catch(() => {});
      }
      return { ok: false, scheduleId: sched.id, error: String(err?.message || err) };
    } finally {
      this.inFlightIds.delete(sched.id);
    }
  }

  async tick(nowMs = Date.now()) {
    if (this._ticking) return { skipped: true, reason: 'tick_in_progress' };
    this._ticking = true;
    const triggered = [];

    try {
      const config = await getAgencyConfig();
      if (config.paused) {
        return { skipped: true, reason: 'agency_paused', triggered };
      }

      const inQuiet = isInsideQuietHours(new Date(nowMs), config.quietHours);
      const schedules = await getSchedules();
      const hourlyCount = await getHourlyActionCount(nowMs);
      const remainingBudget = Math.max(0, config.hourlyActionCap - hourlyCount);
      if (remainingBudget === 0) {
        return { skipped: false, capReached: true, triggered };
      }

      const due = [];
      for (const sched of schedules) {
        if (due.length >= remainingBudget) break;
        if (!sched || !sched.enabled) continue;
        if (inQuiet && !sched.ignoreQuietHours) continue;
        const dueAt = Number(sched.nextRunAt);
        if (!Number.isFinite(dueAt) || dueAt > nowMs) continue;
        if (this.inFlightIds.has(sched.id)) continue;
        due.push(sched);
      }

      for (let i = 0; i < due.length; i += CONCURRENT_BATCH_SIZE) {
        const batch = due.slice(i, i + CONCURRENT_BATCH_SIZE);
        const settled = await Promise.allSettled(
          batch.map(sched => this.executeSchedule(sched, null, nowMs))
        );
        for (const item of settled) {
          if (item.status === 'fulfilled') triggered.push(item.value);
          else triggered.push({ ok: false, error: String(item.reason?.message || item.reason) });
        }
      }

      return { skipped: false, triggered };
    } finally {
      this._ticking = false;
    }
  }
}

export const agencyScheduler = new AgencySchedulerRuntime();

export async function runScheduleNow(id, executor = null) {
  const list = await getSchedules();
  const sched = list.find(s => s?.id === id);
  if (!sched) throw new Error(`Schedule "${id}" not found.`);
  const config = await getAgencyConfig();
  if (config.paused) {
    throw new Error('Agency is paused. Unpause before running scheduled tasks.');
  }
  return agencyScheduler.executeSchedule(sched, executor, Date.now());
}
