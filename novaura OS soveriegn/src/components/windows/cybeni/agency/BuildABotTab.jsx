import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot, CheckCircle2, Edit3, Loader2, Lock, MessageSquare, Play, Plus,
  ShieldAlert, ShieldCheck, Sparkles, Trash2, Users,
} from 'lucide-react';
import { CORE_DIRECTOR_IDS } from '../../../../services/agency/agencyStore.js';
import {
  BOT_CAPABILITIES,
  BOT_TEMPLATES,
  createAgencyBot,
  updateAgencyBot,
  deleteAgencyBot,
  runBotTestPrompt,
  syncBotToAiLounge,
} from '../../../../services/agency/buildABotEngine.js';
import { AGENCY_CHANNEL_CATALOG } from '../../../../services/agency/channelDispatcher.js';
import { describeModelKey } from '../../../../services/cybeni/models.js';

const FALLBACK_CAPABILITIES = [
  { id: 'code_build', label: 'Code & App Build', ring: 1, description: 'Read/write Cybeni project source files' },
  { id: 'qa_audit', label: 'Browser & Visual QA', ring: 1, description: 'Run hidden iframe layout & runtime audits' },
  { id: 'customer_care', label: 'Customer Care Desk', ring: 2, description: 'Read inbox/orders & draft support replies' },
  { id: 'channel_publish', label: 'Channel Publishing', ring: 2, description: 'Stage or send social/mail/mesh campaigns' },
  { id: 'exe_compile', label: 'Native .exe Compile & Test', ring: 3, description: 'Compile & test-drive Windows executables' },
  { id: 'pc_host_action', label: 'PC Host Action', ring: 3, description: 'Invoke host-level Sovereign diagnostics & tools' },
];

function normalizeCapabilities(raw) {
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((c) =>
      typeof c === 'string'
        ? { id: c, label: c.replace(/_/g, ' '), ring: 2, description: '' }
        : {
            id: c.id || c.key,
            label: c.label || c.name || c.id,
            ring: Number(c.ring) || 2,
            description: c.description || '',
          },
    );
  }
  if (raw && typeof raw === 'object') {
    const entries = Object.entries(raw);
    if (entries.length > 0) {
      return entries.map(([k, v]) =>
        typeof v === 'string'
          ? { id: k, label: v, ring: 2, description: '' }
          : {
              id: v?.id || k,
              label: v?.label || k,
              ring: Number(v?.ring) || 2,
              description: v?.description || '',
            },
      );
    }
  }
  return FALLBACK_CAPABILITIES;
}

function normalizeTemplates(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    return Object.entries(raw).map(([id, v]) => ({ id, ...(v || {}) }));
  }
  return [];
}

function normalizeChannels(raw) {
  if (Array.isArray(raw) && raw.length > 0) return raw;
  if (raw && typeof raw === 'object') {
    return Object.entries(raw).map(([id, v]) => ({ id, ...(v || {}) }));
  }
  return [
    { id: 'sovereign_mesh', label: 'Sovereign Mesh' },
    { id: 'sovereign_social', label: 'Sovereign Social' },
    { id: 'sovereign_mail', label: 'Sovereign Mail' },
    { id: 'x_api', label: 'X / Twitter API' },
    { id: 'discord_webhook', label: 'Discord Webhook' },
    { id: 'slack_webhook', label: 'Slack Webhook' },
    { id: 'resend_email', label: 'Resend Email' },
  ];
}

function isCoreDirectorBot(bot) {
  if (!bot) return false;
  if (bot.isCore || bot.locked) return true;
  const idLower = String(bot.id || '').toLowerCase();
  if (Array.isArray(CORE_DIRECTOR_IDS)) {
    return CORE_DIRECTOR_IDS.some(cid => String(cid).toLowerCase() === idLower);
  }
  if (CORE_DIRECTOR_IDS && typeof CORE_DIRECTOR_IDS === 'object') {
    return Object.values(CORE_DIRECTOR_IDS).some(cid => String(cid).toLowerCase() === idLower);
  }
  return ['nova', 'aura', 'cybeni'].includes(idLower);
}

const EMPTY_FORM = {
  id: null,
  name: '',
  role: '',
  charter: '',
  modelKey: '',
  capabilities: ['read_projects'],
  allowedChannels: ['sovereign_mesh'],
  autonomyOverride: 'inherit',
  syncToLounge: false,
};

export default function BuildABotTab({ snapshot, models = [], onNotify }) {
  const bots = Array.isArray(snapshot?.bots) ? snapshot.bots : [];
  const capabilities = useMemo(() => normalizeCapabilities(BOT_CAPABILITIES), []);
  const templates = useMemo(() => normalizeTemplates(BOT_TEMPLATES), []);
  const channels = useMemo(() => normalizeChannels(AGENCY_CHANNEL_CATALOG), []);

  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [syncingBotId, setSyncingBotId] = useState(null);
  const [testingBotId, setTestingBotId] = useState(null);
  const [testPrompts, setTestPrompts] = useState({});
  const [testResults, setTestResults] = useState({});

  const mountedRef = useRef(true);
  const saveLockRef = useRef(false);
  const testLockRef = useRef(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const groupedModels = useMemo(() => {
    const map = new Map();
    for (const m of Array.isArray(models) ? models : []) {
      const grp = m.group || 'Models';
      if (!map.has(grp)) map.set(grp, []);
      map.get(grp).push(m);
    }
    return [...map.entries()];
  }, [models]);

  const capabilitiesByRing = useMemo(() => {
    const rings = { 1: [], 2: [], 3: [] };
    for (const cap of capabilities) {
      const r = cap.ring === 1 || cap.ring === 3 ? cap.ring : 2;
      rings[r].push(cap);
    }
    return rings;
  }, [capabilities]);

  const hasElevatedCareHostCombo =
    (form.capabilities.includes('customer_care') || form.capabilities.includes('customer_care_draft'))
    && form.capabilities.includes('pc_host_action');

  const toggleCap = (capId) => {
    setForm((prev) => ({
      ...prev,
      capabilities: prev.capabilities.includes(capId)
        ? prev.capabilities.filter(c => c !== capId)
        : [...prev.capabilities, capId],
    }));
  };

  const toggleChannel = (chId) => {
    setForm((prev) => ({
      ...prev,
      allowedChannels: prev.allowedChannels.includes(chId)
        ? prev.allowedChannels.filter(c => c !== chId)
        : [...prev.allowedChannels, chId],
    }));
  };

  const loadTemplate = (tpl) => {
    setForm({
      id: null,
      name: tpl.name || tpl.label || '',
      role: tpl.role || '',
      charter: tpl.systemPrompt || tpl.charter || tpl.description || '',
      modelKey: tpl.modelKey || '',
      capabilities: Array.isArray(tpl.capabilities) ? [...tpl.capabilities] : ['read_projects'],
      allowedChannels: Array.isArray(tpl.allowedChannels) ? [...tpl.allowedChannels] : [],
      autonomyOverride: tpl.autonomyMode || tpl.autonomyOverride || 'inherit',
      syncToLounge: Boolean(tpl.syncToLounge),
    });
    onNotify?.(`Loaded bot template "${tpl.name || tpl.label || tpl.id}".`, 'info');
  };

  const startEdit = (bot) => {
    setForm({
      id: bot.id,
      name: bot.name || '',
      role: bot.role || '',
      charter: bot.systemPrompt || bot.charter || '',
      modelKey: bot.modelKey || '',
      capabilities: Array.isArray(bot.capabilities) ? [...bot.capabilities] : [],
      allowedChannels: Array.isArray(bot.allowedChannels) ? [...bot.allowedChannels] : [],
      autonomyOverride: bot.autonomyMode || bot.autonomyOverride || 'inherit',
      syncToLounge: Boolean(bot.syncedToLounge || bot.loungeAgentId),
    });
  };

  const configDefault = snapshot?.config?.autonomyMode || 'staged_auto';

  const handleSaveBot = useCallback(async (e) => {
    e?.preventDefault();
    const name = form.name.trim().slice(0, 80);
    const role = form.role.trim().slice(0, 80);
    if (!name || !role) {
      onNotify?.('Bot name and role are required.', 'warn');
      return;
    }
    if (saveLockRef.current) return;
    saveLockRef.current = true;
    setSaving(true);
    try {
      const payload = {
        name,
        role,
        systemPrompt: form.charter.trim(),
        modelKey: form.modelKey || '',
        capabilities: form.capabilities,
        allowedChannels: form.allowedChannels,
        autonomyMode: form.autonomyOverride === 'inherit' ? configDefault : form.autonomyOverride,
      };
      let saved;
      if (form.id) {
        saved = await updateAgencyBot(form.id, payload);
      } else {
        saved = await createAgencyBot(payload);
      }

      const targetId = saved?.id || form.id;
      let loungeError = null;
      if (form.syncToLounge && targetId) {
        try {
          await syncBotToAiLounge(targetId);
        } catch (err) {
          loungeError = err;
        }
      }

      if (!mountedRef.current) return;
      setForm(EMPTY_FORM);
      if (loungeError) {
        onNotify?.(
          `${form.id ? 'Updated' : 'Created'} bot "${name}", but AI Lounge sync failed: ${loungeError?.message || 'requires a local model'}`,
          'warn',
        );
      } else {
        onNotify?.(form.id ? `Updated bot "${name}".` : `Created bot "${name}".`, 'good');
      }
    } catch (err) {
      if (mountedRef.current) {
        onNotify?.(`Failed to save bot: ${err?.message || 'error'}`, 'bad');
      }
    } finally {
      saveLockRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }, [configDefault, form, onNotify]);

  const deleteBotCascade = useCallback(async (bot) => {
    if (!bot?.id || isCoreDirectorBot(bot)) return;
    try {
      await deleteAgencyBot(bot.id);
      if (form.id === bot.id) setForm(EMPTY_FORM);
      onNotify?.(`Deleted bot "${bot.name}".`, 'info');
    } catch (err) {
      onNotify?.(`Delete failed: ${err?.message || 'error'}`, 'bad');
    }
  }, [form.id, onNotify]);

  const handleSyncLounge = useCallback(async (bot) => {
    if (!bot?.id) return;
    setSyncingBotId(bot.id);
    try {
      await syncBotToAiLounge(bot.id);
      if (mountedRef.current) onNotify?.(`Synced "${bot.name}" to AI Lounge.`, 'good');
    } catch (err) {
      if (mountedRef.current) onNotify?.(`AI Lounge sync failed: ${err?.message || 'error'}`, 'bad');
    } finally {
      if (mountedRef.current) setSyncingBotId(null);
    }
  }, [onNotify]);

  const handleRunTest = useCallback(async (bot) => {
    if (!bot?.id || testLockRef.current.has(bot.id)) return;
    const prompt = String(testPrompts[bot.id] || '').trim() || `Introduce your role as ${bot.name} (${bot.role}) and verify your charter.`;
    testLockRef.current.add(bot.id);
    setTestingBotId(bot.id);
    try {
      const res = await runBotTestPrompt({ botId: bot.id, prompt });
      if (!mountedRef.current) return;
      setTestResults(prev => ({ ...prev, [bot.id]: res }));
    } catch (err) {
      if (mountedRef.current) {
        setTestResults(prev => ({ ...prev, [bot.id]: { ok: false, error: err?.message || 'Test failed' } }));
      }
    } finally {
      testLockRef.current.delete(bot.id);
      if (mountedRef.current) setTestingBotId(null);
    }
  }, [testPrompts]);

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 max-w-7xl mx-auto">
      {/* Left: Templates + Builder Form */}
      <section className="xl:col-span-5 space-y-3">
        {/* 1-Click Bot Templates */}
        {templates.length > 0 && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-2">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-purple-400" />
              1-Click Bot Templates
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {templates.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => loadTemplate(tpl)}
                  className="text-left rounded-lg border border-slate-800 bg-slate-950 p-2.5 hover:border-purple-500/60 transition-colors"
                >
                  <div className="text-[11.5px] font-semibold text-white">{tpl.name || tpl.label}</div>
                  <div className="text-[10px] text-cyan-300">{tpl.role}</div>
                  {tpl.description && (
                    <div className="text-[10px] text-slate-400 mt-1 line-clamp-2">{tpl.description}</div>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Custom Bot Builder Form */}
        <form onSubmit={handleSaveBot} className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
              <Plus className="w-4 h-4 text-cyan-400" />
              {form.id ? 'Edit Agency Bot' : 'Custom Bot Builder'}
            </h2>
            {form.id && (
              <button
                type="button"
                onClick={() => setForm(EMPTY_FORM)}
                className="text-[11px] text-slate-400 hover:text-white"
              >
                New Bot
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">Bot Name</label>
              <input
                type="text"
                value={form.name}
                onChange={(e) => setForm(f => ({ ...f, name: e.target.value }))}
                placeholder="e.g. Sentinel Auditor"
                className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-[11.5px] text-white"
              />
            </div>
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">Role / Title</label>
              <input
                type="text"
                value={form.role}
                onChange={(e) => setForm(f => ({ ...f, role: e.target.value }))}
                placeholder="e.g. Security & QA Specialist"
                className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-[11.5px] text-white"
              />
            </div>
          </div>

          <div>
            <label className="block text-[10px] text-slate-400 mb-1">Bot Charter / System Instructions</label>
            <textarea
              rows={3}
              value={form.charter}
              onChange={(e) => setForm(f => ({ ...f, charter: e.target.value }))}
              placeholder="Define responsibilities, tone, safety constraints, and deliverables..."
              className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-[11.5px] text-white"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">Model Assignment</label>
              <select
                value={form.modelKey}
                onChange={(e) => setForm(f => ({ ...f, modelKey: e.target.value }))}
                className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-[11px] text-slate-200"
              >
                <option value="">Inherit Council / Fallback</option>
                {groupedModels.map(([grp, items]) => (
                  <optgroup key={grp} label={grp}>
                    {items.map((m) => (
                      <option key={m.key} value={m.key}>
                        {m.loaded ? '● ' : ''}{m.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">Autonomy Override</label>
              <select
                value={form.autonomyOverride}
                onChange={(e) => setForm(f => ({ ...f, autonomyOverride: e.target.value }))}
                className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1.5 text-[11px] text-slate-200"
              >
                <option value="inherit">Inherit Agency Mode</option>
                <option value="supervised">Supervised (Always Approve)</option>
                <option value="staged_auto">Staged Auto</option>
                <option value="autonomous">Autonomous</option>
              </select>
            </div>
          </div>

          {/* Capabilities grouped by Ring 1 / Ring 2 / Ring 3 */}
          <div className="space-y-2">
            <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
              Capabilities by Privilege Ring
            </div>
            {[1, 2, 3].map((ring) => {
              const items = capabilitiesByRing[ring] || [];
              if (items.length === 0) return null;
              return (
                <div key={ring} className="rounded-lg border border-slate-800 bg-slate-950/70 p-2 space-y-1.5">
                  <div className={`text-[10px] font-bold uppercase ${
                    ring === 1 ? 'text-emerald-300' : ring === 2 ? 'text-amber-300' : 'text-rose-300'
                  }`}>
                    Ring {ring} · {ring === 1 ? 'Workspace & Read-Only' : ring === 2 ? 'External & Customer Data' : 'Host & Native Binaries'}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {items.map((cap) => (
                      <label key={cap.id} className="flex items-start gap-1.5 text-[11px] text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={form.capabilities.includes(cap.id)}
                          onChange={() => toggleCap(cap.id)}
                          className="mt-0.5"
                        />
                        <span>
                          <span className="font-medium">{cap.label}</span>
                          {cap.description && (
                            <span className="block text-[9.5px] text-slate-500">{cap.description}</span>
                          )}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              );
            })}

            {hasElevatedCareHostCombo && (
              <div className="rounded-lg border border-rose-500/70 bg-rose-950/40 p-2.5 flex items-start gap-2 text-[11px] text-rose-200">
                <ShieldAlert className="w-4 h-4 shrink-0 text-rose-400 mt-0.5" />
                <div>
                  <strong>High-Risk Privilege Combination:</strong> Combining{' '}
                  <code className="text-rose-100">customer_care</code> (untrusted inbound messages) with{' '}
                  <code className="text-rose-100">pc_host_action</code> risks indirect prompt injection against the host OS. Keep Supervised approval active or split into two bots.
                </div>
              </div>
            )}
          </div>

          {/* Allowed Channels */}
          <div className="space-y-1">
            <div className="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">
              Allowed Outbound Channels
            </div>
            <div className="flex flex-wrap gap-1.5">
              {channels.map((ch) => {
                const checked = form.allowedChannels.includes(ch.id);
                return (
                  <label
                    key={ch.id}
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[10.5px] cursor-pointer ${
                      checked
                        ? 'bg-cyan-950/40 border-cyan-600/60 text-cyan-200'
                        : 'bg-slate-950 border-slate-800 text-slate-400'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleChannel(ch.id)}
                      className="hidden"
                    />
                    <span>{ch.name || ch.label || ch.id}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-slate-800">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={form.syncToLounge}
                onChange={(e) => setForm(f => ({ ...f, syncToLounge: e.target.checked }))}
              />
              <Users className="w-3.5 h-3.5 text-purple-400" />
              Sync to AI Lounge
            </label>
            <button
              type="submit"
              disabled={saving || !form.name.trim() || !form.role.trim()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-gradient-to-r from-purple-600 to-cyan-600 text-white text-[11.5px] font-semibold disabled:opacity-40"
            >
              {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {form.id ? 'Update Bot' : 'Create Bot'}
            </button>
          </div>
        </form>
      </section>

      {/* Right: Existing Bots List + Sandbox Runner */}
      <section className="xl:col-span-7">
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
              <Bot className="w-4 h-4 text-purple-400" />
              Active Roster ({bots.length})
            </h2>
            <span className="text-[10.5px] text-slate-400">Core Directors are locked against deletion</span>
          </div>

          <div data-testid="agency-bots-list" className="space-y-2.5 max-h-[760px] overflow-y-auto pr-1">
            {bots.length === 0 ? (
              <div className="py-10 text-center text-[11.5px] text-slate-400 border border-dashed border-slate-800 rounded-lg">
                No bots registered yet. Create a custom bot or load a template on the left.
              </div>
            ) : (
              bots.map((bot) => {
                const isCore = isCoreDirectorBot(bot);
                const caps = Array.isArray(bot.capabilities) ? bot.capabilities : [];
                const comboWarn = (caps.includes('customer_care') || caps.includes('customer_care_draft')) && caps.includes('pc_host_action');
                const testOut = testResults[bot.id];
                const isTesting = testingBotId === bot.id;

                return (
                  <div key={bot.id} className="rounded-xl border border-slate-800 bg-slate-950/80 p-3 space-y-2.5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] font-bold text-white">{bot.name}</span>
                          <span className="text-[11px] text-cyan-300">{bot.role}</span>
                          {isCore && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-purple-950/60 border border-purple-600/50 text-[9.5px] text-purple-200 font-semibold">
                              <Lock className="w-2.5 h-2.5" /> Core Director
                            </span>
                          )}
                          {comboWarn && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-rose-950/60 border border-rose-600/60 text-[9.5px] text-rose-200 font-semibold">
                              <ShieldAlert className="w-2.5 h-2.5" /> Care + Host Risk
                            </span>
                          )}
                          {(bot.syncedToLounge || bot.loungeAgentId) && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-emerald-950/40 border border-emerald-700/50 text-[9.5px] text-emerald-200">
                              <CheckCircle2 className="w-2.5 h-2.5" /> AI Lounge
                            </span>
                          )}
                        </div>
                        {(bot.systemPrompt || bot.charter) && (
                          <p className="text-[11px] text-slate-400 mt-1 line-clamp-2">{bot.systemPrompt || bot.charter}</p>
                        )}
                        <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                          <span className="text-[10px] text-slate-500">
                            Model: <strong className="text-slate-300">{bot.modelKey ? describeModelKey(bot.modelKey) : 'Council / Fallback'}</strong>
                          </span>
                          {caps.map((c) => (
                            <span key={c} className="px-1.5 py-0.2 rounded bg-slate-900 border border-slate-800 text-[9.5px] text-slate-300">
                              {c}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => startEdit(bot)}
                          title="Edit bot"
                          className="p-1.5 rounded border border-slate-700 text-slate-300 hover:text-white"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={syncingBotId === bot.id}
                          onClick={() => handleSyncLounge(bot)}
                          title="Sync to AI Lounge"
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-purple-600/50 bg-purple-950/30 text-[10.5px] text-purple-200 hover:bg-purple-900/40 disabled:opacity-40"
                        >
                          <Users className="w-3 h-3" />
                          {syncingBotId === bot.id ? 'Syncing…' : 'Lounge Sync'}
                        </button>
                        {!isCore && (
                          <button
                            type="button"
                            onClick={() => deleteBotCascade(bot)}
                            title="Delete custom bot"
                            className="p-1.5 rounded border border-slate-700 text-slate-400 hover:text-rose-300 hover:border-rose-700"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Inline Test Prompt Sandbox */}
                    <div className="pt-2 border-t border-slate-800/80 space-y-1.5">
                      <div className="flex items-center gap-1.5">
                        <MessageSquare className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                        <input
                          type="text"
                          value={testPrompts[bot.id] || ''}
                          onChange={(e) => setTestPrompts(p => ({ ...p, [bot.id]: e.target.value }))}
                          placeholder={`Test prompt for ${bot.name}…`}
                          className="flex-1 bg-slate-900 border border-slate-800 rounded px-2 py-1 text-[11px] text-white placeholder:text-slate-500"
                        />
                        <button
                          type="button"
                          disabled={isTesting}
                          onClick={() => handleRunTest(bot)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-cyan-700/30 border border-cyan-600/50 text-[10.5px] text-cyan-100 hover:bg-cyan-700/50 disabled:opacity-40"
                        >
                          {isTesting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                          Test Prompt
                        </button>
                      </div>
                      {testOut && (
                        <div className="rounded bg-slate-900 border border-slate-800 p-2 text-[11px] space-y-1">
                          <div className="flex items-center justify-between text-[10px]">
                            <span className="inline-flex items-center gap-1 text-emerald-300 font-semibold">
                              <ShieldCheck className="w-3 h-3" /> Sandbox Output
                            </span>
                            {(testOut.mode || testOut.executionMode) && (
                              <span className="px-1.5 py-0.2 rounded bg-slate-950 border border-slate-700 text-cyan-300">
                                {testOut.mode || testOut.executionMode}
                              </span>
                            )}
                          </div>
                          <div className="text-slate-200 whitespace-pre-wrap">
                            {testOut.reply || testOut.output || testOut.error || JSON.stringify(testOut)}
                          </div>
                        </div>
                      )}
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
