import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, DollarSign, Globe, Inbox, KeyRound,
  Loader2, Lock, Mail, MessageSquare, Plus, Radio, RefreshCw, Send,
  ShieldAlert, ShieldCheck, Trash2, Unlock, WifiOff, X,
} from 'lucide-react';
import { db } from '../../../../database/sovereignDatabase.js';
import { credentialEnclave } from '../../../../services/credentialEnclaveService.js';
import {
  updateAgencyConfig,
  upsertChannelConfig,
} from '../../../../services/agency/agencyStore.js';
import {
  AGENCY_CHANNEL_CATALOG,
  saveChannelCredentials,
  getChannelCredentialStatus,
  deleteChannelCredentials,
  dispatchChannelAction,
  approveAndExecuteAction,
  rejectApprovalAction,
  pingChannelConnection,
} from '../../../../services/agency/channelDispatcher.js';
import {
  TICKET_RISKS,
  syncCustomerCareTickets,
  createManualTicket,
  draftCustomerCareReply,
  sendCustomerCareReply,
} from '../../../../services/agency/customerCareEngine.js';

const FALLBACK_CATALOG = [
  { id: 'sovereign_mesh', label: 'Sovereign Mesh', kind: 'native', fields: [] },
  { id: 'sovereign_social', label: 'Sovereign Social', kind: 'native', fields: [] },
  { id: 'sovereign_mail', label: 'Sovereign Mail', kind: 'native', fields: [] },
  { id: 'commerce_tunnel', label: 'Commerce Tunnel', kind: 'native', fields: [] },
  { id: 'os_apps', label: 'Sovereign OS Apps', kind: 'native', fields: [] },
  { id: 'x_api', label: 'X (Twitter) API', kind: 'external', fields: [{ key: 'bearerToken', label: 'Bearer / OAuth Token' }] },
  { id: 'discord_webhook', label: 'Discord Webhook', kind: 'external', fields: [{ key: 'webhookUrl', label: 'Webhook URL' }] },
  { id: 'slack_webhook', label: 'Slack Webhook', kind: 'external', fields: [{ key: 'webhookUrl', label: 'Webhook URL' }] },
  { id: 'telegram_bot', label: 'Telegram Bot', kind: 'external', fields: [{ key: 'botToken', label: 'Bot Token' }, { key: 'chatId', label: 'Chat ID' }] },
  { id: 'resend_email', label: 'Resend Email', kind: 'external', fields: [{ key: 'apiKey', label: 'API Key' }, { key: 'fromEmail', label: 'From Email' }] },
  { id: 'sendgrid_email', label: 'SendGrid Email', kind: 'external', fields: [{ key: 'apiKey', label: 'API Key' }, { key: 'fromEmail', label: 'From Email' }] },
  { id: 'github_api', label: 'GitHub API', kind: 'external', fields: [{ key: 'token', label: 'Personal Access Token' }, { key: 'repo', label: 'Owner/Repo' }] },
  { id: 'custom_webhook', label: 'Custom Webhook', kind: 'external', fields: [{ key: 'webhookUrl', label: 'Endpoint URL' }, { key: 'authHeader', label: 'Auth Header (Optional)' }] },
];

function normalizeCatalog(raw) {
  if (Array.isArray(raw) && raw.length > 0) return raw;
  if (raw && typeof raw === 'object') {
    const entries = Object.entries(raw);
    if (entries.length > 0) {
      return entries.map(([id, v]) => ({ id, ...(v || {}) }));
    }
  }
  return FALLBACK_CATALOG;
}

function isNativeChannel(ch) {
  if (!ch) return false;
  if (ch.native || ch.kind === 'sovereign_native' || ch.kind === 'native' || ch.category === 'native' || ch.sovereign) return true;
  return ['sovereign_mesh', 'sovereign_social', 'sovereign_mail', 'sovereign_commerce_tunnel', 'sovereign_os_app', 'commerce_tunnel', 'os_apps'].includes(ch.id);
}

function getChannelFields(ch) {
  if (Array.isArray(ch?.authFields) && ch.authFields.length > 0) {
    return ch.authFields.map((f) =>
      typeof f === 'string'
        ? { key: f, label: f, secret: !/chatId|fromEmail|repo|handle|domain/i.test(f) }
        : { key: f.key || f.name, label: f.label || f.key, secret: f.secret !== false },
    );
  }
  if (Array.isArray(ch?.fields) && ch.fields.length > 0) {
    return ch.fields.map((f) =>
      typeof f === 'string'
        ? { key: f, label: f, secret: true }
        : { key: f.key || f.name, label: f.label || f.key, secret: f.secret !== false },
    );
  }
  if (Array.isArray(ch?.requiredKeys) && ch.requiredKeys.length > 0) {
    return ch.requiredKeys.map(k => ({ key: k, label: k, secret: true }));
  }
  if (isNativeChannel(ch)) return [];
  return [{ key: 'apiKey', label: 'API Key / Webhook URL', secret: true }];
}

function riskBadgeClass(risk) {
  const r = String(risk || TICKET_RISKS?.LOW || 'low').toLowerCase();
  if (r === 'high' || r === 'critical') return 'bg-rose-950/60 border-rose-500/70 text-rose-200';
  if (r === 'medium') return 'bg-amber-950/50 border-amber-500/60 text-amber-200';
  return 'bg-emerald-950/40 border-emerald-700/50 text-emerald-200';
}

export default function ChannelsAndCareTab({ snapshot, airGapped = false, onNotify }) {
  const config = snapshot?.config || snapshot?.settings || {};
  const channelsConfig = snapshot?.channels || {};
  const snapApprovals = snapshot?.approvals;
  const snapTickets = snapshot?.tickets;
  const approvals = useMemo(() => (Array.isArray(snapApprovals) ? snapApprovals : []), [snapApprovals]);
  const tickets = useMemo(() => (Array.isArray(snapTickets) ? snapTickets : []), [snapTickets]);
  const catalog = useMemo(() => normalizeCatalog(AGENCY_CHANNEL_CATALOG), []);

  // Credential Enclave State
  const [enclaveStatus, setEnclaveStatus] = useState(() => credentialEnclave.getStatus());
  const [hasVault, setHasVault] = useState(true);
  const [passphrase, setPassphrase] = useState('');
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState('');

  // Caps State (override while editing; falls back to synced config)
  const [hourlyCapInput, setHourlyCapInput] = useState(null);
  const [dailySpendCapInput, setDailySpendCapInput] = useState(null);
  const hourlyCap = hourlyCapInput ?? Number(config.hourlyActionCap ?? 30);
  const dailySpendCap = dailySpendCapInput ?? (Number(config.dailySpendCapCents ?? 2500) / 100);
  const [savingCaps, setSavingCaps] = useState(false);

  // Channel credentials & quick composer state
  const [credStatuses, setCredStatuses] = useState({});
  const [secretInputs, setSecretInputs] = useState({});
  const [pingingId, setPingingId] = useState(null);
  const [campaignComposerId, setCampaignComposerId] = useState(null);
  const [campaignDraft, setCampaignDraft] = useState({ title: '', message: '', target: '' });
  const [stagingAction, setStagingAction] = useState(false);

  // Approval Queue Locks
  const [approvalBusyIds, setApprovalBusyIds] = useState({});

  // Customer Care Desk State
  const [syncingInbox, setSyncingInbox] = useState(false);
  const [showNewTicket, setShowNewTicket] = useState(false);
  const [ticketForm, setTicketForm] = useState({
    customerName: '',
    channel: 'sovereign_mail',
    subject: '',
    body: '',
    orderId: '',
  });
  const [selectedTicketId, setSelectedTicketId] = useState(null);
  const [replyEdits, setReplyEdits] = useState({});
  const [refundEdits, setRefundEdits] = useState({});
  const [replyChannelEdits, setReplyChannelEdits] = useState({});
  const [draftingReply, setDraftingReply] = useState(false);
  const [sendingReply, setSendingReply] = useState(false);

  const mountedRef = useRef(true);
  const approvalLocksRef = useRef(new Set());
  const replyLockRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    db.enclave_records.get('enclave_passphrase_verifier')
      .then((rec) => {
        if (mountedRef.current) setHasVault(Boolean(rec));
      })
      .catch(() => {});

    const unsub = credentialEnclave.subscribe(() => {
      if (mountedRef.current) {
        setEnclaveStatus(credentialEnclave.getStatus());
      }
    });
    return () => {
      mountedRef.current = false;
      unsub?.();
    };
  }, []);

  const refreshCredStatuses = useCallback(async () => {
    const entries = await Promise.all(
      catalog.map(async (ch) => {
        try {
          const st = await getChannelCredentialStatus(ch.id);
          return [ch.id, st];
        } catch {
          return [ch.id, { configured: false }];
        }
      }),
    );
    if (mountedRef.current) {
      setCredStatuses(Object.fromEntries(entries));
    }
  }, [catalog]);

  useEffect(() => {
    refreshCredStatuses();
  }, [refreshCredStatuses, enclaveStatus.isUnlocked]);

  const effectiveTicketId = useMemo(() => {
    if (selectedTicketId && tickets.some(t => t.id === selectedTicketId)) return selectedTicketId;
    return tickets[0]?.id || null;
  }, [selectedTicketId, tickets]);

  const selectedTicket = useMemo(
    () => tickets.find(t => t.id === effectiveTicketId) || null,
    [effectiveTicketId, tickets],
  );

  const replyText = effectiveTicketId
    ? (replyEdits[effectiveTicketId] ?? selectedTicket?.draftReply ?? '')
    : '';
  const approveRefund = effectiveTicketId ? Boolean(refundEdits[effectiveTicketId]) : false;
  const defaultReplyChannel = selectedTicket?.replyChannelId
    || selectedTicket?.channelId
    || (selectedTicket?.source === 'novamail' ? 'sovereign_mail' : 'sovereign_mail');
  const selectedReplyChannel = effectiveTicketId
    ? (replyChannelEdits[effectiveTicketId] ?? defaultReplyChannel)
    : 'sovereign_mail';

  const handleEnclaveUnlock = useCallback(async (e) => {
    e?.preventDefault();
    if (!passphrase) {
      setUnlockError('Enter your master passphrase.');
      return;
    }
    setUnlocking(true);
    setUnlockError('');
    try {
      await credentialEnclave.unlock(passphrase);
      if (!mountedRef.current) return;
      setPassphrase('');
      setHasVault(true);
      setEnclaveStatus(credentialEnclave.getStatus());
      await refreshCredStatuses();
      onNotify?.('AES-256-GCM Credential Enclave unlocked.', 'good');
    } catch (err) {
      if (mountedRef.current) {
        setUnlockError(err?.message || 'Passphrase rejected.');
      }
    } finally {
      if (mountedRef.current) setUnlocking(false);
    }
  }, [onNotify, passphrase, refreshCredStatuses]);

  const handleEnclaveLock = useCallback(() => {
    credentialEnclave.lock('manual');
    setSecretInputs({});
    setEnclaveStatus(credentialEnclave.getStatus());
    onNotify?.('Credential Enclave locked.', 'info');
  }, [onNotify]);

  const handleSaveCaps = useCallback(async (e) => {
    e?.preventDefault();
    const safeHourly = Math.max(1, Math.min(10000, Math.floor(Number(hourlyCap) || 1)));
    const safeSpend = Math.max(0, Math.min(100000, Number(dailySpendCap) || 0));
    setSavingCaps(true);
    try {
      await updateAgencyConfig({
        hourlyActionCap: safeHourly,
        dailySpendCapCents: Math.round(safeSpend * 100),
      });
      if (mountedRef.current) {
        setHourlyCapInput(null);
        setDailySpendCapInput(null);
        onNotify?.(`Updated agency caps (${safeHourly}/hr, $${safeSpend.toFixed(2)}/day).`, 'good');
      }
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Failed to save caps: ${err?.message || 'error'}`, 'bad');
    } finally {
      if (mountedRef.current) setSavingCaps(false);
    }
  }, [dailySpendCap, hourlyCap, onNotify]);

  const handleSaveChannelCreds = useCallback(async (channelId) => {
    const values = secretInputs[channelId] || {};
    const hasValue = Object.values(values).some(v => String(v || '').trim().length > 0);
    if (!hasValue) {
      onNotify?.('Enter at least one credential field before saving.', 'warn');
      return;
    }
    try {
      await saveChannelCredentials(channelId, values);
      if (!mountedRef.current) return;
      setSecretInputs(prev => {
        const next = { ...prev };
        delete next[channelId];
        return next;
      });
      await refreshCredStatuses();
      onNotify?.(`Encrypted credentials saved for ${channelId}.`, 'good');
    } catch (err) {
      onNotify?.(`Save credentials failed: ${err?.message || 'Unlock Enclave first.'}`, 'bad');
    }
  }, [onNotify, refreshCredStatuses, secretInputs]);

  const handleDeleteChannelCreds = useCallback(async (channelId) => {
    try {
      await deleteChannelCredentials(channelId);
      await refreshCredStatuses();
      onNotify?.(`Purged encrypted credentials for ${channelId}.`, 'info');
    } catch (err) {
      onNotify?.(`Purge failed: ${err?.message || 'error'}`, 'bad');
    }
  }, [onNotify, refreshCredStatuses]);

  const handlePingChannel = useCallback(async (channelId) => {
    setPingingId(channelId);
    try {
      const res = await pingChannelConnection(channelId);
      if (!mountedRef.current) return;
      onNotify?.(
        res?.ok ? `${channelId}: ${res.message || 'Connection ready'}` : `${channelId}: ${res?.error || res?.message || 'Check config'}`,
        res?.ok ? 'good' : 'warn',
      );
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Connection test failed: ${err?.message || 'error'}`, 'bad');
    } finally {
      if (mountedRef.current) setPingingId(null);
    }
  }, [onNotify]);

  const handleStageCampaign = useCallback(async (e, channelId) => {
    e?.preventDefault();
    const message = campaignDraft.message.trim();
    if (!message) {
      onNotify?.('Enter a campaign or post message.', 'warn');
      return;
    }
    setStagingAction(true);
    try {
      const res = await dispatchChannelAction({
        channelId,
        title: campaignDraft.title.trim() || `Campaign via ${channelId}`,
        summary: message.slice(0, 300),
        payload: {
          content: message,
          message,
          text: message,
          target: campaignDraft.target.trim() || undefined,
        },
        autonomyMode: 'supervised',
      });
      if (!mountedRef.current) return;
      setCampaignComposerId(null);
      setCampaignDraft({ title: '', message: '', target: '' });
      onNotify?.(
        res?.staged ? `Staged outbound campaign in Approval Queue.` : `Dispatched via ${channelId}.`,
        'good',
      );
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Stage campaign failed: ${err?.message || 'error'}`, 'bad');
    } finally {
      if (mountedRef.current) setStagingAction(false);
    }
  }, [campaignDraft, onNotify]);

  const handleApproveAction = useCallback(async (approvalId) => {
    if (!approvalId || approvalLocksRef.current.has(approvalId)) return;
    approvalLocksRef.current.add(approvalId);
    setApprovalBusyIds(p => ({ ...p, [approvalId]: true }));
    try {
      const res = await approveAndExecuteAction(approvalId);
      if (mountedRef.current) {
        const errMsg = res?.result?.error || res?.error || 'blocked';
        onNotify?.(
          res?.ok === false ? `Dispatch warning: ${errMsg}` : 'Approved & dispatched action.',
          res?.ok === false ? 'warn' : 'good',
        );
      }
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Approve & dispatch failed: ${err?.message || 'error'}`, 'bad');
    } finally {
      approvalLocksRef.current.delete(approvalId);
      if (mountedRef.current) {
        setApprovalBusyIds(p => {
          const next = { ...p };
          delete next[approvalId];
          return next;
        });
      }
    }
  }, [onNotify]);

  const handleRejectAction = useCallback(async (approvalId) => {
    if (!approvalId || approvalLocksRef.current.has(approvalId)) return;
    approvalLocksRef.current.add(approvalId);
    setApprovalBusyIds(p => ({ ...p, [approvalId]: true }));
    try {
      await rejectApprovalAction(approvalId);
      if (mountedRef.current) onNotify?.('Rejected staged outbound action.', 'info');
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Reject failed: ${err?.message || 'error'}`, 'bad');
    } finally {
      approvalLocksRef.current.delete(approvalId);
      if (mountedRef.current) {
        setApprovalBusyIds(p => {
          const next = { ...p };
          delete next[approvalId];
          return next;
        });
      }
    }
  }, [onNotify]);

  const handleSyncInbox = useCallback(async () => {
    setSyncingInbox(true);
    try {
      const res = await syncCustomerCareTickets();
      if (mountedRef.current) {
        const count = Array.isArray(res) ? res.length : Number(res?.added ?? res?.synced ?? 0);
        onNotify?.(count > 0 ? `Synced ${count} customer care ticket(s).` : 'Inbox & orders synced.', 'good');
      }
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Sync failed: ${err?.message || 'error'}`, 'bad');
    } finally {
      if (mountedRef.current) setSyncingInbox(false);
    }
  }, [onNotify]);

  const handleCreateTicket = useCallback(async (e) => {
    e?.preventDefault();
    const subject = ticketForm.subject.trim();
    const body = ticketForm.body.trim();
    if (!subject || !body) {
      onNotify?.('Ticket subject and message are required.', 'warn');
      return;
    }
    try {
      const custName = ticketForm.customerName.trim() || 'Guest Customer';
      const created = await createManualTicket({
        customerName: custName,
        customerAddress: ticketForm.channel === 'sovereign_mail' ? custName : '',
        source: ticketForm.channel === 'sovereign_mail' ? 'novamail' : ticketForm.channel,
        channelId: ticketForm.channel,
        subject,
        body,
        orderId: ticketForm.orderId.trim() || undefined,
      });
      if (!mountedRef.current) return;
      setTicketForm({ customerName: '', channel: 'sovereign_mail', subject: '', body: '', orderId: '' });
      setShowNewTicket(false);
      if (created?.id) setSelectedTicketId(created.id);
      onNotify?.('Logged customer care ticket.', 'good');
    } catch (err) {
      onNotify?.(`Create ticket failed: ${err?.message || 'error'}`, 'bad');
    }
  }, [onNotify, ticketForm]);

  const handleDraftReply = useCallback(async () => {
    if (!selectedTicket?.id) return;
    const ticketId = selectedTicket.id;
    setDraftingReply(true);
    try {
      const res = await draftCustomerCareReply({ ticketId });
      if (!mountedRef.current) return;
      const drafted = res?.draft || res?.reply || res?.text || '';
      if (drafted) setReplyEdits(prev => ({ ...prev, [ticketId]: drafted }));
      onNotify?.(`Aura drafted reply (${res?.mode || res?.executionMode || 'care_engine'}).`, 'good');
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Draft reply failed: ${err?.message || 'error'}`, 'bad');
    } finally {
      if (mountedRef.current) setDraftingReply(false);
    }
  }, [onNotify, selectedTicket]);

  const handleSendReply = useCallback(async (stageOnly) => {
    if (!selectedTicket?.id || replyLockRef.current) return;
    const text = replyText.trim();
    if (!text) {
      onNotify?.('Write or draft a reply first.', 'warn');
      return;
    }
    replyLockRef.current = true;
    setSendingReply(true);
    try {
      const res = await sendCustomerCareReply({
        ticketId: selectedTicket.id,
        replyText: text,
        approveRefund,
        channelId: selectedReplyChannel,
        autonomyMode: stageOnly ? 'supervised' : undefined,
      });
      if (!mountedRef.current) return;
      onNotify?.(
        res?.staged || stageOnly ? 'Reply staged into Approval Queue.' : 'Customer care reply sent.',
        'good',
      );
    } catch (err) {
      if (mountedRef.current) onNotify?.(`Reply failed: ${err?.message || 'error'}`, 'bad');
    } finally {
      replyLockRef.current = false;
      if (mountedRef.current) setSendingReply(false);
    }
  }, [approveRefund, onNotify, replyText, selectedReplyChannel, selectedTicket]);

  return (
    <div className="space-y-4 max-w-7xl mx-auto">
      {/* AES-256-GCM Credential Enclave Inline Unlock/Initialize Bar + Rate/Spend Caps */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className={`w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 ${
            enclaveStatus.isUnlocked
              ? 'bg-emerald-950/50 border-emerald-500/50 text-emerald-300'
              : 'bg-amber-950/50 border-amber-500/50 text-amber-300'
          }`}>
            {enclaveStatus.isUnlocked ? <Unlock className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
          </div>
          <div>
            <div className="text-[12px] font-bold text-white flex items-center gap-1.5">
              <span>AES-256-GCM Credential Enclave</span>
              <span className={`px-1.5 py-0.2 rounded border text-[9.5px] ${
                enclaveStatus.isUnlocked
                  ? 'bg-emerald-950/40 border-emerald-600/50 text-emerald-200'
                  : 'bg-amber-950/40 border-amber-600/50 text-amber-200'
              }`}>
                {enclaveStatus.isUnlocked ? 'Unlocked' : hasVault ? 'Locked' : 'Uninitialized'}
              </span>
            </div>
            <div className="text-[10.5px] text-slate-400">
              {enclaveStatus.isUnlocked
                ? `Encrypted channel API keys & webhooks unlocked in volatile RAM (auto-locks after ${enclaveStatus.idleTimeoutMinutes}m idle).`
                : hasVault
                  ? 'Enter your Sovereign Enclave passphrase to save or dispatch encrypted external channel credentials.'
                  : 'No enclave vault initialized yet. Choose a master passphrase to initialize AES-256-GCM storage.'}
            </div>
          </div>
        </div>

        {enclaveStatus.isUnlocked ? (
          <button
            type="button"
            onClick={handleEnclaveLock}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-700 bg-slate-950 text-[11px] text-slate-200 hover:border-amber-500/60"
          >
            <Lock className="w-3.5 h-3.5 text-amber-300" />
            Lock Enclave
          </button>
        ) : (
          <form onSubmit={handleEnclaveUnlock} className="flex flex-wrap items-center gap-1.5">
            <input
              type="password"
              autoComplete="off"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder={hasVault ? 'Master passphrase…' : 'New master passphrase…'}
              className="bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1 text-[11.5px] text-white w-52"
            />
            <button
              type="submit"
              disabled={unlocking || !passphrase}
              className="inline-flex items-center gap-1 px-3 py-1 rounded-md bg-amber-600 text-white text-[11px] font-semibold hover:bg-amber-500 disabled:opacity-40"
            >
              {unlocking ? <Loader2 className="w-3 h-3 animate-spin" /> : <KeyRound className="w-3 h-3" />}
              {hasVault ? 'Unlock Enclave' : 'Initialize Enclave'}
            </button>
            {unlockError && <span className="text-[10.5px] text-rose-300">{unlockError}</span>}
          </form>
        )}
      </section>

      {/* Hourly Action Cap & Daily Spend Cap */}
      <form onSubmit={handleSaveCaps} className="rounded-xl border border-slate-800 bg-slate-900/60 px-3.5 py-2.5 flex flex-wrap items-center gap-3">
        <span className="text-[11px] font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
          <DollarSign className="w-3.5 h-3.5 text-emerald-400" />
          Safety &amp; Budget Caps
        </span>
        <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300">
          Hourly Action Cap:
          <input
            type="number"
            min={1}
            max={10000}
            value={hourlyCap}
            onChange={(e) => setHourlyCapInput(e.target.value)}
            className="w-20 bg-slate-950 border border-slate-700 rounded px-2 py-0.5 text-white"
          />
        </label>
        <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300">
          Daily Spend Cap ($ USD):
          <input
            type="number"
            min={0}
            step="0.5"
            value={dailySpendCap}
            onChange={(e) => setDailySpendCapInput(e.target.value)}
            className="w-24 bg-slate-950 border border-slate-700 rounded px-2 py-0.5 text-white"
          />
        </label>
        <button
          type="submit"
          disabled={savingCaps}
          className="ml-auto px-2.5 py-1 rounded border border-emerald-600/50 bg-emerald-950/40 text-[11px] text-emerald-200 hover:bg-emerald-900/50 disabled:opacity-40"
        >
          {savingCaps ? 'Saving…' : 'Save Caps'}
        </button>
      </form>

      {/* Channels & Credentials Grid */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
              <Radio className="w-4 h-4 text-cyan-400" />
              Sovereign Native &amp; External Channels
            </h2>
            <p className="text-[11px] text-slate-400">
              Secrets are encrypted via AES-256-GCM and never stored or displayed in plaintext.
            </p>
          </div>
          {airGapped && (
            <span className="inline-flex items-center gap-1 px-2 py-1 rounded border border-amber-600/50 bg-amber-950/40 text-[10.5px] text-amber-200">
              <WifiOff className="w-3 h-3" /> Air-Gap Active: External channels blocked
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          {catalog.map((ch) => {
            const native = isNativeChannel(ch);
            const chCfg = channelsConfig[ch.id] || {};
            const enabled = chCfg.enabled !== false;
            const status = credStatuses[ch.id] || {};
            const fields = getChannelFields(ch);
            const composerOpen = campaignComposerId === ch.id;
            const blockedByAirGap = airGapped && !native;

            return (
              <div key={ch.id} className="rounded-xl border border-slate-800 bg-slate-950/80 p-3 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5">
                      {native ? <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" /> : <Globe className="w-3.5 h-3.5 text-cyan-400" />}
                      <span className="text-[12px] font-bold text-white">{ch.label || ch.name || ch.id}</span>
                    </div>
                    <div className="flex items-center gap-1.5 mt-0.5 text-[10px]">
                      <span className={native ? 'text-emerald-300' : 'text-slate-400'}>
                        {native ? 'Sovereign Native' : 'External API'}
                      </span>
                      {!native && (
                        <span className={`px-1.5 py-0.2 rounded border ${
                          status.configured
                            ? 'bg-emerald-950/40 border-emerald-700/50 text-emerald-200'
                            : 'bg-slate-900 border-slate-700 text-slate-400'
                        }`}>
                          {status.configured ? 'Encrypted Creds Saved' : 'Not Configured'}
                        </span>
                      )}
                    </div>
                  </div>

                  <label className="inline-flex items-center gap-1 text-[10.5px] text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => upsertChannelConfig(ch.id, { enabled: e.target.checked })}
                    />
                    Enabled
                  </label>
                </div>

                {blockedByAirGap && (
                  <div className="text-[10px] text-amber-300 bg-amber-950/30 border border-amber-700/40 rounded px-2 py-1">
                    Blocked by Air-Gap Policy until online endpoints are re-enabled.
                  </div>
                )}

                {fields.length > 0 && (
                  <div className="space-y-1.5">
                    {fields.map((field) => (
                      <input
                        key={field.key}
                        type={field.secret === false ? 'text' : 'password'}
                        autoComplete="off"
                        value={secretInputs[ch.id]?.[field.key] || ''}
                        onChange={(e) =>
                          setSecretInputs((prev) => ({
                            ...prev,
                            [ch.id]: { ...(prev[ch.id] || {}), [field.key]: e.target.value },
                          }))
                        }
                        placeholder={status.configured ? `${field.label} (saved — enter to replace)` : field.label}
                        className="w-full bg-slate-900 border border-slate-800 rounded px-2 py-1 text-[11px] text-white placeholder:text-slate-500"
                      />
                    ))}
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={!enclaveStatus.isUnlocked}
                        onClick={() => handleSaveChannelCreds(ch.id)}
                        className="flex-1 py-1 rounded border border-cyan-600/50 bg-cyan-950/30 text-[10.5px] text-cyan-200 hover:bg-cyan-900/40 disabled:opacity-40"
                      >
                        {enclaveStatus.isUnlocked ? 'Save Encrypted' : 'Unlock Enclave to Save'}
                      </button>
                      {status.configured && (
                        <button
                          type="button"
                          onClick={() => handleDeleteChannelCreds(ch.id)}
                          title="Purge encrypted credentials"
                          className="p-1 rounded border border-slate-700 text-slate-400 hover:text-rose-300"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                <div className="flex items-center gap-1.5 pt-1 border-t border-slate-800/80">
                  <button
                    type="button"
                    disabled={pingingId === ch.id}
                    onClick={() => handlePingChannel(ch.id)}
                    className="px-2 py-1 rounded border border-slate-700 bg-slate-900 text-[10.5px] text-slate-200 hover:border-slate-500 disabled:opacity-40"
                  >
                    {pingingId === ch.id ? 'Testing…' : 'Test Connection'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setCampaignComposerId(composerOpen ? null : ch.id)}
                    className="ml-auto px-2 py-1 rounded border border-purple-600/50 bg-purple-950/30 text-[10.5px] text-purple-200 hover:bg-purple-900/40"
                  >
                    Stage Quick Post / Campaign
                  </button>
                </div>

                {composerOpen && (
                  <form onSubmit={(e) => handleStageCampaign(e, ch.id)} className="rounded border border-slate-700 bg-slate-900 p-2 space-y-1.5">
                    <input
                      type="text"
                      value={campaignDraft.title}
                      onChange={(e) => setCampaignDraft(d => ({ ...d, title: e.target.value }))}
                      placeholder="Campaign title (optional)"
                      className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1 text-[11px] text-white"
                    />
                    <input
                      type="text"
                      value={campaignDraft.target}
                      onChange={(e) => setCampaignDraft(d => ({ ...d, target: e.target.value }))}
                      placeholder="Recipient / channel target (optional)"
                      className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1 text-[11px] text-white"
                    />
                    <textarea
                      rows={2}
                      value={campaignDraft.message}
                      onChange={(e) => setCampaignDraft(d => ({ ...d, message: e.target.value }))}
                      placeholder="Post or message content…"
                      className="w-full bg-slate-950 border border-slate-800 rounded px-2 py-1 text-[11px] text-white"
                    />
                    <div className="flex justify-end gap-1.5">
                      <button type="button" onClick={() => setCampaignComposerId(null)} className="px-2 py-0.5 text-[10.5px] text-slate-400">
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={stagingAction || !campaignDraft.message.trim()}
                        className="px-2.5 py-0.5 rounded bg-purple-600 text-white text-[10.5px] font-semibold disabled:opacity-40"
                      >
                        Stage for Approval
                      </button>
                    </div>
                  </form>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Bottom Grid: Staged Outbound Approval Queue + Customer Care Desk */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* Staged Outbound Approval Queue */}
        <section className="xl:col-span-5 rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 text-amber-400" />
              Staged Outbound Approval Queue
            </h2>
            <span className="text-[10.5px] text-slate-400">
              {approvals.filter(a => a.status === 'pending').length} pending
            </span>
          </div>

          <div data-testid="agency-approvals-list" className="space-y-2 max-h-[440px] overflow-y-auto pr-1">
            {approvals.length === 0 ? (
              <div className="py-8 text-center text-[11px] text-slate-500 border border-dashed border-slate-800 rounded-lg">
                No staged outbound actions. Stage a campaign or care reply to review before dispatch.
              </div>
            ) : (
              approvals.map((item) => {
                const status = item.status || 'pending';
                const busy = Boolean(approvalBusyIds[item.id]);
                const previewText = item.summary || item.request?.payload?.content || item.payload?.message || item.payload?.text || item.payload?.body || '';
                return (
                  <div key={item.id} className="rounded-lg border border-slate-800 bg-slate-950/90 p-2.5 space-y-1.5 text-[11px]">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-semibold text-white truncate">{item.title || item.channelId || 'Outbound Action'}</div>
                        <div className="text-[10px] text-slate-400">
                          Channel: <strong className="text-cyan-300">{item.channelId || item.channel || 'channel'}</strong>
                          {item.createdAt ? ` · ${new Date(item.createdAt).toLocaleString()}` : ''}
                        </div>
                      </div>
                      <span className={`px-1.5 py-0.2 rounded border text-[9.5px] font-semibold ${
                        status === 'pending'
                          ? 'bg-amber-950/50 border-amber-500/60 text-amber-200'
                          : status === 'approved' || status === 'executed' || status === 'dispatched'
                            ? 'bg-emerald-950/50 border-emerald-600/50 text-emerald-200'
                            : 'bg-rose-950/50 border-rose-600/50 text-rose-200'
                      }`}>
                        {status}
                      </span>
                    </div>
                    {previewText && (
                      <div className="text-slate-300 bg-slate-900 border border-slate-800 rounded p-2 whitespace-pre-wrap line-clamp-3">
                        {previewText}
                      </div>
                    )}
                    {status === 'pending' && (
                      <div className="flex items-center justify-end gap-1.5 pt-1">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleRejectAction(item.id)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 text-slate-300 hover:text-rose-200 text-[10.5px] disabled:opacity-40"
                        >
                          <X className="w-3 h-3" /> Reject
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleApproveAction(item.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-600 text-white text-[10.5px] font-semibold hover:bg-emerald-500 disabled:opacity-40"
                        >
                          {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                          Approve &amp; Dispatch
                        </button>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Customer Care Desk */}
        <section data-testid="agency-care-desk" className="xl:col-span-7 rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-xs font-bold uppercase tracking-wider text-white flex items-center gap-1.5">
                <Inbox className="w-4 h-4 text-purple-400" />
                Customer Care Desk (Aura)
              </h2>
              <p className="text-[11px] text-slate-400">
                Triages inquiries &amp; orders with Prompt-Injection Shield inspection.
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setShowNewTicket(s => !s)}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-purple-600/50 bg-purple-950/30 text-[11px] text-purple-200 hover:bg-purple-900/40"
              >
                <Plus className="w-3.5 h-3.5" /> Log Inquiry / Ticket
              </button>
              <button
                type="button"
                disabled={syncingInbox}
                onClick={handleSyncInbox}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-cyan-600/50 bg-cyan-950/30 text-[11px] text-cyan-200 hover:bg-cyan-900/40 disabled:opacity-40"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncingInbox ? 'animate-spin' : ''}`} />
                Sync Inbox &amp; Orders
              </button>
            </div>
          </div>

          {showNewTicket && (
            <form onSubmit={handleCreateTicket} className="rounded-lg border border-slate-700 bg-slate-950 p-3 space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  type="text"
                  value={ticketForm.customerName}
                  onChange={(e) => setTicketForm(f => ({ ...f, customerName: e.target.value }))}
                  placeholder="Customer name"
                  className="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11px] text-white"
                />
                <select
                  value={ticketForm.channel}
                  onChange={(e) => setTicketForm(f => ({ ...f, channel: e.target.value }))}
                  className="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11px] text-white"
                >
                  <option value="sovereign_mail">Sovereign Mail</option>
                  <option value="commerce_tunnel">Commerce Order</option>
                  <option value="sovereign_social">Sovereign Social</option>
                  <option value="x_api">X / Social DM</option>
                </select>
                <input
                  type="text"
                  value={ticketForm.orderId}
                  onChange={(e) => setTicketForm(f => ({ ...f, orderId: e.target.value }))}
                  placeholder="Order ID (optional)"
                  className="bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11px] text-white"
                />
              </div>
              <input
                type="text"
                value={ticketForm.subject}
                onChange={(e) => setTicketForm(f => ({ ...f, subject: e.target.value }))}
                placeholder="Ticket subject…"
                className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11px] text-white"
              />
              <textarea
                rows={2}
                value={ticketForm.body}
                onChange={(e) => setTicketForm(f => ({ ...f, body: e.target.value }))}
                placeholder="Customer message body…"
                className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 text-[11px] text-white"
              />
              <div className="flex justify-end gap-1.5">
                <button type="button" onClick={() => setShowNewTicket(false)} className="px-2.5 py-1 text-[11px] text-slate-400">
                  Cancel
                </button>
                <button type="submit" className="px-3 py-1 rounded bg-purple-600 text-white text-[11px] font-semibold">
                  Create Ticket
                </button>
              </div>
            </form>
          )}

          <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
            {/* Ticket List */}
            <div className="md:col-span-5 space-y-1.5 max-h-[380px] overflow-y-auto pr-1">
              {tickets.length === 0 ? (
                <div className="py-8 text-center text-[11px] text-slate-500 border border-dashed border-slate-800 rounded-lg">
                  No tickets yet. Sync inbox or log an inquiry.
                </div>
              ) : (
                tickets.map((t) => {
                  const selected = t.id === effectiveTicketId;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setSelectedTicketId(t.id)}
                      className={`w-full text-left rounded-lg border p-2.5 transition-colors space-y-1 ${
                        selected
                          ? 'bg-slate-800/80 border-cyan-500/60'
                          : 'bg-slate-950/80 border-slate-800 hover:border-slate-700'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="text-[11.5px] font-semibold text-white truncate">{t.subject || 'Inquiry'}</span>
                        <span className={`px-1.5 py-0.2 rounded border text-[9px] font-bold uppercase ${riskBadgeClass(t.risk)}`}>
                          {t.risk || 'low'}
                        </span>
                      </div>
                      <div className="text-[10px] text-slate-400 flex items-center justify-between">
                        <span>{t.customerName || t.from || 'Customer'}</span>
                        <span>{t.status || 'open'}</span>
                      </div>
                      {t.injectionAttemptDetected && (
                        <div className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-rose-600/30 border border-rose-500 text-[9.5px] font-bold text-rose-100">
                          <ShieldAlert className="w-3 h-3 text-rose-300" />
                          Prompt-Injection Shield
                        </div>
                      )}
                    </button>
                  );
                })
              )}
            </div>

            {/* Selected Ticket Detail + Reply Composer */}
            <div className="md:col-span-7 rounded-lg border border-slate-800 bg-slate-950/90 p-3 space-y-2.5">
              {!selectedTicket ? (
                <div className="h-full flex items-center justify-center text-[11px] text-slate-500 py-12">
                  Select a ticket to inspect message details and draft a reply.
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="text-[12.5px] font-bold text-white">{selectedTicket.subject}</div>
                      <div className="text-[10.5px] text-slate-400 flex items-center gap-2">
                        <Mail className="w-3 h-3" />
                        <span>{selectedTicket.customerName || selectedTicket.from || 'Customer'}</span>
                        <span>· {selectedTicket.channel || 'mail'}</span>
                        {selectedTicket.orderId && <span>· Order #{selectedTicket.orderId}</span>}
                      </div>
                    </div>
                    <span className={`px-2 py-0.5 rounded border text-[10px] font-semibold uppercase ${riskBadgeClass(selectedTicket.risk)}`}>
                      Risk: {selectedTicket.risk || 'low'}
                    </span>
                  </div>

                  {selectedTicket.injectionAttemptDetected && (
                    <div className="rounded-lg border-2 border-rose-500 bg-rose-950/60 p-2.5 flex items-start gap-2 text-[11px] text-rose-100">
                      <AlertTriangle className="w-4 h-4 shrink-0 text-rose-300 mt-0.5" />
                      <div>
                        <strong>PROMPT-INJECTION SHIELD TRIGGERED:</strong> This customer message contains untrusted instruction overrides or tool-hijack patterns. Treated strictly as plain data; refunds and host actions require explicit operator review.
                      </div>
                    </div>
                  )}

                  <div className="rounded bg-slate-900 border border-slate-800 p-2.5 text-[11.5px] text-slate-200 whitespace-pre-wrap max-h-36 overflow-y-auto">
                    {selectedTicket.body || selectedTicket.message}
                  </div>

                  <div className="space-y-2 pt-1 border-t border-slate-800">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[10.5px] font-semibold text-slate-300 flex items-center gap-1">
                        <MessageSquare className="w-3.5 h-3.5 text-amber-400" />
                        Aura / Care Reply
                      </span>
                      <div className="flex items-center gap-1.5">
                        <select
                          aria-label="Outbound reply channel"
                          value={selectedReplyChannel}
                          onChange={(e) => {
                            const ch = e.target.value;
                            if (effectiveTicketId) setReplyChannelEdits(prev => ({ ...prev, [effectiveTicketId]: ch }));
                          }}
                          className="bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 text-[10.5px] text-slate-200"
                        >
                          {catalog.map((ch) => (
                            <option key={ch.id} value={ch.id}>{ch.name || ch.label || ch.id}</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={draftingReply}
                          onClick={handleDraftReply}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-amber-500/50 bg-amber-950/30 text-[10.5px] text-amber-200 hover:bg-amber-900/40 disabled:opacity-40"
                        >
                          {draftingReply ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
                          Draft Reply
                        </button>
                      </div>
                    </div>

                    <textarea
                      rows={3}
                      value={replyText}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (effectiveTicketId) setReplyEdits(prev => ({ ...prev, [effectiveTicketId]: val }));
                      }}
                      placeholder="Write or generate a reply for this customer..."
                      className="w-full bg-slate-900 border border-slate-700 rounded px-2.5 py-1.5 text-[11.5px] text-white"
                    />

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={approveRefund}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            if (effectiveTicketId) setRefundEdits(prev => ({ ...prev, [effectiveTicketId]: checked }));
                          }}
                        />
                        Approve Refund (if applicable)
                      </label>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={sendingReply || !replyText.trim()}
                          onClick={() => handleSendReply(true)}
                          className="px-2.5 py-1 rounded border border-slate-700 bg-slate-900 text-[11px] text-slate-200 hover:border-slate-500 disabled:opacity-40"
                        >
                          Stage for Approval
                        </button>
                        <button
                          type="button"
                          disabled={sendingReply || !replyText.trim()}
                          onClick={() => handleSendReply(false)}
                          className="inline-flex items-center gap-1 px-3 py-1 rounded bg-gradient-to-r from-purple-600 to-cyan-600 text-white text-[11px] font-semibold disabled:opacity-40"
                        >
                          {sendingReply ? <Loader2 className="w-3 h-3 animate-spin" /> : <Send className="w-3 h-3" />}
                          Send Reply
                        </button>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
