// agencyStore.js — Persistent Tri-AI Agency state store backed by db.settings (agency:* keys).
// All writes are serialized via an in-memory promise queue to prevent lost-update races,
// and all records stay compact (< 2 MiB) for automatic SovereignDatabase disk mirroring.

import { db } from '../../database/sovereignDatabase.js';

export const AUTONOMY_MODES = Object.freeze({
  SUPERVISED: 'supervised',
  STAGED_AUTO: 'staged_auto',
  AUTONOMOUS: 'autonomous',
});

export const TASK_STATUSES = Object.freeze({
  BACKLOG: 'backlog',
  STAGED: 'staged',
  SCHEDULED: 'scheduled',
  RUNNING: 'running',
  QA_VERIFYING: 'qa_verifying',
  AWAITING_APPROVAL: 'awaiting_approval',
  DONE: 'done',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

export const TASK_TYPES = Object.freeze({
  TRIAGE: 'triage',
  PROJECT_BUILD: 'project_build',
  PROJECT_IMPROVE: 'project_improve',
  BROWSER_AUDIT: 'browser_audit',
  EXE_TEST_DRIVE: 'exe_test_drive',
  CAMPAIGN_DISPATCH: 'campaign_dispatch',
  CUSTOMER_CARE: 'customer_care',
  PC_DIAGNOSTICS: 'pc_diagnostics',
  MARKET_RESEARCH: 'market_research',
});

export const CORE_DIRECTOR_IDS = Object.freeze({
  NOVA: 'dir_nova',
  AURA: 'dir_aura',
  CYBENI: 'dir_cybeni',
});

export const DEFAULT_AGENCY_CONFIG = Object.freeze({
  autonomyMode: 'staged_auto',
  paused: false,
  hourlyActionCap: 30,
  dailySpendCapCents: 2500,
  directorModels: {
    dir_nova: '',
    dir_aura: '',
    dir_cybeni: '',
  },
  quietHours: {
    enabled: false,
    startHour: 22,
    endHour: 7,
  },
});

const KEYS = {
  CONFIG: 'agency:config',
  BOTS: 'agency:bots',
  TASKS: 'agency:tasks',
  SCHEDULES: 'agency:schedules',
  CHANNELS: 'agency:channels',
  TICKETS: 'agency:tickets',
  APPROVALS: 'agency:approvals',
  RUNS: 'agency:runs',
  KPIS: 'agency:kpis',
  IDEMPOTENCY: 'agency:idempotency',
  ACTION_TIMESTAMPS: 'agency:action_timestamps',
};

const VALID_AUTONOMY_MODES = new Set(Object.values(AUTONOMY_MODES));
const VALID_TASK_STATUSES = new Set(Object.values(TASK_STATUSES));
const VALID_TASK_TYPES = new Set(Object.values(TASK_TYPES));
const VALID_APPROVAL_STATUSES = new Set(['pending', 'approved', 'rejected', 'failed', 'expired']);
const CORE_DIRECTOR_SET = new Set(Object.values(CORE_DIRECTOR_IDS));

const MAX_IDEMPOTENCY_KEYS = 500;
const MAX_TASKS = 500;
const MAX_SCHEDULES = 100;
const MAX_APPROVALS = 500;
const MAX_TICKETS = 500;
const MAX_RUNS = 250;
const MAX_TIMESTAMPS = 10000;
const HOUR_MS = 60 * 60 * 1000;

const CORE_DIRECTORS = [
  {
    id: CORE_DIRECTOR_IDS.NOVA,
    name: 'Nova',
    title: 'Chief Executive & Operations Triage Director',
    role: 'CEO / Ops / Triage',
    avatar: '🧭',
    color: '#06b6d4',
    isCoreDirector: true,
    ring: 2,
    autonomyMode: AUTONOMY_MODES.STAGED_AUTO,
    capabilities: [
      'read_projects',
      'read_orders',
      'read_mailbox',
      'market_research',
      'pc_host_action',
    ],
    systemPrompt:
      'You are Nova, CEO and Chief Operations Triage Director of the Sovereign AI Agency. Break operator goals into structured, verified execution DAGs across engineering, QA, marketing, and care.',
    enabled: true,
    modelKey: '',
  },
  {
    id: CORE_DIRECTOR_IDS.AURA,
    name: 'Aura',
    title: 'Chief Marketing, Growth & Customer Care Director',
    role: 'CMO / Creative / Care',
    avatar: '✨',
    color: '#a855f7',
    isCoreDirector: true,
    ring: 2,
    autonomyMode: AUTONOMY_MODES.STAGED_AUTO,
    capabilities: [
      'read_projects',
      'read_orders',
      'read_mailbox',
      'market_research',
      'customer_care',
      'customer_care_draft',
      'channel_dispatch',
    ],
    systemPrompt:
      'You are Aura, CMO and Customer Care Director. Craft grounded launch campaigns and empathetic, verified customer support replies while never bypassing human approval on refunds or high-risk actions.',
    enabled: true,
    modelKey: '',
  },
  {
    id: CORE_DIRECTOR_IDS.CYBENI,
    name: 'Cybeni',
    title: 'Chief Technology, Builder & QA Director',
    role: 'CTO / Builder / QA',
    avatar: '🛠️',
    color: '#10b981',
    isCoreDirector: true,
    ring: 2,
    autonomyMode: AUTONOMY_MODES.STAGED_AUTO,
    capabilities: [
      'read_projects',
      'project_build',
      'project_improve',
      'browser_audit',
      'exe_test_drive',
    ],
    systemPrompt:
      'You are Cybeni, CTO and Principal Systems Builder. Build, improve, and corner-by-corner verify web apps and native C++/C# binaries with zero false-done completions.',
    enabled: true,
    modelKey: '',
  },
];

const _listeners = new Set();
let _writeQueue = Promise.resolve();
let _initPromise = null;
let _initialized = false;

export function resetAgencyStoreCache() {
  _initialized = false;
  _initPromise = null;
}

function makeId(prefix) {
  const rand = typeof crypto !== 'undefined' && crypto.getRandomValues
    ? Array.from(crypto.getRandomValues(new Uint8Array(4)), b => b.toString(16).padStart(2, '0')).join('')
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function serializeWrite(fn) {
  const run = _writeQueue.then(fn, fn);
  _writeQueue = run.catch(() => {});
  return run;
}

async function readSetting(key, fallback) {
  try {
    if (typeof db.getSetting === 'function') {
      const val = await db.getSetting(key, fallback);
      return val === undefined ? fallback : val;
    }
    const row = await db.settings.get(key);
    return row ? row.value : fallback;
  } catch {
    return fallback;
  }
}

async function writeSetting(key, value) {
  if (typeof db.setSetting === 'function') {
    return await db.setSetting(key, value);
  }
  return await db.settings.put({ key, value, updatedAt: Date.now() });
}

function clampInt(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, Math.floor(n));
}

function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const mode = VALID_AUTONOMY_MODES.has(src.autonomyMode)
    ? src.autonomyMode
    : DEFAULT_AGENCY_CONFIG.autonomyMode;
  const dm = src.directorModels && typeof src.directorModels === 'object' ? src.directorModels : {};
  const qh = src.quietHours && typeof src.quietHours === 'object' ? src.quietHours : {};
  return {
    autonomyMode: mode,
    paused: Boolean(src.paused),
    hourlyActionCap: clampInt(src.hourlyActionCap, DEFAULT_AGENCY_CONFIG.hourlyActionCap, { min: 1, max: 10000 }),
    dailySpendCapCents: clampInt(src.dailySpendCapCents, DEFAULT_AGENCY_CONFIG.dailySpendCapCents, { min: 0, max: 100_000_000 }),
    directorModels: {
      dir_nova: typeof dm.dir_nova === 'string' ? dm.dir_nova : '',
      dir_aura: typeof dm.dir_aura === 'string' ? dm.dir_aura : '',
      dir_cybeni: typeof dm.dir_cybeni === 'string' ? dm.dir_cybeni : '',
    },
    quietHours: {
      enabled: Boolean(qh.enabled),
      startHour: clampInt(qh.startHour, DEFAULT_AGENCY_CONFIG.quietHours.startHour, { min: 0, max: 23 }),
      endHour: clampInt(qh.endHour, DEFAULT_AGENCY_CONFIG.quietHours.endHour, { min: 0, max: 23 }),
    },
  };
}

function todayKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function notifySubscribers(reason = 'update') {
  const detail = { reason, at: Date.now() };
  for (const fn of _listeners) {
    try {
      fn(detail);
    } catch {
      /* subscriber error must not break store notifications */
    }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('novaura:agency_updated', { detail }));
    } catch {
      /* ignore non-DOM custom event errors */
    }
  }
}

export function subscribeAgency(fn) {
  if (typeof fn !== 'function') return () => {};
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

/**
 * Non-destructive migration/seed: reads existing stores first and seeds missing
 * core directors and default config fields without wiping any user data.
 */
export async function ensureAgencyInitialized(force = false) {
  if (_initialized && !force) return true;
  if (_initPromise) return _initPromise;
  _initPromise = serializeWrite(async () => {
    const existingCfg = await readSetting(KEYS.CONFIG, null);
    const normalizedCfg = normalizeConfig(existingCfg || {});
    if (!existingCfg || typeof existingCfg !== 'object') {
      await writeSetting(KEYS.CONFIG, normalizedCfg);
    }

    const existingBots = await readSetting(KEYS.BOTS, null);
    const botList = Array.isArray(existingBots) ? [...existingBots] : [];
    const existingIds = new Set(botList.map(b => b?.id).filter(Boolean));
    let botsChanged = !Array.isArray(existingBots);

    for (const dir of CORE_DIRECTORS) {
      if (!existingIds.has(dir.id)) {
        botList.push({ ...dir, createdAt: Date.now(), updatedAt: Date.now() });
        botsChanged = true;
      }
    }
    if (botsChanged) {
      await writeSetting(KEYS.BOTS, botList);
    }

    for (const [k, def] of [
      [KEYS.TASKS, []],
      [KEYS.SCHEDULES, []],
      [KEYS.CHANNELS, {}],
      [KEYS.TICKETS, []],
      [KEYS.APPROVALS, []],
      [KEYS.RUNS, []],
      [KEYS.KPIS, { spendByDay: {}, totalRuns: 0, totalSuccess: 0, totalFailed: 0 }],
      [KEYS.IDEMPOTENCY, []],
      [KEYS.ACTION_TIMESTAMPS, []],
    ]) {
      const cur = await readSetting(k, undefined);
      if (cur === undefined || cur === null) {
        await writeSetting(k, def);
      }
    }
    _initialized = true;
    return true;
  }).finally(() => {
    _initPromise = null;
  });
  return _initPromise;
}

export async function getAgencyConfig() {
  await ensureAgencyInitialized();
  const raw = await readSetting(KEYS.CONFIG, DEFAULT_AGENCY_CONFIG);
  return normalizeConfig(raw);
}

export async function updateAgencyConfig(patch = {}) {
  if (!patch || typeof patch !== 'object') throw new Error('Invalid agency config patch.');
  if (patch.autonomyMode !== undefined && !VALID_AUTONOMY_MODES.has(patch.autonomyMode)) {
    throw new Error(`Unsupported autonomy mode "${patch.autonomyMode}".`);
  }
  await ensureAgencyInitialized();
  const next = await serializeWrite(async () => {
    const current = normalizeConfig(await readSetting(KEYS.CONFIG, DEFAULT_AGENCY_CONFIG));
    const merged = normalizeConfig({
      ...current,
      ...patch,
      directorModels: {
        ...current.directorModels,
        ...(patch.directorModels && typeof patch.directorModels === 'object' ? patch.directorModels : {}),
      },
      quietHours: {
        ...current.quietHours,
        ...(patch.quietHours && typeof patch.quietHours === 'object' ? patch.quietHours : {}),
      },
    });
    await writeSetting(KEYS.CONFIG, merged);
    return merged;
  });
  notifySubscribers('config');
  return next;
}

export async function setAutonomyMode(mode) {
  if (!VALID_AUTONOMY_MODES.has(mode)) {
    throw new Error(`Invalid autonomy mode "${mode}". Expected one of: ${Object.values(AUTONOMY_MODES).join(', ')}`);
  }
  return updateAgencyConfig({ autonomyMode: mode });
}

export async function toggleAgencyPause(paused) {
  const current = await getAgencyConfig();
  const nextPaused = typeof paused === 'boolean' ? paused : !current.paused;
  return updateAgencyConfig({ paused: nextPaused });
}

// ── Tasks ───────────────────────────────────────────────────────────────────

export async function getTasks() {
  await ensureAgencyInitialized();
  const list = await readSetting(KEYS.TASKS, []);
  return Array.isArray(list) ? list : [];
}

export async function createTask(task = {}) {
  if (!task || typeof task !== 'object') throw new Error('Task payload must be an object.');
  if (task.status !== undefined && !VALID_TASK_STATUSES.has(task.status)) {
    throw new Error(`Invalid task status "${task.status}".`);
  }
  const taskType = String(task.type || TASK_TYPES.TRIAGE);
  if (!VALID_TASK_TYPES.has(taskType)) {
    throw new Error(`Invalid task type "${taskType}".`);
  }
  await ensureAgencyInitialized();
  const record = await serializeWrite(async () => {
    const list = await readSetting(KEYS.TASKS, []);
    const tasks = Array.isArray(list) ? [...list] : [];
    const now = Date.now();
    let id;
    if (task.id !== undefined && task.id !== null && String(task.id).trim() !== '') {
      id = String(task.id);
      if (tasks.some(t => t?.id === id)) {
        throw new Error(`Task id "${id}" already exists.`);
      }
    } else {
      id = makeId('task');
      while (tasks.some(t => t?.id === id)) {
        id = makeId('task');
      }
    }
    const item = {
      ...task,
      id,
      title: String(task.title || 'Agency Task').slice(0, 200),
      type: taskType,
      status: task.status || TASK_STATUSES.BACKLOG,
      botId: String(task.botId || CORE_DIRECTOR_IDS.NOVA),
      projectSlug: String(task.projectSlug || ''),
      dependsOn: Array.isArray(task.dependsOn) ? [...task.dependsOn] : [],
      createdAt: Number(task.createdAt) || now,
      updatedAt: now,
    };
    const next = [item, ...tasks].slice(0, MAX_TASKS);
    await writeSetting(KEYS.TASKS, next);
    return item;
  });
  notifySubscribers('tasks');
  return record;
}

export async function updateTask(id, patch = {}) {
  if (!id) throw new Error('Task id is required.');
  if (patch.status !== undefined && !VALID_TASK_STATUSES.has(patch.status)) {
    throw new Error(`Invalid task status "${patch.status}".`);
  }
  if (patch.type !== undefined && !VALID_TASK_TYPES.has(patch.type)) {
    throw new Error(`Invalid task type "${patch.type}".`);
  }
  await ensureAgencyInitialized();
  const updated = await serializeWrite(async () => {
    const list = await readSetting(KEYS.TASKS, []);
    const tasks = Array.isArray(list) ? [...list] : [];
    const idx = tasks.findIndex(t => t?.id === id);
    if (idx === -1) return null;
    const merged = {
      ...tasks[idx],
      ...patch,
      id: tasks[idx].id,
      updatedAt: Date.now(),
    };
    tasks[idx] = merged;
    await writeSetting(KEYS.TASKS, tasks);
    return merged;
  });
  if (updated) notifySubscribers('tasks');
  return updated;
}

export async function deleteTask(id) {
  if (!id) return false;
  await ensureAgencyInitialized();
  const removed = await serializeWrite(async () => {
    const list = await readSetting(KEYS.TASKS, []);
    const tasks = Array.isArray(list) ? list : [];
    const next = tasks.filter(t => t?.id !== id);
    if (next.length === tasks.length) return false;
    await writeSetting(KEYS.TASKS, next);
    return true;
  });
  if (removed) notifySubscribers('tasks');
  return removed;
}

// ── Schedules ───────────────────────────────────────────────────────────────

export async function getSchedules() {
  await ensureAgencyInitialized();
  const list = await readSetting(KEYS.SCHEDULES, []);
  return Array.isArray(list) ? list : [];
}

export async function upsertSchedule(sched = {}) {
  if (!sched || typeof sched !== 'object') throw new Error('Schedule object is required.');
  await ensureAgencyInitialized();
  const saved = await serializeWrite(async () => {
    const list = await readSetting(KEYS.SCHEDULES, []);
    const schedules = Array.isArray(list) ? [...list] : [];
    const now = Date.now();
    const id = String(sched.id || makeId('sched'));
    const idx = schedules.findIndex(s => s?.id === id);
    const existing = idx >= 0 ? schedules[idx] : {};
    const record = {
      ...existing,
      ...sched,
      id,
      botId: String(sched.botId || existing.botId || CORE_DIRECTOR_IDS.NOVA),
      enabled: sched.enabled !== undefined ? Boolean(sched.enabled) : (existing.enabled ?? true),
      createdAt: existing.createdAt || now,
      updatedAt: now,
    };
    if (idx >= 0) schedules[idx] = record;
    else schedules.unshift(record);
    await writeSetting(KEYS.SCHEDULES, schedules.slice(0, MAX_SCHEDULES));
    return record;
  });
  notifySubscribers('schedules');
  return saved;
}

export async function deleteSchedule(id) {
  if (!id) return false;
  await ensureAgencyInitialized();
  const removed = await serializeWrite(async () => {
    const list = await readSetting(KEYS.SCHEDULES, []);
    const schedules = Array.isArray(list) ? list : [];
    const next = schedules.filter(s => s?.id !== id);
    if (next.length === schedules.length) return false;
    await writeSetting(KEYS.SCHEDULES, next);
    return true;
  });
  if (removed) notifySubscribers('schedules');
  return removed;
}

// ── Bots & Directors ────────────────────────────────────────────────────────

export async function getBots() {
  await ensureAgencyInitialized();
  const list = await readSetting(KEYS.BOTS, []);
  return Array.isArray(list) ? list : [];
}

export async function saveBot(bot = {}) {
  if (!bot || typeof bot !== 'object') throw new Error('Bot payload is required.');
  if (bot.autonomyMode !== undefined && !VALID_AUTONOMY_MODES.has(bot.autonomyMode)) {
    throw new Error(`Invalid bot autonomy mode "${bot.autonomyMode}".`);
  }
  await ensureAgencyInitialized();
  const saved = await serializeWrite(async () => {
    const list = await readSetting(KEYS.BOTS, []);
    const bots = Array.isArray(list) ? [...list] : [];
    const now = Date.now();
    const id = String(bot.id || makeId('bot'));
    const idx = bots.findIndex(b => b?.id === id);
    const existing = idx >= 0 ? bots[idx] : {};
    const isCore = CORE_DIRECTOR_SET.has(id) || Boolean(existing.isCoreDirector);
    const record = {
      ...existing,
      ...bot,
      id,
      isCoreDirector: isCore,
      name: String(bot.name || existing.name || 'Agency Bot').trim().slice(0, 80),
      capabilities: Array.isArray(bot.capabilities)
        ? [...new Set(bot.capabilities.map(String))]
        : (Array.isArray(existing.capabilities) ? existing.capabilities : []),
      autonomyMode: bot.autonomyMode || existing.autonomyMode || AUTONOMY_MODES.STAGED_AUTO,
      createdAt: existing.createdAt || now,
      updatedAt: now,
    };
    if (idx >= 0) bots[idx] = record;
    else bots.push(record);
    await writeSetting(KEYS.BOTS, bots);
    return record;
  });
  notifySubscribers('bots');
  return saved;
}

export async function deleteBotCascade(botId) {
  if (!botId) throw new Error('Bot id is required.');
  if (CORE_DIRECTOR_SET.has(botId)) {
    throw new Error(`Cannot delete core Tri-AI director "${botId}".`);
  }
  await ensureAgencyInitialized();
  const result = await serializeWrite(async () => {
    const botsRaw = await readSetting(KEYS.BOTS, []);
    const bots = Array.isArray(botsRaw) ? botsRaw : [];
    const target = bots.find(b => b?.id === botId);
    if (!target) return { deleted: false, reassignedTasks: 0, reassignedSchedules: 0 };
    if (target.isCoreDirector) {
      throw new Error(`Cannot delete core Tri-AI director "${botId}".`);
    }

    const nextBots = bots.filter(b => b?.id !== botId);
    await writeSetting(KEYS.BOTS, nextBots);

    const tasksRaw = await readSetting(KEYS.TASKS, []);
    const tasks = Array.isArray(tasksRaw) ? tasksRaw : [];
    let reassignedTasks = 0;
    const nextTasks = tasks.map((t) => {
      if (t?.botId === botId || t?.assignedBotId === botId) {
        reassignedTasks++;
        return {
          ...t,
          botId: CORE_DIRECTOR_IDS.NOVA,
          ...(t.assignedBotId === botId ? { assignedBotId: CORE_DIRECTOR_IDS.NOVA } : {}),
          updatedAt: Date.now(),
        };
      }
      return t;
    });
    if (reassignedTasks > 0) await writeSetting(KEYS.TASKS, nextTasks);

    const schedsRaw = await readSetting(KEYS.SCHEDULES, []);
    const scheds = Array.isArray(schedsRaw) ? schedsRaw : [];
    let reassignedSchedules = 0;
    const nextScheds = scheds.map((s) => {
      if (s?.botId === botId) {
        reassignedSchedules++;
        return { ...s, botId: CORE_DIRECTOR_IDS.NOVA, updatedAt: Date.now() };
      }
      return s;
    });
    if (reassignedSchedules > 0) await writeSetting(KEYS.SCHEDULES, nextScheds);

    return { deleted: true, reassignedTasks, reassignedSchedules };
  });
  if (result.deleted) notifySubscribers('bots');
  return result;
}

// ── Channels Metadata (NON-SECRET ONLY) ─────────────────────────────────────

export async function getChannelsConfig() {
  await ensureAgencyInitialized();
  const map = await readSetting(KEYS.CHANNELS, {});
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

export async function upsertChannelConfig(channelId, patch = {}) {
  if (!channelId || typeof channelId !== 'string') throw new Error('channelId is required.');
  await ensureAgencyInitialized();
  // Strip any secret-looking fields so plaintext tokens never land in db.settings.
  const safePatch = {};
  const secretFieldRe = /token|secret|api[_-]?key|password|passwd|credential|webhookUrl|auth/i;
  for (const [k, v] of Object.entries(patch || {})) {
    if (!secretFieldRe.test(k)) {
      safePatch[k] = v;
    }
  }
  const saved = await serializeWrite(async () => {
    const raw = await readSetting(KEYS.CHANNELS, {});
    const map = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
    map[channelId] = {
      ...(map[channelId] || {}),
      ...safePatch,
      id: channelId,
      updatedAt: Date.now(),
    };
    await writeSetting(KEYS.CHANNELS, map);
    return map[channelId];
  });
  notifySubscribers('channels');
  return saved;
}

// ── Approvals ───────────────────────────────────────────────────────────────

export async function getApprovals() {
  await ensureAgencyInitialized();
  const list = await readSetting(KEYS.APPROVALS, []);
  return Array.isArray(list) ? list : [];
}

export async function saveApproval(rec = {}) {
  if (!rec || typeof rec !== 'object') throw new Error('Approval record is required.');
  const status = rec.status || 'pending';
  if (!VALID_APPROVAL_STATUSES.has(status)) {
    throw new Error(`Invalid approval status "${status}".`);
  }
  await ensureAgencyInitialized();
  const saved = await serializeWrite(async () => {
    const list = await readSetting(KEYS.APPROVALS, []);
    const approvals = Array.isArray(list) ? [...list] : [];
    const now = Date.now();
    const id = String(rec.id || makeId('appr'));
    const idx = approvals.findIndex(a => a?.id === id);
    const existing = idx >= 0 ? approvals[idx] : {};
    const record = {
      ...existing,
      ...rec,
      id,
      status,
      createdAt: existing.createdAt || now,
      updatedAt: now,
    };
    if (idx >= 0) approvals[idx] = record;
    else approvals.unshift(record);
    await writeSetting(KEYS.APPROVALS, approvals.slice(0, MAX_APPROVALS));
    return record;
  });
  notifySubscribers('approvals');
  return saved;
}

export async function resolveApproval(id, status, meta = {}) {
  if (!id) throw new Error('Approval id is required.');
  if (!VALID_APPROVAL_STATUSES.has(status) || status === 'pending') {
    throw new Error(`Invalid resolution status "${status}".`);
  }
  await ensureAgencyInitialized();
  const resolved = await serializeWrite(async () => {
    const list = await readSetting(KEYS.APPROVALS, []);
    const approvals = Array.isArray(list) ? [...list] : [];
    const idx = approvals.findIndex(a => a?.id === id);
    if (idx === -1) return null;
    const updated = {
      ...approvals[idx],
      ...(meta && typeof meta === 'object' ? meta : {}),
      id: approvals[idx].id,
      status,
      resolvedAt: Date.now(),
      updatedAt: Date.now(),
    };
    approvals[idx] = updated;
    await writeSetting(KEYS.APPROVALS, approvals);
    return updated;
  });
  if (resolved) notifySubscribers('approvals');
  return resolved;
}

// ── Customer Care Tickets ───────────────────────────────────────────────────

export async function getTickets() {
  await ensureAgencyInitialized();
  const list = await readSetting(KEYS.TICKETS, []);
  return Array.isArray(list) ? list : [];
}

export async function upsertTicket(ticket = {}) {
  if (!ticket || typeof ticket !== 'object') throw new Error('Ticket payload is required.');
  await ensureAgencyInitialized();
  const saved = await serializeWrite(async () => {
    const list = await readSetting(KEYS.TICKETS, []);
    const tickets = Array.isArray(list) ? [...list] : [];
    const now = Date.now();
    const id = String(ticket.id || makeId('tkt'));
    let idx = tickets.findIndex(t => t?.id === id);
    if (idx === -1 && ticket.sourceKey) {
      idx = tickets.findIndex(t => t?.sourceKey && t.sourceKey === ticket.sourceKey);
    }
    const existing = idx >= 0 ? tickets[idx] : {};
    const record = {
      ...existing,
      ...ticket,
      id: existing.id || id,
      createdAt: existing.createdAt || now,
      updatedAt: now,
    };
    if (idx >= 0) tickets[idx] = record;
    else tickets.unshift(record);
    await writeSetting(KEYS.TICKETS, tickets.slice(0, MAX_TICKETS));
    return record;
  });
  notifySubscribers('tickets');
  return saved;
}

// ── Execution Runs & KPIs ───────────────────────────────────────────────────

export async function getRuns() {
  await ensureAgencyInitialized();
  const list = await readSetting(KEYS.RUNS, []);
  return Array.isArray(list) ? list : [];
}

export async function appendRunLog(run = {}) {
  if (!run || typeof run !== 'object') throw new Error('Run log record is required.');
  await ensureAgencyInitialized();
  const saved = await serializeWrite(async () => {
    const list = await readSetting(KEYS.RUNS, []);
    const runs = Array.isArray(list) ? [...list] : [];
    const record = {
      ...run,
      id: String(run.id || makeId('run')),
      timestamp: Number(run.timestamp) || Date.now(),
    };
    const next = [record, ...runs].slice(0, MAX_RUNS);
    await writeSetting(KEYS.RUNS, next);

    const kpisRaw = await readSetting(KEYS.KPIS, {});
    const kpis = kpisRaw && typeof kpisRaw === 'object' ? { ...kpisRaw } : {};
    kpis.totalRuns = (Number(kpis.totalRuns) || 0) + 1;
    if (record.ok === true) kpis.totalSuccess = (Number(kpis.totalSuccess) || 0) + 1;
    if (record.ok === false) kpis.totalFailed = (Number(kpis.totalFailed) || 0) + 1;
    kpis.lastRunAt = record.timestamp;
    await writeSetting(KEYS.KPIS, kpis);

    return record;
  });
  notifySubscribers('runs');
  return saved;
}

// ── Project Rename / Delete Cascades ────────────────────────────────────────

export async function cascadeProjectRenamed(oldSlug, newSlug) {
  if (!oldSlug || !newSlug || oldSlug === newSlug) return { updatedTasks: 0, updatedSchedules: 0 };
  await ensureAgencyInitialized();
  const summary = await serializeWrite(async () => {
    const now = Date.now();
    let updatedTasks = 0;
    const rawTasks = await readSetting(KEYS.TASKS, []);
    const tasks = Array.isArray(rawTasks) ? rawTasks : [];
    const nextTasks = tasks.map((t) => {
      const matchDirect = t?.projectSlug === oldSlug;
      const matchPayload = t?.payload?.projectSlug === oldSlug;
      if (!matchDirect && !matchPayload) return t;
      updatedTasks++;
      return {
        ...t,
        ...(matchDirect ? { projectSlug: newSlug } : {}),
        ...(matchPayload ? { payload: { ...t.payload, projectSlug: newSlug } } : {}),
        updatedAt: now,
      };
    });
    if (updatedTasks > 0) await writeSetting(KEYS.TASKS, nextTasks);

    let updatedSchedules = 0;
    const rawScheds = await readSetting(KEYS.SCHEDULES, []);
    const schedules = Array.isArray(rawScheds) ? rawScheds : [];
    const nextSchedules = schedules.map((s) => {
      const matchDirect = s?.projectSlug === oldSlug;
      const matchPayload = s?.payload?.projectSlug === oldSlug;
      if (!matchDirect && !matchPayload) return s;
      updatedSchedules++;
      return {
        ...s,
        ...(matchDirect ? { projectSlug: newSlug } : {}),
        ...(matchPayload ? { payload: { ...s.payload, projectSlug: newSlug } } : {}),
        updatedAt: now,
      };
    });
    if (updatedSchedules > 0) await writeSetting(KEYS.SCHEDULES, nextSchedules);

    const rawApprovals = await readSetting(KEYS.APPROVALS, []);
    const approvals = Array.isArray(rawApprovals) ? rawApprovals : [];
    let updatedApprovals = 0;
    const nextApprovals = approvals.map((a) => {
      if (a?.projectSlug === oldSlug || a?.request?.projectSlug === oldSlug) {
        updatedApprovals++;
        return {
          ...a,
          ...(a.projectSlug === oldSlug ? { projectSlug: newSlug } : {}),
          ...(a.request?.projectSlug === oldSlug ? { request: { ...a.request, projectSlug: newSlug } } : {}),
          updatedAt: now,
        };
      }
      return a;
    });
    if (updatedApprovals > 0) await writeSetting(KEYS.APPROVALS, nextApprovals);

    const rawTickets = await readSetting(KEYS.TICKETS, []);
    const tickets = Array.isArray(rawTickets) ? rawTickets : [];
    let updatedTickets = 0;
    const nextTickets = tickets.map((t) => {
      if (t?.projectSlug !== oldSlug) return t;
      updatedTickets++;
      return { ...t, projectSlug: newSlug, updatedAt: now };
    });
    if (updatedTickets > 0) await writeSetting(KEYS.TICKETS, nextTickets);

    const rawRuns = await readSetting(KEYS.RUNS, []);
    const runs = Array.isArray(rawRuns) ? rawRuns : [];
    let updatedRuns = 0;
    const nextRuns = runs.map((r) => {
      if (r?.projectSlug !== oldSlug) return r;
      updatedRuns++;
      return { ...r, projectSlug: newSlug };
    });
    if (updatedRuns > 0) await writeSetting(KEYS.RUNS, nextRuns);

    return { updatedTasks, updatedSchedules, updatedApprovals, updatedTickets, updatedRuns };
  });
  notifySubscribers('cascade_rename');
  return summary;
}

export async function cascadeProjectDeleted(slug) {
  if (!slug) return { cancelledTasks: 0, disabledSchedules: 0, expiredApprovals: 0 };
  await ensureAgencyInitialized();
  const summary = await serializeWrite(async () => {
    const now = Date.now();
    let cancelledTasks = 0;
    const terminal = new Set([TASK_STATUSES.DONE, TASK_STATUSES.FAILED, TASK_STATUSES.CANCELLED]);
    const rawTasks = await readSetting(KEYS.TASKS, []);
    const tasks = Array.isArray(rawTasks) ? rawTasks : [];
    const nextTasks = tasks.map((t) => {
      if (t?.projectSlug !== slug && t?.payload?.projectSlug !== slug) return t;
      cancelledTasks++;
      return {
        ...t,
        status: terminal.has(t.status) ? t.status : TASK_STATUSES.CANCELLED,
        projectDeleted: true,
        lastError: terminal.has(t.status) ? t.lastError : `Target project "${slug}" was deleted.`,
        updatedAt: now,
      };
    });
    if (cancelledTasks > 0) await writeSetting(KEYS.TASKS, nextTasks);

    let disabledSchedules = 0;
    const rawScheds = await readSetting(KEYS.SCHEDULES, []);
    const schedules = Array.isArray(rawScheds) ? rawScheds : [];
    const nextSchedules = schedules.map((s) => {
      if (s?.projectSlug !== slug && s?.payload?.projectSlug !== slug) return s;
      disabledSchedules++;
      return {
        ...s,
        enabled: false,
        disabledReason: `Project "${slug}" deleted.`,
        updatedAt: now,
      };
    });
    if (disabledSchedules > 0) await writeSetting(KEYS.SCHEDULES, nextSchedules);

    let expiredApprovals = 0;
    const rawApprovals = await readSetting(KEYS.APPROVALS, []);
    const approvals = Array.isArray(rawApprovals) ? rawApprovals : [];
    const nextApprovals = approvals.map((a) => {
      if (a?.status !== 'pending') return a;
      if (a?.projectSlug !== slug && a?.request?.projectSlug !== slug && a?.request?.payload?.projectSlug !== slug) {
        return a;
      }
      expiredApprovals++;
      return {
        ...a,
        status: 'expired',
        rejectionReason: `Target project "${slug}" deleted.`,
        resolvedAt: now,
        updatedAt: now,
      };
    });
    if (expiredApprovals > 0) await writeSetting(KEYS.APPROVALS, nextApprovals);

    return { cancelledTasks, disabledSchedules, expiredApprovals };
  });
  notifySubscribers('cascade_delete');
  return summary;
}

// ── Rolling Hourly Action Cap, Daily Spend Cap, and Idempotency ─────────────

export async function recordActionTimestamp(ts = Date.now()) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) throw new Error('Invalid action timestamp.');
  await ensureAgencyInitialized();
  return serializeWrite(async () => {
    const raw = await readSetting(KEYS.ACTION_TIMESTAMPS, []);
    const cutoff = Date.now() - HOUR_MS;
    const pruned = (Array.isArray(raw) ? raw : [])
      .map(Number)
      .filter(t => Number.isFinite(t) && t >= cutoff);
    pruned.push(n);
    const bounded = pruned.slice(-MAX_TIMESTAMPS);
    await writeSetting(KEYS.ACTION_TIMESTAMPS, bounded);
    return bounded.length;
  });
}

export async function getHourlyActionCount(nowMs = Date.now()) {
  await ensureAgencyInitialized();
  const raw = await readSetting(KEYS.ACTION_TIMESTAMPS, []);
  const cutoff = (Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()) - HOUR_MS;
  return (Array.isArray(raw) ? raw : []).filter(t => Number.isFinite(Number(t)) && Number(t) >= cutoff).length;
}

export async function recordSpendCents(cents) {
  const n = Number(cents);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid spend amount "${cents}". Must be a non-negative finite number.`);
  }
  await ensureAgencyInitialized();
  const totalToday = await serializeWrite(async () => {
    const raw = await readSetting(KEYS.KPIS, {});
    const kpis = raw && typeof raw === 'object' ? { ...raw } : {};
    const spendByDay = kpis.spendByDay && typeof kpis.spendByDay === 'object' ? { ...kpis.spendByDay } : {};
    const key = todayKey();
    spendByDay[key] = (Number(spendByDay[key]) || 0) + Math.round(n);
    // Keep at most the most recent 30 day buckets.
    const sortedDays = Object.keys(spendByDay).sort().slice(-30);
    const trimmed = {};
    for (const d of sortedDays) trimmed[d] = spendByDay[d];
    kpis.spendByDay = trimmed;
    await writeSetting(KEYS.KPIS, kpis);
    return trimmed[key];
  });
  notifySubscribers('kpis');
  return totalToday;
}

export async function getTodaySpendCents(nowMs = Date.now()) {
  await ensureAgencyInitialized();
  const raw = await readSetting(KEYS.KPIS, {});
  const val = raw?.spendByDay?.[todayKey(nowMs)];
  return Number.isFinite(Number(val)) && Number(val) >= 0 ? Number(val) : 0;
}

export async function hasIdempotencyKey(key) {
  if (!key || typeof key !== 'string') return false;
  await ensureAgencyInitialized();
  const raw = await readSetting(KEYS.IDEMPOTENCY, []);
  if (!Array.isArray(raw)) return false;
  return raw.some(entry => (typeof entry === 'string' ? entry === key : entry?.key === key));
}

export async function markIdempotencyKey(key) {
  if (!key || typeof key !== 'string') throw new Error('Idempotency key must be a non-empty string.');
  await ensureAgencyInitialized();
  return serializeWrite(async () => {
    const raw = await readSetting(KEYS.IDEMPOTENCY, []);
    const list = Array.isArray(raw) ? raw.filter(e => (typeof e === 'string' ? e !== key : e?.key !== key)) : [];
    list.push({ key, at: Date.now() });
    const capped = list.slice(-MAX_IDEMPOTENCY_KEYS);
    await writeSetting(KEYS.IDEMPOTENCY, capped);
    return true;
  });
}

// ── Snapshot ────────────────────────────────────────────────────────────────

export async function getAgencySnapshot() {
  await ensureAgencyInitialized();
  const [config, bots, tasks, schedules, channels, tickets, approvals, runs, kpis, hourlyActions] = await Promise.all([
    getAgencyConfig(),
    getBots(),
    getTasks(),
    getSchedules(),
    getChannelsConfig(),
    getTickets(),
    getApprovals(),
    getRuns(),
    readSetting(KEYS.KPIS, { spendByDay: {}, totalRuns: 0, totalSuccess: 0, totalFailed: 0 }),
    getHourlyActionCount(),
  ]);
  const todaySpendCents = Number(kpis?.spendByDay?.[todayKey()]) || 0;
  return {
    config,
    bots,
    tasks,
    schedules,
    channels,
    tickets,
    approvals,
    runs,
    kpis: {
      ...(kpis && typeof kpis === 'object' ? kpis : {}),
      hourlyActions,
      todaySpendCents,
    },
  };
}
