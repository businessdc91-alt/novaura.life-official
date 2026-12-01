// triAiTriage.js — Tri-AI Goal Triage, Dependency DAG Execution Engine,
// Native .exe Test-Drive, Safe PC Diagnostics, and No-False-Done Verification Gate.

import { saveFile } from '../fileStorageService.js';
import { listCybeniModels, runModel, suggestRoles } from '../cybeni/models.js';
import { extractJson, runPipeline } from '../cybeni/pipeline.js';
import {
  createCheckpoint,
  createProject,
  listProjects,
  loadProjectFiles,
  replaceProjectFiles,
  slugify,
} from '../cybeni/projectStore.js';
import { verifyInHiddenFrame } from '../cybeni/previewHost.js';
import { compileNativeProject, probeNativeToolchains } from '../cybeni/nativeCompiler.js';
import { detectNativeLanguage } from '../cybeni/nativeReference.js';
import { starterFiles } from '../cybeni/starters.js';
import { getSecurityPolicy, evaluateSoc2Controls } from '../security/complianceService.js';
import {
  getAuthenticDriveTelemetry,
  getNativeHardwareSpec,
  getNativeSystemInfo,
} from '../nativeService.js';
import { listStores } from '../commerce/commerceStoreService.js';
import {
  AUTONOMY_MODES,
  CORE_DIRECTOR_IDS,
  TASK_STATUSES,
  TASK_TYPES,
  appendRunLog,
  createTask,
  ensureAgencyInitialized,
  getAgencyConfig,
  getBots,
  getTasks,
  recordActionTimestamp,
  updateTask,
} from './agencyStore.js';
import { agencyScheduler } from './cronScheduler.js';
import { auditCybeniProject } from './browserAuditor.js';
import { dispatchChannelAction } from './channelDispatcher.js';
import { draftCustomerCareReply, syncCustomerCareTickets } from './customerCareEngine.js';

const VALID_MODES = new Set(Object.values(AUTONOMY_MODES));
const inFlightTasks = new Set();
const inFlightMissions = new Set();
const taskAbortControllers = new Map();

const TASK_REQUIRED_CAPABILITY = Object.freeze({
  [TASK_TYPES.PROJECT_BUILD]: 'project_build',
  [TASK_TYPES.PROJECT_IMPROVE]: 'project_improve',
  [TASK_TYPES.BROWSER_AUDIT]: 'browser_audit',
  [TASK_TYPES.EXE_TEST_DRIVE]: 'exe_test_drive',
  [TASK_TYPES.CAMPAIGN_DISPATCH]: 'channel_dispatch',
  [TASK_TYPES.CUSTOMER_CARE]: 'customer_care',
  [TASK_TYPES.PC_DIAGNOSTICS]: 'pc_host_action',
  [TASK_TYPES.MARKET_RESEARCH]: 'market_research',
  [TASK_TYPES.TRIAGE]: 'market_research',
});

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeAgencySlug(raw) {
  return String(raw || 'agency-native')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'agency-native';
}

function makeMissionId() {
  return `msn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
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

async function resolveTriAiRoles(overrideRoles = null) {
  const policy = getSecurityPolicy();
  const cfg = await getAgencyConfig();
  const bots = await getBots();
  const available = await raceWithTimeout(listCybeniModels(), 4000, 'model-scan').catch(() => []);
  const permitted = policy.airGappedAiOnly
    ? available.filter(m => String(m.key).startsWith('local|'))
    : available;
  const permittedSet = new Set(permitted.map(m => m.key));
  const suggested = suggestRoles(permitted);

  const pickAllowed = (...candidates) => {
    for (const c of candidates) {
      if (!c) continue;
      if (policy.airGappedAiOnly && !String(c).startsWith('local|')) continue;
      if (permittedSet.size === 0 || permittedSet.has(c)) return c;
    }
    return '';
  };

  const novaBot = bots.find(b => b.id === CORE_DIRECTOR_IDS.NOVA);
  const cybeniBot = bots.find(b => b.id === CORE_DIRECTOR_IDS.CYBENI);
  const auraBot = bots.find(b => b.id === CORE_DIRECTOR_IDS.AURA);

  return {
    architect: pickAllowed(overrideRoles?.architect, cfg.directorModels?.dir_nova, novaBot?.modelKey, suggested.architect),
    developer: pickAllowed(overrideRoles?.developer, cfg.directorModels?.dir_cybeni, cybeniBot?.modelKey, suggested.developer),
    reviewer: pickAllowed(overrideRoles?.reviewer, cfg.directorModels?.dir_aura, auraBot?.modelKey, suggested.reviewer),
    designer: pickAllowed(overrideRoles?.designer, cfg.directorModels?.dir_aura, auraBot?.modelKey, suggested.designer),
    permittedModels: permitted,
  };
}

/**
 * Triage an operator goal into a coherent multi-stage DAG of tasks assigned to
 * Nova (CEO/Ops), Cybeni (CTO/Build+QA), and Aura (CMO/Care).
 */
export async function triageGoalIntoMission({
  goal,
  projectSlug = '',
  existingProjects = null,
  autonomyMode = null,
  runImmediately = false,
  preferNewProject = false,
  newProject = false,
} = {}) {
  const cleanGoal = String(goal || '').trim();
  if (!cleanGoal) throw new Error('Goal description is required to triage a mission.');

  await ensureAgencyInitialized();
  const config = await getAgencyConfig();
  const effectiveMode = autonomyMode || config.autonomyMode;
  if (!VALID_MODES.has(effectiveMode)) {
    throw new Error(`Invalid autonomy mode "${effectiveMode}".`);
  }

  const projects = Array.isArray(existingProjects)
    ? existingProjects
    : await listProjects().catch(() => []);

  const forceNew = Boolean(preferNewProject || newProject || projectSlug === '__NEW__');
  const explicitSlug = projectSlug && projectSlug !== '__NEW__' ? String(projectSlug).trim() : '';

  let matchedProject = !forceNew && explicitSlug
    ? projects.find(p => p?.slug === explicitSlug) || null
    : null;
  if (!forceNew && !matchedProject && !explicitSlug && projects.length > 0) {
    matchedProject = projects.find((p) => {
      const s = String(p?.slug || '').trim();
      const n = String(p?.name || '').trim();
      if (s.length >= 4 && new RegExp(`\\b${escapeRegExp(s)}\\b`, 'i').test(cleanGoal)) return true;
      if (n.length >= 4 && new RegExp(`\\b${escapeRegExp(n)}\\b`, 'i').test(cleanGoal)) return true;
      return false;
    }) || null;
  }

  let targetSlug = matchedProject?.slug || (explicitSlug ? slugify(explicitSlug) : slugify(cleanGoal));
  if (forceNew) {
    const taken = new Set(projects.map(p => p?.slug).filter(Boolean));
    const base = targetSlug;
    for (let i = 2; taken.has(targetSlug); i++) {
      targetSlug = `${base}-${i}`;
    }
  }
  const isExistingProject = Boolean(matchedProject);
  const existingFiles = isExistingProject ? await loadProjectFiles(targetSlug).catch(() => []) : [];
  const nativeLang = detectNativeLanguage(cleanGoal, existingFiles.map(f => f.path));

  const roles = await resolveTriAiRoles();
  let executionMode = 'deterministic-offline';
  let aiPlan = null;

  if (roles.architect) {
    try {
      const sys = [
        'You are Nova, CEO & Chief Operations Triage Director of NovAura Sovereign OS.',
        'Break the operator goal into concise, actionable JSON steps for Nova (research/ops), Cybeni (build/improve + QA), and Aura (launch campaign + customer care).',
        'Return ONLY JSON: { "researchPrompt": string, "buildPrompt": string, "qaPrompt": string, "campaignPrompt": string, "carePrompt": string }.',
      ].join('\n');
      const usr = [
        `Goal: ${cleanGoal}`,
        `Target Project Slug: ${targetSlug} (${isExistingProject ? 'existing project' : 'new project'})`,
        `Native Target: ${nativeLang || 'web-react-or-vanilla'}`,
      ].join('\n');
      const raw = await raceWithTimeout(
        runModel(
          roles.architect,
          [{ role: 'system', content: sys }, { role: 'user', content: usr }],
          { maxTokens: 900, temperature: 0.25 }
        ),
        8000,
        'tri-ai-planner'
      );
      const parsed = extractJson(raw);
      if (parsed && typeof parsed === 'object') {
        aiPlan = parsed;
        executionMode = `ai:${roles.architect}`;
      }
    } catch {
      /* fall back cleanly to deterministic DAG plan */
    }
  }

  const missionId = makeMissionId();
  const buildType = isExistingProject ? TASK_TYPES.PROJECT_IMPROVE : TASK_TYPES.PROJECT_BUILD;
  const qaType = nativeLang ? TASK_TYPES.EXE_TEST_DRIVE : TASK_TYPES.BROWSER_AUDIT;

  const t1Id = `${missionId}_t1`;
  const t2Id = `${missionId}_t2`;
  const t3Id = `${missionId}_t3`;
  const t4Id = `${missionId}_t4`;
  const t5Id = `${missionId}_t5`;

  const specs = [
    {
      id: t1Id,
      missionId,
      orderIndex: 1,
      dependsOn: [],
      title: `Market Validation & Ops Plan: ${targetSlug}`,
      type: TASK_TYPES.MARKET_RESEARCH,
      botId: CORE_DIRECTOR_IDS.NOVA,
      projectSlug: targetSlug,
      autonomyMode: effectiveMode,
      status: TASK_STATUSES.STAGED,
      prompt: aiPlan?.researchPrompt || `Create a concise market validation and execution plan for: ${cleanGoal}`,
    },
    {
      id: t2Id,
      missionId,
      orderIndex: 2,
      dependsOn: [t1Id],
      title: isExistingProject
        ? `Improve & Verify Project "${targetSlug}"`
        : `Build & Verify Project "${targetSlug}"`,
      type: buildType,
      botId: CORE_DIRECTOR_IDS.CYBENI,
      projectSlug: targetSlug,
      autonomyMode: effectiveMode,
      status: TASK_STATUSES.STAGED,
      nativeLang: nativeLang || '',
      prompt: aiPlan?.buildPrompt || cleanGoal,
    },
    {
      id: t3Id,
      missionId,
      orderIndex: 3,
      dependsOn: [t2Id],
      title: nativeLang
        ? `Native ${nativeLang.toUpperCase()} Compile & .exe Test-Drive: ${targetSlug}`
        : `Corner-by-Corner Browser QA & Auto-Fix: ${targetSlug}`,
      type: qaType,
      botId: CORE_DIRECTOR_IDS.CYBENI,
      projectSlug: targetSlug,
      autonomyMode: effectiveMode,
      status: TASK_STATUSES.STAGED,
      autoFix: true,
      prompt: aiPlan?.qaPrompt || `Run full QA verification and auto-fix on "${targetSlug}".`,
    },
    {
      id: t4Id,
      missionId,
      orderIndex: 4,
      dependsOn: [t3Id],
      title: `Stage Launch Campaign: ${targetSlug}`,
      type: TASK_TYPES.CAMPAIGN_DISPATCH,
      botId: CORE_DIRECTOR_IDS.AURA,
      projectSlug: targetSlug,
      channelId: 'sovereign_social',
      autonomyMode: effectiveMode,
      status: TASK_STATUSES.STAGED,
      prompt: aiPlan?.campaignPrompt || `Announce verified release of "${targetSlug}": ${cleanGoal}`,
    },
    {
      id: t5Id,
      missionId,
      orderIndex: 5,
      dependsOn: [t4Id],
      title: `Sync Customer Care Desk & Inbox Readiness`,
      type: TASK_TYPES.CUSTOMER_CARE,
      botId: CORE_DIRECTOR_IDS.AURA,
      projectSlug: targetSlug,
      autonomyMode: effectiveMode,
      status: TASK_STATUSES.STAGED,
      prompt: aiPlan?.carePrompt || `Sync NovaMail & Commerce orders and prepare customer care readiness for "${targetSlug}".`,
    },
  ];

  const createdTasks = [];
  for (const spec of specs) {
    createdTasks.push(await createTask(spec));
  }

  let missionRunResult = null;
  if (runImmediately) {
    missionRunResult = await runMissionSequence(missionId);
  }

  return {
    missionId,
    goal: cleanGoal,
    projectSlug: targetSlug,
    isExistingProject,
    executionMode,
    tasks: createdTasks,
    missionRunResult,
  };
}

/**
 * Compile and attempt sandboxed execution test-drive for native C++20 / C# projects.
 * Honest fallback when running in plain browser or when desktop runner command is absent.
 */
export async function runCompiledExeTestDrive({
  slug = 'agency-native',
  files = null,
  args = [],
  stdinInput = '',
  expectGuiWindow = false,
  timeoutMs = 8000,
} = {}) {
  const projectFiles = Array.isArray(files) ? files : (slug ? await loadProjectFiles(slug) : []);
  const lang = detectNativeLanguage('', projectFiles.map(f => f.path));
  if (!lang) {
    return {
      ok: false,
      phase: 'detect',
      compiled: false,
      executed: false,
      error: 'No C++ or C# source files found for native .exe test-drive.',
    };
  }

  const cleanSlug = normalizeAgencySlug(slug);
  const compileRes = await compileNativeProject(cleanSlug, projectFiles, { checkOnly: false });
  if (!compileRes?.ok) {
    return {
      ok: false,
      phase: 'compile',
      lang,
      compiled: false,
      executed: false,
      compiler: compileRes?.compiler || 'unknown',
      errors: compileRes?.errors || ['Native compilation failed.'],
      diagnostics: compileRes?.diagnostics || [],
      output: compileRes?.output || '',
    };
  }

  if (compileRes.browserOnly) {
    return {
      ok: false,
      phase: 'execute',
      lang,
      compiled: false,
      staticVerified: true,
      executed: false,
      fallbackMode: 'tauri-desktop-required',
      output: compileRes.output || '',
      error: 'Static C++/C# analysis passed, but compiling and running a native .exe requires Sovereign Desktop (Tauri).',
    };
  }

  const exePath = String(compileRes.exePath || compileRes.exe_path || '').trim();
  const expectedSha256 = String(compileRes.exeSha256 || compileRes.exe_sha256 || '').trim();
  if (!exePath || !expectedSha256) {
    return {
      ok: false,
      phase: 'compile',
      lang,
      compiled: false,
      executed: false,
      compiler: compileRes.compiler || 'unknown',
      exePath,
      output: compileRes.output || '',
      error: 'Native build did not produce both an executable path and SHA-256 verification digest.',
    };
  }

  const isTauri = typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
  if (!isTauri) {
    return {
      ok: false,
      phase: 'execute',
      lang,
      compiled: true,
      executed: false,
      fallbackMode: 'tauri-desktop-required',
      exePath,
      expectedSha256,
      error: 'Native .exe test-drive requires Sovereign Desktop (Tauri).',
    };
  }

  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const execRes = await invoke('agency_test_drive_exe', {
      req: {
        exePath,
        slug: cleanSlug,
        expectedSha256,
        args: Array.isArray(args) ? args.map(String) : [],
        stdinInput: String(stdinInput || ''),
        expectGuiWindow: Boolean(expectGuiWindow),
        timeoutMs: Math.max(500, Math.min(30000, Number(timeoutMs) || 8000)),
      },
    });
    return {
      ok: Boolean(execRes?.ok),
      phase: 'execute',
      lang,
      compiled: true,
      executed: true,
      compiler: compileRes.compiler,
      exePath,
      ...execRes,
    };
  } catch (err) {
    const msg = String(err?.message || err || 'Exe runner failed');
    const missingCmd = /unknown command|not found|did not find/i.test(msg);
    return {
      ok: false,
      phase: 'execute',
      lang,
      compiled: true,
      executed: false,
      fallbackMode: missingCmd ? 'tauri-exe-runner-unavailable' : 'tauri-exe-runner-error',
      compiler: compileRes.compiler,
      exePath,
      output: compileRes.output || '',
      error: missingCmd
        ? 'Compiled .exe binary successfully, but the native sandboxed .exe runner command is not registered in this desktop build.'
        : msg,
    };
  }
}

/**
 * Read-only PC & security posture diagnostics (never runs destructive commands or cleanup).
 */
export async function runSafePcDiagnostics() {
  const [sysInfo, driveTelemetry, hardware, toolchains, models] = await Promise.all([
    getNativeSystemInfo().catch(() => null),
    getAuthenticDriveTelemetry().catch(() => null),
    getNativeHardwareSpec().catch(() => null),
    probeNativeToolchains().catch(() => null),
    listCybeniModels().catch(() => []),
  ]);
  const policy = getSecurityPolicy();
  const soc2 = evaluateSoc2Controls({ policy });

  const localModels = models.filter(m => String(m.key).startsWith('local|'));
  const cloudModels = models.filter(m => String(m.key).startsWith('cloud|'));
  const recommendations = [];
  if (localModels.length === 0) {
    recommendations.push('Start Ollama, LM Studio, or Sovereign Built-in LLM for offline local inference.');
  }
  if (soc2.failed > 0 || soc2.warned > 0) {
    recommendations.push(`Review SOC 2 controls (${soc2.scorePercent}% score; ${soc2.failed} failed, ${soc2.warned} warned).`);
  }

  return {
    ok: true,
    readOnly: true,
    timestamp: Date.now(),
    system: sysInfo,
    hardware,
    drives: driveTelemetry?.volumes || [],
    toolchains,
    models: {
      total: models.length,
      localCount: localModels.length,
      cloudCount: cloudModels.length,
      airGappedAiOnly: policy.airGappedAiOnly,
    },
    soc2,
    recommendations,
  };
}

async function runProjectBuildOrImprove(task, { roles, signal, onLog }) {
  const slug = task.projectSlug || slugify(task.title || 'agency-app');
  const projects = await listProjects().catch(() => []);
  const exists = projects.some(p => p.slug === slug);
  const nativeLang = task.nativeLang || detectNativeLanguage(task.prompt || task.title, []);

  if (!exists) {
    const templateId = nativeLang === 'cpp' ? 'cpp' : nativeLang === 'csharp' ? 'csharp' : 'react';
    await createProject(slug, templateId);
  }

  let files = await loadProjectFiles(slug);
  if (files.length === 0) {
    const fallbackStarter = starterFiles(nativeLang || 'react');
    await replaceProjectFiles(slug, fallbackStarter);
    files = await loadProjectFiles(slug);
  }

  await createCheckpoint(slug, `Agency pre-run (${task.id})`, files).catch(() => {});

  let executionMode = 'deterministic-offline';
  if (roles.developer) {
    try {
      const pipeRes = await runPipeline(
        {
          request: task.prompt || task.title,
          files,
          mode: task.type === TASK_TYPES.PROJECT_IMPROVE ? 'quick' : 'standard',
          roles,
          maxFixRounds: 2,
        },
        {
          runModel,
          verify: typeof document !== 'undefined' ? (f, opts) => verifyInHiddenFrame(f, opts) : undefined,
          onLog,
          isCancelled: () => Boolean(signal?.aborted),
        }
      );
      if (Array.isArray(pipeRes?.files) && pipeRes.files.length > 0) {
        files = pipeRes.files;
        await replaceProjectFiles(slug, files);
        executionMode = `ai:${roles.developer}`;
      }
    } catch (err) {
      if (err?.message === 'CANCELLED') throw err;
      onLog?.(`[WARN] Pipeline model run failed (${err?.message || err}); proceeding to deterministic audit & repair.`);
    }
  }

  await updateTask(task.id, { status: TASK_STATUSES.QA_VERIFYING, executionMode });

  const isNative = Boolean(detectNativeLanguage(task.prompt || '', files.map(f => f.path)));
  if (isNative) {
    const exeRes = await runCompiledExeTestDrive({ slug, files });
    const hasWebTwin = files.some(f => f.path === 'index.html');
    const twinAudit = hasWebTwin
      ? await auditCybeniProject({ slug, files, autoFix: true, roles, maxFixRounds: 2, signal, onLog })
      : null;
    if (twinAudit?.changedPaths?.length > 0) {
      await replaceProjectFiles(slug, twinAudit.files);
    }
    const passed = Boolean(exeRes.ok) && (!twinAudit || Boolean(twinAudit.passed));
    return {
      ok: passed,
      executionMode,
      verificationReport: { exeRes, twinAudit },
      error: passed
        ? ''
        : (exeRes.error || exeRes.errors?.[0] || twinAudit?.summary || 'Native verification failed.'),
    };
  }

  const auditRes = await auditCybeniProject({
    slug,
    files,
    autoFix: true,
    roles,
    maxFixRounds: 2,
    signal,
    onLog,
  });
  if (auditRes.changedPaths?.length > 0) {
    await replaceProjectFiles(slug, auditRes.files);
  }

  return {
    ok: Boolean(auditRes.passed),
    executionMode,
    verificationReport: auditRes,
    error: auditRes.passed ? '' : auditRes.summary,
  };
}

/**
 * Execute a single agency task with concurrency lock, AbortController cancellation,
 * pause-switch enforcement, and strict No-False-Done verification.
 */
export async function executeAgencyTask(taskId, { signal = null, onLog = null, roles: overrideRoles = null } = {}) {
  if (!taskId) throw new Error('taskId is required.');
  if (inFlightTasks.has(taskId)) {
    return { ok: false, inFlight: true, taskId };
  }

  await ensureAgencyInitialized();
  const config = await getAgencyConfig();
  if (config.paused) {
    return { ok: false, paused: true, taskId, reason: 'Agency is paused.' };
  }

  const tasks = await getTasks();
  const task = tasks.find(t => t?.id === taskId);
  if (!task) throw new Error(`Task "${taskId}" not found.`);

  if (!Object.prototype.hasOwnProperty.call(TASK_REQUIRED_CAPABILITY, task.type)) {
    throw new Error(`Unsupported task type "${task.type}".`);
  }

  const bots = await getBots();
  const assignedBotId = task.botId || CORE_DIRECTOR_IDS.NOVA;
  const assignedBot = bots.find(b => b?.id === assignedBotId);
  if (!assignedBot) {
    throw new Error(`Assigned bot "${assignedBotId}" not found.`);
  }
  if (assignedBot.enabled === false) {
    throw new Error(`Assigned bot "${assignedBot.name}" is disabled.`);
  }
  const requiredCap = TASK_REQUIRED_CAPABILITY[task.type];
  const botCaps = Array.isArray(assignedBot.capabilities) ? assignedBot.capabilities : [];
  const capPermitted = task.type === TASK_TYPES.TRIAGE
    ? (Boolean(assignedBot.isCoreDirector) || botCaps.includes('market_research'))
    : botCaps.includes(requiredCap);
  if (!capPermitted) {
    throw new Error(`Bot "${assignedBot.name}" lacks required capability "${requiredCap}" for task type "${task.type}".`);
  }

  if (signal?.aborted) {
    await updateTask(taskId, { status: TASK_STATUSES.CANCELLED, lastError: 'Cancelled before start.' });
    return { ok: false, cancelled: true, taskId };
  }

  const ac = new AbortController();
  const onParentAbort = () => ac.abort();
  if (signal) {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  inFlightTasks.add(taskId);
  taskAbortControllers.set(taskId, ac);

  const startedAt = Date.now();
  try {
    await updateTask(taskId, { status: TASK_STATUSES.RUNNING, startedAt, lastError: '' });
    const roles = await resolveTriAiRoles(overrideRoles);
    let result;

    if (task.type === TASK_TYPES.PROJECT_BUILD || task.type === TASK_TYPES.PROJECT_IMPROVE) {
      result = await runProjectBuildOrImprove(task, { roles, signal: ac.signal, onLog });
    } else if (task.type === TASK_TYPES.BROWSER_AUDIT) {
      await updateTask(taskId, { status: TASK_STATUSES.QA_VERIFYING });
      const audit = await auditCybeniProject({
        slug: task.projectSlug,
        files: task.files || null,
        autoFix: task.autoFix !== false,
        roles,
        maxFixRounds: 2,
        signal: ac.signal,
        onLog,
      });
      if (audit.changedPaths?.length > 0 && task.projectSlug) {
        await replaceProjectFiles(task.projectSlug, audit.files);
      }
      result = {
        ok: Boolean(audit.passed),
        executionMode: audit.mode,
        verificationReport: audit,
        error: audit.passed ? '' : audit.summary,
      };
    } else if (task.type === TASK_TYPES.EXE_TEST_DRIVE) {
      await updateTask(taskId, { status: TASK_STATUSES.QA_VERIFYING });
      const exeRes = await runCompiledExeTestDrive({
        slug: task.projectSlug,
        files: task.files || null,
      });
      result = {
        ok: Boolean(exeRes.ok),
        executionMode: exeRes.fallbackMode || 'native-exe-test-drive',
        verificationReport: exeRes,
        error: exeRes.ok ? '' : (exeRes.error || exeRes.errors?.[0] || 'Native .exe test-drive failed.'),
      };
    } else if (task.type === TASK_TYPES.CAMPAIGN_DISPATCH) {
      const dispatchRes = await dispatchChannelAction({
        channelId: task.channelId || 'sovereign_social',
        action: 'campaign',
        title: task.title,
        summary: task.prompt || task.title,
        payload: {
          ...(task.payload && typeof task.payload === 'object' ? task.payload : {}),
          content: task.prompt || task.title,
          projectSlug: task.projectSlug || '',
        },
        taskId: task.id,
        botId: task.botId,
        autonomyMode: task.autonomyMode || config.autonomyMode,
        idempotencyKey: `task_dispatch_${task.id}`,
      });
      if (dispatchRes.staged) {
        await updateTask(taskId, {
          status: TASK_STATUSES.AWAITING_APPROVAL,
          approvalId: dispatchRes.approvalId,
          completedAt: Date.now(),
        });
        await appendRunLog({
          taskId,
          type: task.type,
          botId: task.botId,
          ok: true,
          staged: true,
          approvalId: dispatchRes.approvalId,
          durationMs: Date.now() - startedAt,
        });
        return { ok: true, staged: true, taskId, approvalId: dispatchRes.approvalId };
      }
      result = {
        ok: Boolean(dispatchRes.ok),
        executionMode: dispatchRes.mode || dispatchRes.fallbackMode || 'channel-dispatch',
        verificationReport: dispatchRes,
        error: dispatchRes.ok ? '' : (dispatchRes.error || 'Channel dispatch failed.'),
      };
    } else if (task.type === TASK_TYPES.CUSTOMER_CARE) {
      const tickets = await syncCustomerCareTickets();
      const open = tickets.filter(t => t.status === 'open' && !t.draftReply).slice(0, 5);
      for (const t of open) {
        await draftCustomerCareReply({ ticketId: t.id, botId: task.botId, roles });
      }
      result = {
        ok: true,
        executionMode: 'customer-care-sync',
        verificationReport: { syncedTickets: tickets.length, draftedCount: open.length },
        error: '',
      };
    } else if (task.type === TASK_TYPES.PC_DIAGNOSTICS) {
      const diag = await runSafePcDiagnostics();
      result = {
        ok: Boolean(diag.ok),
        executionMode: 'read-only-diagnostics',
        verificationReport: diag,
        error: '',
      };
    } else if (task.type === TASK_TYPES.MARKET_RESEARCH || task.type === TASK_TYPES.TRIAGE) {
      const [stores, projects] = await Promise.all([
        listStores().catch(() => []),
        listProjects().catch(() => []),
      ]);
      let brief = '';
      let executionMode = 'deterministic-offline';
      if (roles.architect) {
        try {
          brief = await runModel(
            roles.architect,
            [
              { role: 'system', content: 'You are Nova, CEO & Market Research Strategist. Write a crisp, grounded executive brief.' },
              {
                role: 'user',
                content: `Task: ${task.prompt || task.title}\nProjects: ${projects.map(p => p.slug).join(', ') || 'none'}\nStores: ${stores.map(s => s.name).join(', ') || 'none'}`,
              },
            ],
            { maxTokens: 900, temperature: 0.3 }
          );
          executionMode = `ai:${roles.architect}`;
        } catch {
          brief = '';
        }
      }
      if (!brief) {
        brief = [
          `# Executive Brief: ${task.title}`,
          `- Mode: deterministic-offline (no live AI model responded)`,
          `- Active Cybeni Projects (${projects.length}): ${projects.map(p => p.slug).join(', ') || 'none'}`,
          `- Commerce Stores (${stores.length}): ${stores.map(s => s.name).join(', ') || 'none'}`,
          `- Next Action: ${task.prompt || task.title}`,
        ].join('\n');
      }
      const reportPath = `/agency/reports/${task.id}.md`;
      await saveFile(reportPath, String(brief).slice(0, 200_000), 'text/markdown').catch(() => {});
      result = {
        ok: true,
        executionMode,
        verificationReport: { reportPath, length: brief.length },
        error: '',
      };
    } else {
      throw new Error(`Unsupported task type "${task.type}".`);
    }

    if (ac.signal.aborted) {
      await updateTask(taskId, { status: TASK_STATUSES.CANCELLED, lastError: 'Task cancelled.' });
      return { ok: false, cancelled: true, taskId };
    }

    const finalStatus = result.ok ? TASK_STATUSES.DONE : TASK_STATUSES.FAILED;
    await updateTask(taskId, {
      status: finalStatus,
      executionMode: result.executionMode || 'unknown',
      lastError: result.error || '',
      verificationSummary: result.verificationReport?.summary || result.error || 'Completed',
      completedAt: Date.now(),
    });
    await recordActionTimestamp().catch(() => {});
    await appendRunLog({
      taskId,
      missionId: task.missionId || null,
      type: task.type,
      botId: task.botId,
      ok: Boolean(result.ok),
      executionMode: result.executionMode || 'unknown',
      error: result.error || '',
      durationMs: Date.now() - startedAt,
    });

    return {
      ok: Boolean(result.ok),
      taskId,
      status: finalStatus,
      executionMode: result.executionMode,
      error: result.error || '',
      verificationReport: result.verificationReport,
    };
  } catch (err) {
    const isCancel = err?.message === 'CANCELLED' || ac.signal.aborted;
    const msg = isCancel ? 'Cancelled by operator or runtime stop.' : String(err?.message || err);
    await updateTask(taskId, {
      status: isCancel ? TASK_STATUSES.CANCELLED : TASK_STATUSES.FAILED,
      lastError: msg.slice(0, 500),
      completedAt: Date.now(),
    }).catch(() => {});
    await appendRunLog({
      taskId,
      missionId: task.missionId || null,
      type: task.type,
      botId: task.botId,
      ok: false,
      cancelled: isCancel,
      error: msg.slice(0, 500),
      durationMs: Date.now() - startedAt,
    }).catch(() => {});
    return {
      ok: false,
      cancelled: isCancel,
      taskId,
      status: isCancel ? TASK_STATUSES.CANCELLED : TASK_STATUSES.FAILED,
      error: msg,
    };
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onParentAbort);
    }
    inFlightTasks.delete(taskId);
    taskAbortControllers.delete(taskId);
  }
}

/**
 * Cancel a pending or in-flight agency task by setting status to `cancelled`
 * and aborting any active AbortController.
 */
export async function cancelAgencyTask(taskId) {
  if (!taskId) throw new Error('taskId is required.');
  const ac = taskAbortControllers.get(taskId);
  if (ac) {
    try {
      ac.abort();
    } catch {
      /* ignore */
    }
  }
  const updated = await updateTask(taskId, {
    status: TASK_STATUSES.CANCELLED,
    lastError: 'Cancelled by operator.',
    completedAt: Date.now(),
  });
  return {
    ok: Boolean(updated),
    taskId,
    abortedRunning: Boolean(ac),
    task: updated,
  };
}

/**
 * Execute all tasks belonging to a missionId in dependency/order sequence.
 */
export async function runMissionSequence(missionId, { signal = null, onLog = null, roles = null } = {}) {
  if (!missionId) throw new Error('missionId is required.');
  if (inFlightMissions.has(missionId)) {
    return { missionId, ok: false, inFlight: true, results: [] };
  }

  inFlightMissions.add(missionId);
  try {
    const all = await getTasks();
    const missionTasks = all
      .filter(t => t?.missionId === missionId)
      .sort((a, b) => (Number(a.orderIndex) || 0) - (Number(b.orderIndex) || 0));

    const results = [];
    const failedIds = new Set();

    for (const t of missionTasks) {
      if (signal?.aborted) {
        await updateTask(t.id, { status: TASK_STATUSES.CANCELLED, lastError: 'Mission aborted.' });
        results.push({ ok: false, cancelled: true, taskId: t.id });
        continue;
      }
      const cfg = await getAgencyConfig();
      if (cfg.paused) {
        results.push({ ok: false, paused: true, taskId: t.id });
        break;
      }

      const deps = Array.isArray(t.dependsOn) ? t.dependsOn : [];
      const blockedByFailure = deps.some(depId => failedIds.has(depId));
      if (blockedByFailure) {
        await updateTask(t.id, {
          status: TASK_STATUSES.CANCELLED,
          lastError: 'Skipped because upstream dependency task failed.',
        });
        failedIds.add(t.id);
        results.push({ ok: false, skipped: true, taskId: t.id });
        continue;
      }

      const res = await executeAgencyTask(t.id, { signal, onLog, roles });
      results.push(res);
      if (!res.ok && !res.staged) {
        failedIds.add(t.id);
      }
    }

    return {
      missionId,
      ok: failedIds.size === 0 && results.every(r => r.ok || r.staged),
      results,
    };
  } finally {
    inFlightMissions.delete(missionId);
  }
}

export function startAgencyRuntime() {
  ensureAgencyInitialized().catch(() => {});
  agencyScheduler.start(async (sched) => {
    const task = await createTask({
      title: `[Cron] ${sched.name || sched.taskType}`,
      type: sched.taskType || TASK_TYPES.TRIAGE,
      botId: sched.botId || CORE_DIRECTOR_IDS.NOVA,
      projectSlug: sched.projectSlug || '',
      prompt: sched.prompt || sched.name || '',
      payload: sched.payload || {},
      scheduleId: sched.id,
      status: TASK_STATUSES.SCHEDULED,
    });
    return executeAgencyTask(task.id);
  });
}

export function stopAgencyRuntime() {
  agencyScheduler.stop();
  for (const ac of taskAbortControllers.values()) {
    try {
      ac.abort();
    } catch {
      /* ignore abort errors */
    }
  }
}
