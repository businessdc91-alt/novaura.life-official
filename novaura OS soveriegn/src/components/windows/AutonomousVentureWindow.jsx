import React, { useEffect, useRef, useState } from 'react';
import {
  Rocket, Sparkles, Layers, Music, ShoppingBag, Film, Package,
  CheckCircle2, Loader2, AlertTriangle, RefreshCw, Download,
  ExternalLink, Copy, Check, Eye, ShieldCheck, Wand2, Play, Trash2, GitBranch,
} from 'lucide-react';
import {
  VENTURE_ARCHETYPES,
  VENTURE_STAGES,
  runAutonomousVenturePipeline,
  cascadeVentureBlueprintEdit,
  regenerateSingleVentureItemArt,
  buildMasterLaunchKitZip,
  listSavedVentures,
  deleteSavedVenture,
} from '../../services/venture/ventureOrchestrator.js';
import { TCG_BORDERS } from '../../services/print/printEngine.js';
import { sendImageToCreativeStudio, sendImageToCardForge, sendImageTo3DMockup } from '../../services/media/creativeBridge.js';
import { exportDeployableServerZip, publishStoreToNovaMesh } from '../../services/commerce/commerceStoreService.js';

function formatMoney(cents) {
  return `$${((Number(cents) || 0) / 100).toFixed(2)}`;
}

function triggerDownload(urlOrBlob, filename) {
  let url = urlOrBlob;
  let shouldRevoke = false;
  if (urlOrBlob instanceof Blob) {
    url = URL.createObjectURL(urlOrBlob);
    shouldRevoke = true;
  }
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  if (shouldRevoke) setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openSovereignApp(appId, props = {}) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('novaura-open-window', { detail: { appId, props, toggle: false } }));
}

export default function AutonomousVentureWindow({ kernel = null, initialPrompt = '' }) {
  const [archetypeId, setArchetypeId] = useState('tcg_franchise');
  const [prompt, setPrompt] = useState(
    initialPrompt || VENTURE_ARCHETYPES[0].defaultPrompt
  );
  const [imageProvider, setImageProvider] = useState('procedural');
  const [imageApiKey, setImageApiKey] = useState('');
  const [audioEngine, setAudioEngine] = useState('dsp_synth');
  const [videoProvider, setVideoProvider] = useState('canvas_motion');
  const [primaryRail, setPrimaryRail] = useState('square');
  const [itemCount, setItemCount] = useState(4);
  const [targetMarginPct, setTargetMarginPct] = useState(52);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [venture, setVenture] = useState(null);
  const [running, setRunning] = useState(false);
  const [cascading, setCascading] = useState(false);
  const [regeneratingId, setRegeneratingId] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [statusToast, setStatusToast] = useState('');
  const [activeTab, setActiveTab] = useState('blueprint');

  // Print tab view state
  const [showFoilMask, setShowFoilMask] = useState(false);
  const [sheetView, setSheetView] = useState('color'); // 'color' | 'foil'

  // Live Blueprint Editor (for Cascade Update Downstream)
  const [editBrandName, setEditBrandName] = useState('');
  const [editTagline, setEditTagline] = useState('');
  const [editAccent, setEditAccent] = useState('#06b6d4');
  const [editBorder, setEditBorder] = useState('quantum_cyber');
  const [editRail, setEditRail] = useState('square');
  const [editMargin, setEditMargin] = useState(52);

  // Saved Ventures + Export Status
  const [savedVentures, setSavedVentures] = useState([]);
  const [lastZipMeta, setLastZipMeta] = useState(null);
  const [copiedId, setCopiedId] = useState('');
  const [publishingMesh, setPublishingMesh] = useState(false);
  const [meshStatus, setMeshStatus] = useState('');

  const abortRef = useRef(null);

  const refreshSaved = async () => {
    try {
      const rows = await listSavedVentures();
      setSavedVentures(rows);
    } catch {}
  };

  const syncEditFieldsFromBlueprint = (bp) => {
    if (!bp) return;
    setEditBrandName(bp.brandName || '');
    setEditTagline(bp.tagline || '');
    setEditAccent(bp.accentColor || '#06b6d4');
    setEditBorder(bp.borderStyle || 'quantum_cyber');
    setEditRail(bp.primaryRail || 'square');
    setEditMargin(bp.targetMarginPct || 52);
  };

  useEffect(() => {
    listSavedVentures().then(setSavedVentures).catch(() => {});
  }, []);

  const showToast = (msg) => {
    setStatusToast(msg);
    setTimeout(() => setStatusToast(prev => (prev === msg ? '' : prev)), 4000);
  };

  const handleSelectArchetype = (arch) => {
    setArchetypeId(arch.id);
    if (arch.defaultPrompt) {
      setPrompt(arch.defaultPrompt);
    }
    setItemCount(arch.defaultCount || 4);
  };

  const handleLaunch = async () => {
    if (running) {
      abortRef.current?.abort();
      return;
    }
    setErrorMsg('');
    setMeshStatus('');
    setRunning(true);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const result = await runAutonomousVenturePipeline({
        prompt: prompt.trim() || VENTURE_ARCHETYPES[0].defaultPrompt,
        archetypeId,
        ai: kernel?.ai || null,
        imageProvider,
        imageApiKey: imageApiKey.trim() || undefined,
        audioEngine,
        videoProvider,
        primaryRail,
        targetMarginPct,
        itemCount,
        publishToMesh: false,
        recordWebm: true,
        signal: controller.signal,
        onUpdate: (snap) => setVenture(snap),
      });
      setVenture(result);
      syncEditFieldsFromBlueprint(result.blueprint);
      await refreshSaved();
      showToast(`Launched "${result.blueprint.brandName}" across all 6 Sovereign subsystems!`);
    } catch (err) {
      if (err?.name !== 'AbortError') {
        setErrorMsg(err?.message || String(err));
      } else {
        showToast('Venture pipeline aborted cleanly.');
      }
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  };

  const handleCascadeUpdate = async () => {
    if (!venture || cascading || running) return;
    setCascading(true);
    setErrorMsg('');
    try {
      const updated = await cascadeVentureBlueprintEdit(
        venture,
        {
          brandName: editBrandName,
          tagline: editTagline,
          accentColor: editAccent,
          borderStyle: editBorder,
          primaryRail: editRail,
          targetMarginPct: editMargin,
        },
        { onUpdate: (snap) => setVenture(snap) }
      );
      setVenture(updated);
      syncEditFieldsFromBlueprint(updated.blueprint);
      await refreshSaved();
      showToast(`Cascaded "${updated.blueprint.brandName}" to Print House, Storefront & Ads!`);
    } catch (err) {
      setErrorMsg(err?.message || String(err));
    } finally {
      setCascading(false);
    }
  };

  const handleRegenerateItemArt = async (itemId) => {
    if (!venture || regeneratingId || running) return;
    setRegeneratingId(itemId);
    try {
      const updated = await regenerateSingleVentureItemArt(venture, itemId, {
        imageProvider,
        apiKey: imageApiKey.trim() || undefined,
        onUpdate: (snap) => setVenture(snap),
      });
      setVenture(updated);
      showToast('Regenerated artwork & cascaded 300 DPI card + Storefront!');
    } catch (err) {
      setErrorMsg(err?.message || String(err));
    } finally {
      setRegeneratingId('');
    }
  };

  const handleExportMasterKit = async () => {
    if (!venture?.blueprint) return;
    try {
      const kit = await buildMasterLaunchKitZip(venture);
      const blob = new Blob([kit.bytes], { type: 'application/zip' });
      triggerDownload(blob, kit.filename);
      setLastZipMeta({
        filename: kit.filename,
        sizeBytes: kit.bytes.length,
        fileCount: kit.fileNames.length,
        fileNames: kit.fileNames,
        exportedAt: new Date().toISOString(),
      });
      showToast(`Exported ${kit.filename} (${(kit.bytes.length / 1024).toFixed(1)} KB, ${kit.fileNames.length} files)!`);
    } catch (err) {
      setErrorMsg(err?.message || String(err));
    }
  };

  const handleExportServerZip = async () => {
    try {
      const { bytes, files } = await exportDeployableServerZip();
      const slug = venture?.blueprint?.slug || 'sovereign';
      triggerDownload(new Blob([bytes], { type: 'application/zip' }), `${slug}_commerce_server_24x7.zip`);
      showToast(`Exported 24/7 Multi-Tenant Node Server ZIP (${files.length} files)!`);
    } catch (err) {
      setErrorMsg(err?.message || String(err));
    }
  };

  const handlePublishMesh = async () => {
    if (!venture?.commerceAssets?.storeId || publishingMesh) return;
    setPublishingMesh(true);
    setMeshStatus('');
    try {
      const res = await publishStoreToNovaMesh(venture.commerceAssets.storeId);
      setMeshStatus(`Published signed .nova site: nova://${res.siteRecord.domain} (CID ${String(res.siteRecord.cid || '').slice(0, 14)}...)`);
      showToast(`Published nova://${res.siteRecord.domain} to Sovereign Mesh!`);
    } catch (err) {
      setMeshStatus(`Mesh publish note: ${err?.message || err}`);
    } finally {
      setPublishingMesh(false);
    }
  };

  const handleCopy = (id, text) => {
    navigator.clipboard?.writeText(String(text || '')).catch(() => {});
    setCopiedId(id);
    setTimeout(() => setCopiedId(''), 1500);
  };

  const stages = venture?.stages || VENTURE_STAGES.map(s => ({ ...s, status: 'pending', detail: 'Ready' }));
  const completedCount = stages.filter(s => s.status === 'done').length;
  const bp = venture?.blueprint || null;

  return (
    <div
      data-venture-studio="true"
      className="h-full w-full flex flex-col bg-slate-950 text-slate-100 select-none overflow-hidden font-sans"
    >
      {/* Top Mission Control Header */}
      <header className="shrink-0 px-4 py-3 border-b border-slate-800/90 bg-gradient-to-r from-slate-950 via-slate-900 to-slate-950 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-cyan-500/25 to-fuchsia-500/25 border border-cyan-500/40 flex items-center justify-center shrink-0">
            <Rocket className="w-5 h-5 text-cyan-300" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-bold tracking-tight text-white truncate">
                Autonomous Venture Studio
              </h1>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                ZERO-TO-ONE MEGA-CHAIN
              </span>
              {venture && (
                <span
                  data-testid="venture-status-badge"
                  className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${
                    venture.status === 'completed'
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                      : venture.status === 'running'
                        ? 'bg-amber-500/15 text-amber-300 border-amber-500/30 animate-pulse'
                        : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                  }`}
                >
                  {venture.status.toUpperCase()} ({completedCount}/6)
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-400 truncate">
              Single natural-language intent → Lore Bible → PixAI Art → 300 DPI Cards &amp; Spot-UV Foil → Mastered Soundtrack → Live Storefront → Promo Video &amp; Ads
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {bp && (
            <button
              type="button"
              data-testid="header-export-kit-btn"
              onClick={handleExportMasterKit}
              className="px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 text-xs font-semibold flex items-center gap-1.5 transition"
            >
              <Package className="w-3.5 h-3.5" />
              Export Launch Kit (.zip)
            </button>
          )}
          <button
            type="button"
            onClick={() => openSovereignApp('chain_weaver')}
            className="px-2.5 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700/80 border border-slate-700 text-slate-200 text-xs flex items-center gap-1.5 transition"
          >
            <GitBranch className="w-3.5 h-3.5 text-purple-300" />
            Chain Weaver
          </button>
        </div>
      </header>

      {/* Live Toast / Error Strip */}
      {(statusToast || errorMsg) && (
        <div
          className={`shrink-0 px-4 py-1.5 text-xs flex items-center justify-between border-b ${
            errorMsg
              ? 'bg-rose-950/70 border-rose-800 text-rose-200'
              : 'bg-emerald-950/60 border-emerald-800/80 text-emerald-200'
          }`}
        >
          <span className="truncate">{errorMsg || statusToast}</span>
          <button
            type="button"
            onClick={() => { setErrorMsg(''); setStatusToast(''); }}
            className="text-[11px] opacity-75 hover:opacity-100 ml-3"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Two-Column Studio */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* LEFT COLUMN: Launchpad & Live 6-Stage DAG Monitor */}
        <aside className="w-[360px] shrink-0 border-r border-slate-800/90 bg-slate-900/40 flex flex-col overflow-y-auto p-3.5 gap-3.5">
          {/* Archetype Picker */}
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2">
              1. Venture Archetype
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {VENTURE_ARCHETYPES.map((arch) => (
                <button
                  key={arch.id}
                  type="button"
                  data-testid={`archetype-${arch.id}`}
                  onClick={() => handleSelectArchetype(arch)}
                  disabled={running}
                  className={`text-left p-2 rounded-lg border transition ${
                    archetypeId === arch.id
                      ? 'bg-cyan-500/15 border-cyan-400/60 text-white'
                      : 'bg-slate-900/80 border-slate-800 text-slate-300 hover:border-slate-700'
                  }`}
                >
                  <div className="text-xs font-semibold flex items-center gap-1.5 truncate">
                    <span>{arch.icon}</span>
                    <span className="truncate">{arch.label}</span>
                  </div>
                  <div className="text-[10px] text-slate-400 truncate mt-0.5">{arch.badge}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Intent Composer */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                2. Natural-Language Brand Intent
              </span>
              <span className="text-[10px] font-mono text-cyan-400">AI-First DAG</span>
            </div>
            <textarea
              data-testid="venture-prompt-input"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={4}
              placeholder='Describe your dream brand, cards/products, music vibe, and payment rail (e.g. "Launch a cyber-anime TCG brand called Neon Genesis Aether with 4 mythic cards...")'
              className="w-full rounded-xl bg-slate-950 border border-slate-700/80 focus:border-cyan-400 focus:outline-none p-2.5 text-xs text-slate-100 leading-relaxed resize-none select-text"
            />
          </div>

          {/* Core Controls: Payment Rail, Count, Margin + Advanced Inference Toggle */}
          <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-2.5 space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[10px] text-slate-400 uppercase font-semibold">Checkout Rail</span>
                <select
                  data-testid="venture-rail-select"
                  value={primaryRail}
                  onChange={(e) => setPrimaryRail(e.target.value)}
                  className="mt-1 w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100"
                >
                  <option value="square">Square + Cash App Pay</option>
                  <option value="stripe">Stripe + Apple Pay</option>
                  <option value="paypal">PayPal + Venmo</option>
                </select>
              </label>
              <label className="block">
                <span className="text-[10px] text-slate-400 uppercase font-semibold">Launch Units</span>
                <select
                  data-testid="venture-count-select"
                  value={itemCount}
                  onChange={(e) => setItemCount(Number(e.target.value))}
                  className="mt-1 w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100"
                >
                  {[2, 3, 4, 5, 6].map(n => (
                    <option key={n} value={n}>{n} Cards / SKUs</option>
                  ))}
                </select>
              </label>
            </div>

            <div>
              <div className="flex justify-between text-[10px] text-slate-400">
                <span>Target Gross Margin (5% Net-Profit Platform Split)</span>
                <span className="font-mono text-cyan-300 font-bold">{targetMarginPct}%</span>
              </div>
              <input
                type="range"
                min={35}
                max={75}
                value={targetMarginPct}
                onChange={(e) => setTargetMarginPct(Number(e.target.value))}
                className="w-full accent-cyan-400 mt-1"
              />
            </div>

            <button
              type="button"
              onClick={() => setShowAdvanced(v => !v)}
              className="text-[11px] text-cyan-300 hover:text-cyan-200 flex items-center gap-1"
            >
              <Wand2 className="w-3 h-3" />
              {showAdvanced ? 'Hide Inference Engines (Local / BYOK)' : 'Configure Local / Cloud AI Engines'}
            </button>

            {showAdvanced && (
              <div className="pt-2 border-t border-slate-800 space-y-2">
                <label className="block">
                  <span className="text-[10px] text-slate-400 uppercase">Artwork Engine</span>
                  <select
                    value={imageProvider}
                    onChange={(e) => setImageProvider(e.target.value)}
                    className="mt-1 w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs"
                  >
                    <option value="procedural">Procedural Emblem Engine (Instant Offline)</option>
                    <option value="comfy">Local ComfyUI GPU (Offline)</option>
                    <option value="gemini">Google Gemini / Imagen (BYOK)</option>
                    <option value="vertex">Google Vertex AI (BYOK)</option>
                    <option value="openai">OpenAI gpt-image-1 (BYOK)</option>
                  </select>
                </label>
                {imageProvider !== 'procedural' && imageProvider !== 'comfy' && (
                  <input
                    type="password"
                    value={imageApiKey}
                    onChange={(e) => setImageApiKey(e.target.value)}
                    placeholder="Optional BYOK Key (auto-reads Sovereign Vault if blank)"
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs select-text"
                  />
                )}
                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="text-[10px] text-slate-400 uppercase">Soundtrack</span>
                    <select
                      value={audioEngine}
                      onChange={(e) => setAudioEngine(e.target.value)}
                      className="mt-1 w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs"
                    >
                      <option value="dsp_synth">Mastered DSP (Instant)</option>
                      <option value="auto">Auto (ACE-Step → DSP)</option>
                      <option value="ace_step">Local ACE-Step 1.5</option>
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[10px] text-slate-400 uppercase">Promo Video</span>
                    <select
                      value={videoProvider}
                      onChange={(e) => setVideoProvider(e.target.value)}
                      className="mt-1 w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-xs"
                    >
                      <option value="canvas_motion">Kinetic WebM (Instant)</option>
                      <option value="comfy_wan">ComfyUI Wan 2.1 I2V</option>
                      <option value="gemini_veo">Gemini Veo I2V</option>
                    </select>
                  </label>
                </div>
              </div>
            )}
          </div>

          {/* Primary Launch / Abort Button */}
          <button
            type="button"
            data-testid="venture-launch-btn"
            onClick={handleLaunch}
            className={`w-full py-2.5 px-4 rounded-xl font-bold text-xs tracking-wide flex items-center justify-center gap-2 transition shadow-lg ${
              running
                ? 'bg-rose-600 hover:bg-rose-500 text-white'
                : 'bg-gradient-to-r from-cyan-500 via-sky-500 to-fuchsia-500 hover:brightness-110 text-slate-950'
            }`}
          >
            {running ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                ABORT AUTONOMOUS PIPELINE
              </>
            ) : (
              <>
                <Rocket className="w-4 h-4" />
                LAUNCH AUTONOMOUS VENTURE
              </>
            )}
          </button>

          {/* Live 6-Stage Execution DAG Monitor */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              <span>Live 6-Stage Execution DAG</span>
              <span className="font-mono text-cyan-300">{completedCount}/6</span>
            </div>
            <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-cyan-400 to-emerald-400 transition-all duration-300"
                style={{ width: `${(completedCount / 6) * 100}%` }}
              />
            </div>

            <div className="space-y-1.5 pt-1">
              {stages.map((st) => (
                <div
                  key={st.id}
                  data-stage-id={st.id}
                  data-stage-status={st.status}
                  className={`p-2 rounded-lg border text-xs transition ${
                    st.status === 'done'
                      ? 'bg-emerald-950/30 border-emerald-800/60'
                      : st.status === 'running'
                        ? 'bg-cyan-950/40 border-cyan-500/60'
                        : st.status === 'error'
                          ? 'bg-rose-950/40 border-rose-700/70'
                          : 'bg-slate-950/60 border-slate-800/80 opacity-80'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-slate-100 truncate">
                      {st.status === 'done' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
                      {st.status === 'running' && <Loader2 className="w-3.5 h-3.5 text-cyan-400 animate-spin shrink-0" />}
                      {st.status === 'error' && <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />}
                      {(st.status === 'pending' || st.status === 'aborted') && (
                        <span className="w-3.5 h-3.5 rounded-full border border-slate-600 text-[9px] flex items-center justify-center text-slate-400 shrink-0">
                          {st.index}
                        </span>
                      )}
                      <span className="truncate">{st.label}</span>
                    </div>
                    {st.durationMs > 0 && (
                      <span className="text-[10px] font-mono text-slate-400 shrink-0">
                        {st.durationMs}ms
                      </span>
                    )}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5 truncate">{st.detail}</div>
                  {st.provenance && (
                    <div className="mt-1 inline-block text-[9px] font-mono px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700/80 text-cyan-300">
                      {st.provenance}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </aside>

        {/* RIGHT COLUMN: 6-Tab Commercial Deliverables Deck */}
        <main className="flex-1 min-w-0 flex flex-col overflow-hidden">
          {/* Deliverable Tab Strip */}
          <nav className="shrink-0 flex items-center gap-1 px-4 pt-2.5 pb-2 border-b border-slate-800/90 bg-slate-900/30 overflow-x-auto">
            {[
              { id: 'blueprint', label: 'Overview & Blueprint', icon: Sparkles },
              { id: 'print', label: '300 DPI Print & Spot-UV', icon: Layers },
              { id: 'audio', label: 'Soundtrack & DSP', icon: Music },
              { id: 'storefront', label: 'Live Storefront', icon: ShoppingBag },
              { id: 'video', label: 'Promo Video & Ads', icon: Film },
              { id: 'kit', label: 'Launch Kit & History', icon: Package },
            ].map((t) => {
              const Icon = t.icon;
              const active = activeTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  data-testid={`tab-${t.id}`}
                  onClick={() => setActiveTab(t.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 shrink-0 transition ${
                    active
                      ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/50'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {t.label}
                </button>
              );
            })}
          </nav>

          {/* Deliverable Content Surface */}
          <div className="flex-1 min-h-0 overflow-y-auto p-4">
            {!bp && activeTab !== 'kit' ? (
              <div className="h-full flex flex-col items-center justify-center text-center max-w-xl mx-auto py-12">
                <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-cyan-500/20 to-fuchsia-500/20 border border-cyan-500/30 flex items-center justify-center mb-4">
                  <Rocket className="w-8 h-8 text-cyan-300" />
                </div>
                <h2 className="text-lg font-bold text-white mb-2">
                  Turn One Sentence Into a Complete Commercial Brand
                </h2>
                <p className="text-xs text-slate-400 leading-relaxed mb-5">
                  Describe your vision on the left and click <strong className="text-cyan-300">LAUNCH AUTONOMOUS VENTURE</strong>.
                  Sovereign will orchestrate Literature Forge, PixAI, 300 DPI Print House (with 3mm-bleed 1-bit Spot-UV foil masks &amp; 9-Up US Letter sheets), Music Studio Pro, Commerce Studio (5% net-profit split + Cash App/Card/Venmo), and Kinetic Promo Video — all persisted cleanly inside your local Sovereign OS vault.
                </p>
                <div className="grid grid-cols-3 gap-2.5 w-full text-left">
                  {[
                    ['300 DPI + Spot-UV', 'Color art + aligned pure B&W metallic foil masks + 9-Up US Letter sheets'],
                    ['Mastered Audio', 'Polyphonic stereo theme or ACE-Step 1.5 analyzed via Radix-2 FFT & BPM'],
                    ['Live Storefront', 'XSS-escaped storefront, 5% net split economics, .nova mesh & Server ZIP'],
                  ].map(([title, desc]) => (
                    <div key={title} className="p-3 rounded-xl bg-slate-900/70 border border-slate-800">
                      <div className="text-xs font-bold text-cyan-300 mb-1">{title}</div>
                      <div className="text-[11px] text-slate-400 leading-snug">{desc}</div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <>
                {/* ── TAB 1: OVERVIEW, CASCADE EDITOR, ECONOMICS & LORE BIBLE ── */}
                {activeTab === 'blueprint' && bp && (
                  <div className="space-y-4">
                    {/* Live Edit & Cascade Panel */}
                    <section className="rounded-2xl bg-slate-900/70 border border-slate-800 p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h2 data-testid="blueprint-brand-heading" className="text-base font-bold text-white">
                            {bp.brandName}
                          </h2>
                          <p className="text-xs text-slate-400">{bp.tagline}</p>
                        </div>
                        <button
                          type="button"
                          data-testid="cascade-update-btn"
                          onClick={handleCascadeUpdate}
                          disabled={cascading || running}
                          className="px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 transition disabled:opacity-50"
                        >
                          {cascading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                          Cascade Update Downstream
                        </button>
                      </div>

                      <div className="grid grid-cols-2 md:grid-cols-3 gap-2.5">
                        <label className="block">
                          <span className="text-[10px] text-slate-400 uppercase font-semibold">Brand Name</span>
                          <input
                            data-testid="edit-brand-name"
                            value={editBrandName}
                            onChange={(e) => setEditBrandName(e.target.value)}
                            className="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white select-text"
                          />
                        </label>
                        <label className="block">
                          <span className="text-[10px] text-slate-400 uppercase font-semibold">Tagline</span>
                          <input
                            value={editTagline}
                            onChange={(e) => setEditTagline(e.target.value)}
                            className="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white select-text"
                          />
                        </label>
                        <label className="block">
                          <span className="text-[10px] text-slate-400 uppercase font-semibold">Card Border Motif</span>
                          <select
                            value={editBorder}
                            onChange={(e) => setEditBorder(e.target.value)}
                            className="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                          >
                            {TCG_BORDERS.map(b => (
                              <option key={b.id} value={b.id}>{b.name}</option>
                            ))}
                          </select>
                        </label>
                        <label className="block">
                          <span className="text-[10px] text-slate-400 uppercase font-semibold">Checkout Rail</span>
                          <select
                            value={editRail}
                            onChange={(e) => setEditRail(e.target.value)}
                            className="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                          >
                            <option value="square">Square + Cash App Pay</option>
                            <option value="stripe">Stripe + Apple Pay</option>
                            <option value="paypal">PayPal + Venmo</option>
                          </select>
                        </label>
                        <label className="block">
                          <span className="text-[10px] text-slate-400 uppercase font-semibold">Target Margin (%)</span>
                          <input
                            type="number"
                            min={30}
                            max={80}
                            value={editMargin}
                            onChange={(e) => setEditMargin(Number(e.target.value))}
                            className="mt-1 w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                          />
                        </label>
                        <label className="block">
                          <span className="text-[10px] text-slate-400 uppercase font-semibold">Brand Accent</span>
                          <div className="mt-1 flex items-center gap-2">
                            <input
                              type="color"
                              value={editAccent}
                              onChange={(e) => setEditAccent(e.target.value)}
                              className="h-7 w-10 rounded bg-slate-950 border border-slate-700 cursor-pointer"
                            />
                            <span className="text-xs font-mono text-slate-300">{editAccent}</span>
                          </div>
                        </label>
                      </div>
                    </section>

                    {/* Unit Economics Table (Exact Integer-Cent 5% Net Split) */}
                    <section className="rounded-2xl bg-slate-900/70 border border-slate-800 p-4">
                      <div className="flex items-center justify-between mb-3">
                        <h3 className="text-xs font-bold uppercase tracking-wider text-cyan-300">
                          Verified Unit Economics (5% Net-Profit Split — Tax Excluded)
                        </h3>
                        <span className="text-[10px] font-mono text-slate-400">
                          Rail: {bp.primaryRail.toUpperCase()}
                        </span>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs text-left">
                          <thead className="text-[10px] uppercase text-slate-400 border-b border-slate-800">
                            <tr>
                              <th className="py-1.5 pr-3">Item / SKU</th>
                              <th className="py-1.5 px-2">Rarity</th>
                              <th className="py-1.5 px-2">Wholesale+Ship</th>
                              <th className="py-1.5 px-2">Retail</th>
                              <th className="py-1.5 px-2">Merchant Net</th>
                              <th className="py-1.5 px-2">5% Split</th>
                              <th className="py-1.5 pl-2">Margin</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/70">
                            {bp.items.map((it) => (
                              <tr key={it.id} className="hover:bg-slate-800/30">
                                <td className="py-2 pr-3">
                                  <div className="font-semibold text-slate-100">{it.name}</div>
                                  <div className="text-[10px] font-mono text-slate-500">{it.sku} · {it.setCode}</div>
                                </td>
                                <td className="py-2 px-2 uppercase text-[10px] font-mono text-amber-300">{it.rarity}</td>
                                <td className="py-2 px-2 font-mono text-slate-300">
                                  {formatMoney((it.pricing?.wholesaleCents || 0) + (it.pricing?.shippingCents || 0))}
                                </td>
                                <td className="py-2 px-2 font-mono font-bold text-white">
                                  {formatMoney(it.pricing?.retailCents)}
                                </td>
                                <td className="py-2 px-2 font-mono font-bold text-emerald-300">
                                  {formatMoney(it.pricing?.merchantNetProfitCents)}
                                </td>
                                <td className="py-2 px-2 font-mono text-cyan-300">
                                  {formatMoney(it.pricing?.platformProfitFeeCents)}
                                </td>
                                <td className="py-2 pl-2 font-mono text-slate-200">
                                  {Number(it.pricing?.effectiveMarginPct || 0).toFixed(1)}%
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>

                    {/* Brand & World Lore Bible */}
                    <section className="rounded-2xl bg-slate-900/70 border border-slate-800 p-4">
                      <div className="flex items-center justify-between mb-2">
                        <h3 className="text-xs font-bold uppercase tracking-wider text-purple-300">
                          World &amp; Brand Lore Bible (Saved to Literature Forge &amp; RAG)
                        </h3>
                        <button
                          type="button"
                          onClick={() => openSovereignApp('literature')}
                          className="text-[11px] text-cyan-300 hover:text-cyan-200 flex items-center gap-1"
                        >
                          <ExternalLink className="w-3 h-3" />
                          Open Literature Forge
                        </button>
                      </div>
                      <pre className="whitespace-pre-wrap text-xs text-slate-300 bg-slate-950/80 border border-slate-800 rounded-xl p-3 font-sans leading-relaxed max-h-64 overflow-y-auto select-text">
                        {bp.loreMarkdown}
                      </pre>
                    </section>
                  </div>
                )}

                {/* ── TAB 2: 300 DPI PRINT HOUSE & COMMERCIAL SPOT-UV FOIL MASKS ── */}
                {activeTab === 'print' && bp && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-900/70 border border-slate-800 rounded-xl p-3">
                      <div>
                        <div className="text-xs font-bold text-white">
                          Commercial 300 DPI Print Suite + Spot-UV Metallic Foil Registration
                        </div>
                        <div className="text-[11px] text-slate-400">
                          Toggle between full-color 750×1050 print plates and pure 1-bit #000000/#FFFFFF 300 DPI Spot-UV foil masks.
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          data-testid="toggle-foil-mask"
                          onClick={() => setShowFoilMask(v => !v)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-bold border flex items-center gap-1.5 transition ${
                            showFoilMask
                              ? 'bg-white text-slate-950 border-white'
                              : 'bg-slate-800 text-cyan-200 border-cyan-500/40 hover:bg-slate-700'
                          }`}
                        >
                          <Eye className="w-3.5 h-3.5" />
                          {showFoilMask ? 'Showing Spot-UV Foil Masks' : 'Inspect Spot-UV Foil Masks'}
                        </button>
                        <button
                          type="button"
                          onClick={() => sendImageTo3DMockup({
                            imageUrl: venture?.printAssets?.renderedCards?.[0]?.colorDataUrl || '',
                            productId: 'tcg_slab',
                            title: bp.brandName,
                          })}
                          className="px-2.5 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-xs text-cyan-200 font-semibold flex items-center gap-1"
                        >
                          <Sparkles className="w-3.5 h-3.5" />
                          3D Slab Mockup
                        </button>
                        <button
                          type="button"
                          onClick={() => openSovereignApp('card_forge')}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 flex items-center gap-1"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          Card Forge
                        </button>
                      </div>
                    </div>

                    {/* Individual 300 DPI Card Grid */}
                    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                      {(venture?.printAssets?.renderedCards || []).map((card) => (
                        <div
                          key={card.itemId}
                          data-testid={`rendered-card-${card.itemId}`}
                          className="rounded-xl bg-slate-900/80 border border-slate-800 p-2.5 flex flex-col gap-2"
                        >
                          <div className="relative aspect-[5/7] rounded-lg overflow-hidden bg-black border border-slate-700/80">
                            <img
                              src={showFoilMask ? card.foilMaskDataUrl : card.colorDataUrl}
                              alt={`${card.name} ${showFoilMask ? 'Spot-UV Foil Mask' : '300 DPI Color'}`}
                              data-card-view={showFoilMask ? 'foil' : 'color'}
                              className="w-full h-full object-contain"
                            />
                          </div>
                          <div>
                            <div className="flex items-center justify-between gap-1.5">
                              <div className="text-xs font-bold text-white truncate">{card.name}</div>
                              <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-slate-950 text-cyan-300 border border-cyan-500/30 shrink-0">
                                {showFoilMask ? 'SPOT-UV' : `${card.width}×${card.height}`}
                              </span>
                            </div>
                            <div className="text-[10px] font-mono text-slate-400">{card.setCode} · {card.rarity.toUpperCase()}</div>
                          </div>
                          <div className="grid grid-cols-2 gap-1">
                            <button
                              type="button"
                              onClick={() => triggerDownload(card.colorDataUrl, `${card.setCode}_300dpi_color.png`)}
                              className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[10px] text-slate-200 flex items-center justify-center gap-1"
                            >
                              <Download className="w-3 h-3" /> Color
                            </button>
                            <button
                              type="button"
                              onClick={() => triggerDownload(card.foilMaskDataUrl, `${card.setCode}_spot_uv_foil.png`)}
                              className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[10px] text-amber-200 flex items-center justify-center gap-1"
                            >
                              <Download className="w-3 h-3" /> Foil Mask
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRegenerateItemArt(card.itemId)}
                              disabled={regeneratingId === card.itemId}
                              className="px-2 py-1 rounded bg-cyan-950/60 hover:bg-cyan-900/60 border border-cyan-800/60 text-[10px] text-cyan-200 flex items-center justify-center gap-1"
                            >
                              <RefreshCw className={`w-3 h-3 ${regeneratingId === card.itemId ? 'animate-spin' : ''}`} /> Regen Art
                            </button>
                            <button
                              type="button"
                              onClick={() => sendImageToCreativeStudio({ imageUrl: card.colorDataUrl, title: card.name })}
                              className="px-2 py-1 rounded bg-purple-950/60 hover:bg-purple-900/60 border border-purple-800/60 text-[10px] text-purple-200 flex items-center justify-center gap-1"
                            >
                              <ExternalLink className="w-3 h-3" /> Studio
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>

                    {/* Booster Pack Showcase + 9-Up US Letter Sheet + Business Card QR */}
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                      {venture?.printAssets?.packagingShowcaseUrl && (
                        <div className="rounded-xl bg-slate-900/80 border border-slate-800 p-3 space-y-2">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-bold text-white">2.5D Booster Pack &amp; Fanned Card Showcase</span>
                            <button
                              type="button"
                              onClick={() => triggerDownload(venture.printAssets.packagingShowcaseUrl, `${bp.slug}_booster_showcase.png`)}
                              className="text-[11px] text-cyan-300 hover:text-cyan-200 flex items-center gap-1"
                            >
                              <Download className="w-3 h-3" /> PNG
                            </button>
                          </div>
                          <img
                            data-testid="booster-showcase-img"
                            src={venture.printAssets.packagingShowcaseUrl}
                            alt="Booster pack showcase"
                            className="w-full rounded-lg border border-slate-800"
                          />
                        </div>
                      )}

                      {venture?.printAssets?.nineUpColorUrl && (
                        <div className="rounded-xl bg-slate-900/80 border border-slate-800 p-3 space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-bold text-white">2550×3300 US Letter 9-Up Sheet</span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setSheetView(v => (v === 'color' ? 'foil' : 'color'))}
                                className="px-2 py-0.5 rounded bg-slate-800 text-[10px] text-cyan-300 border border-slate-700"
                              >
                                {sheetView === 'color' ? 'View Foil Sheet' : 'View Color Sheet'}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  triggerDownload(
                                    sheetView === 'color' ? venture.printAssets.nineUpColorUrl : venture.printAssets.nineUpFoilUrl,
                                    `${bp.slug}_9up_${sheetView}_300dpi.png`
                                  )
                                }
                                className="text-[11px] text-cyan-300 hover:text-cyan-200 flex items-center gap-1"
                              >
                                <Download className="w-3 h-3" /> 300 DPI
                              </button>
                            </div>
                          </div>
                          <img
                            data-testid="nine-up-sheet-img"
                            src={sheetView === 'color' ? venture.printAssets.nineUpColorUrl : venture.printAssets.nineUpFoilUrl}
                            alt="9-Up US Letter Print Sheet"
                            className="w-full max-h-64 object-contain rounded-lg border border-slate-800 bg-black"
                          />
                        </div>
                      )}
                    </div>

                    {/* Brand Business Cards (Front + Scannable Storefront QR Back) */}
                    {(venture?.printAssets?.businessFrontUrl || venture?.printAssets?.businessBackUrl) && (
                      <div className="rounded-xl bg-slate-900/80 border border-slate-800 p-3 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-white">
                            300 DPI Brand Business Card (Front &amp; Scannable Storefront QR Back)
                          </span>
                          <button
                            type="button"
                            onClick={() => sendImageToCardForge({ imageUrl: venture.printAssets.renderedCards?.[0]?.colorDataUrl || '', title: bp.brandName })}
                            className="text-[11px] text-cyan-300 hover:text-cyan-200"
                          >
                            Edit Lead Card in Card Forge
                          </button>
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                          <img src={venture.printAssets.businessFrontUrl} alt="Business card front" className="w-full rounded-lg border border-slate-800" />
                          <img src={venture.printAssets.businessBackUrl} alt="Business card QR back" className="w-full rounded-lg border border-slate-800" />
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* ── TAB 3: MASTERED BRAND SOUNDTRACK & ACOUSTIC DSP ── */}
                {activeTab === 'audio' && bp && (
                  <div className="space-y-4">
                    <section className="rounded-2xl bg-slate-900/80 border border-slate-800 p-4 space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h2 className="text-sm font-bold text-white">
                            {venture?.soundtrackAssets?.track?.title || `${bp.brandName} — Official Theme`}
                          </h2>
                          <p className="text-[11px] text-slate-400">
                            Engine: {venture?.soundtrackAssets?.engineLabel || 'Sovereign DSP'} · Saved to Music Studio Pro Library
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          {venture?.soundtrackAssets?.audioBlob && (
                            <button
                              type="button"
                              onClick={() => triggerDownload(venture.soundtrackAssets.audioBlob, `${bp.slug}_brand_theme.wav`)}
                              className="px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 text-xs font-semibold flex items-center gap-1.5"
                            >
                              <Download className="w-3.5 h-3.5" />
                              Download Mastered WAV
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => openSovereignApp('music_studio')}
                            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 flex items-center gap-1.5"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                            Open Music Studio Pro
                          </button>
                        </div>
                      </div>

                      {/* Real Audio Element */}
                      {venture?.soundtrackAssets?.audioUrl && (
                        <audio
                          data-testid="venture-audio-player"
                          controls
                          src={venture.soundtrackAssets.audioUrl}
                          className="w-full"
                        />
                      )}

                      {/* Real 96-Bar Waveform Visualizer */}
                      {Array.isArray(venture?.soundtrackAssets?.peaks) && venture.soundtrackAssets.peaks.length > 0 && (
                        <div className="h-24 rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 flex items-end gap-[2px]">
                          {venture.soundtrackAssets.peaks.map((pk, idx) => (
                            <div
                              key={idx}
                              className="flex-1 rounded-t bg-gradient-to-t from-cyan-500 to-fuchsia-400 opacity-85"
                              style={{ height: `${Math.max(8, Math.min(100, Math.round(pk * 100)))}%` }}
                            />
                          ))}
                        </div>
                      )}

                      {/* Real Acoustic Telemetry Cards from songAnalyzer.js */}
                      {venture?.soundtrackAssets?.analysis && (
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
                          <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                            <div className="text-[10px] text-slate-400 uppercase">Measured Tempo</div>
                            <div data-testid="audio-bpm-value" className="text-lg font-mono font-bold text-cyan-300">
                              {Math.round(venture.soundtrackAssets.analysis.estimatedBpm || bp.soundtrack.bpm)} BPM
                            </div>
                          </div>
                          <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                            <div className="text-[10px] text-slate-400 uppercase">Detected Key</div>
                            <div data-testid="audio-key-value" className="text-lg font-mono font-bold text-fuchsia-300">
                              {venture.soundtrackAssets.analysis.estimatedKey || 'A minor'}
                            </div>
                          </div>
                          <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                            <div className="text-[10px] text-slate-400 uppercase">Mastered Loudness</div>
                            <div className="text-lg font-mono font-bold text-emerald-300">
                              {Number(venture.soundtrackAssets.analysis.loudnessDb ?? -11.5).toFixed(1)} dBFS
                            </div>
                          </div>
                          <div className="p-3 rounded-xl bg-slate-950 border border-slate-800">
                            <div className="text-[10px] text-slate-400 uppercase">Duration</div>
                            <div className="text-lg font-mono font-bold text-white">
                              {venture.soundtrackAssets.durationSec}s
                            </div>
                          </div>
                        </div>
                      )}
                    </section>
                  </div>
                )}

                {/* ── TAB 4: LIVE INTERACTIVE STOREFRONT & COMMERCE STUDIO ── */}
                {activeTab === 'storefront' && bp && venture?.commerceAssets && (
                  <div className="space-y-3 h-full flex flex-col">
                    <div className="rounded-xl bg-slate-900/80 border border-slate-800 p-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-white flex items-center gap-2">
                          <ShieldCheck className="w-4 h-4 text-emerald-400" />
                          {venture.commerceAssets.urls.subpathUrl}
                        </div>
                        <div className="text-[11px] font-mono text-slate-400">
                          Mesh: {venture.commerceAssets.urls.meshUrl} · {venture.commerceAssets.products.length} products synced to Commerce Studio
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={handlePublishMesh}
                          disabled={publishingMesh}
                          className="px-2.5 py-1.5 rounded-lg bg-fuchsia-500/20 hover:bg-fuchsia-500/30 border border-fuchsia-500/40 text-fuchsia-200 text-xs font-semibold transition"
                        >
                          {publishingMesh ? 'Publishing...' : 'Publish .nova Mesh'}
                        </button>
                        <button
                          type="button"
                          onClick={handleExportServerZip}
                          className="px-2.5 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 text-xs font-semibold flex items-center gap-1"
                        >
                          <Download className="w-3.5 h-3.5" /> 24/7 Server ZIP
                        </button>
                        <button
                          type="button"
                          onClick={() => openSovereignApp('commerce_studio')}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 flex items-center gap-1"
                        >
                          <ExternalLink className="w-3.5 h-3.5" /> Commerce Studio
                        </button>
                      </div>
                    </div>

                    {meshStatus && (
                      <div className="text-xs px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-cyan-200">
                        {meshStatus}
                      </div>
                    )}

                    {/* Embedded Live Sandboxed Storefront Preview */}
                    <div className="flex-1 min-h-[440px] rounded-xl overflow-hidden border border-slate-700 bg-slate-950">
                      <iframe
                        data-testid="storefront-preview-iframe"
                        title={`${bp.brandName} Live Storefront Preview`}
                        sandbox="allow-scripts"
                        srcDoc={venture.commerceAssets.storefrontHtml}
                        className="w-full h-full min-h-[440px] border-0 bg-slate-950"
                      />
                    </div>
                  </div>
                )}

                {/* ── TAB 5: MOTION PROMO VIDEO & ROAS AD CAMPAIGNS ── */}
                {activeTab === 'video' && bp && venture?.marketingAssets && (
                  <div className="space-y-4">
                    <section className="rounded-2xl bg-slate-900/80 border border-slate-800 p-4 space-y-3">
                      <div className="flex items-center justify-between">
                        <div>
                          <h3 className="text-xs font-bold uppercase tracking-wider text-cyan-300">
                            Kinetic Motion Promo Video &amp; Keyframe Storyboard
                          </h3>
                          <p className="text-[11px] text-slate-400">
                            {venture.marketingAssets.promoVideo?.engineLabel}
                          </p>
                        </div>
                        {venture.marketingAssets.promoVideo?.videoBlob && (
                          <button
                            type="button"
                            onClick={() =>
                              triggerDownload(
                                venture.marketingAssets.promoVideo.videoBlob,
                                `${bp.slug}_promo_clip.webm`
                              )
                            }
                            className="px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 text-xs font-semibold flex items-center gap-1.5"
                          >
                            <Download className="w-3.5 h-3.5" /> Download WebM
                          </button>
                        )}
                      </div>

                      {venture.marketingAssets.promoVideo?.videoUrl && (
                        <video
                          data-testid="venture-video-player"
                          controls
                          autoPlay
                          loop
                          muted
                          playsInline
                          poster={venture.printAssets?.packagingShowcaseUrl || undefined}
                          src={venture.marketingAssets.promoVideo.videoUrl}
                          className="w-full max-h-72 rounded-xl border border-slate-800 bg-black"
                        />
                      )}

                      {venture.marketingAssets.promoVideo?.storyboardDataUrl && (
                        <div>
                          <div className="text-[10px] text-slate-400 uppercase mb-1.5 flex items-center gap-1">
                            <Play className="w-3 h-3 text-cyan-400" /> 4-Scene Commercial Storyboard Strip
                          </div>
                          <img
                            data-testid="promo-storyboard-img"
                            src={venture.marketingAssets.promoVideo.storyboardDataUrl}
                            alt="4-scene promo storyboard"
                            className="w-full rounded-xl border border-slate-800"
                          />
                        </div>
                      )}
                    </section>

                    {/* Multi-Channel Break-Even ROAS Ad Campaigns */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {(venture.marketingAssets.campaigns || []).map((cmp) => (
                        <div
                          key={cmp.id}
                          data-testid={`ad-campaign-${cmp.channel}`}
                          className="rounded-xl bg-slate-900/80 border border-slate-800 p-3.5 space-y-2"
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] font-mono uppercase px-2 py-0.5 rounded bg-fuchsia-500/15 text-fuchsia-300 border border-fuchsia-500/30">
                              {cmp.channel.replace('_', ' ')}
                            </span>
                            <div className="flex items-center gap-2 text-[10px] font-mono text-emerald-300">
                              <span>Break-Even ROAS: {cmp.breakEvenRoas}x</span>
                              <span>· CPA ≤ ${cmp.targetCpaUsd}</span>
                            </div>
                          </div>
                          <div className="text-xs font-bold text-white">{cmp.headline}</div>
                          <div className="text-[11px] text-cyan-200 italic">“{cmp.hook}”</div>
                          <p className="text-[11px] text-slate-300 leading-relaxed">{cmp.primaryText}</p>
                          <div className="flex items-center justify-between pt-1 border-t border-slate-800">
                            <span className="text-[10px] font-mono text-slate-400 truncate">{cmp.cta}</span>
                            <button
                              type="button"
                              onClick={() => handleCopy(cmp.id, `${cmp.hook}\n\n${cmp.primaryText}\n\n${cmp.cta}`)}
                              className="text-[11px] text-cyan-300 hover:text-cyan-200 flex items-center gap-1 shrink-0"
                            >
                              {copiedId === cmp.id ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                              {copiedId === cmp.id ? 'Copied' : 'Copy Ad'}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* ── TAB 6: MASTER LAUNCH KIT (.ZIP), AUDIT LOG & SAVED VENTURES ── */}
                {activeTab === 'kit' && (
                  <div className="space-y-4">
                    {bp && (
                      <section className="rounded-2xl bg-slate-900/80 border border-slate-800 p-4 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <h3 className="text-sm font-bold text-white">
                              Complete Commercial Master Launch Kit (.zip)
                            </h3>
                            <p className="text-xs text-slate-400">
                              Bundles Lore Bible, 300 DPI Cards + Spot-UV Foil Masks, 9-Up US Letter Sheets, Business Cards w/ QR, Mastered WAV Soundtrack, Storefront HTML, Ad Playbook &amp; Promo Media.
                            </p>
                          </div>
                          <button
                            type="button"
                            data-testid="export-launch-kit-btn"
                            onClick={handleExportMasterKit}
                            className="px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs flex items-center gap-1.5"
                          >
                            <Package className="w-4 h-4" />
                            Download Master Launch Kit (.zip)
                          </button>
                        </div>

                        {lastZipMeta && (
                          <div
                            data-testid="zip-export-receipt"
                            className="p-3 rounded-xl bg-emerald-950/30 border border-emerald-800/60 text-xs text-emerald-200 space-y-1"
                          >
                            <div className="font-bold">
                              Verified ZIP Archive: {lastZipMeta.filename} ({(lastZipMeta.sizeBytes / 1024).toFixed(1)} KB · {lastZipMeta.fileCount} files)
                            </div>
                            <div className="text-[10px] font-mono text-emerald-300/80 max-h-24 overflow-y-auto">
                              {lastZipMeta.fileNames.join(' · ')}
                            </div>
                          </div>
                        )}
                      </section>
                    )}

                    {/* Execution Audit Log */}
                    {venture?.auditLog?.length > 0 && (
                      <section className="rounded-2xl bg-slate-900/70 border border-slate-800 p-4">
                        <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 mb-2">
                          Autonomous Pipeline Execution Log
                        </h3>
                        <div className="space-y-1 max-h-44 overflow-y-auto font-mono text-[11px]">
                          {venture.auditLog.map((e, idx) => (
                            <div key={idx} className="text-slate-300 flex gap-2">
                              <span className="text-slate-500 shrink-0">{e.ts.slice(11, 19)}</span>
                              <span className="text-cyan-400 shrink-0">[{e.stageId}]</span>
                              <span>{e.message}</span>
                            </div>
                          ))}
                        </div>
                      </section>
                    )}

                    {/* Saved Ventures History (Dexie `venture_pipelines`) */}
                    <section className="rounded-2xl bg-slate-900/70 border border-slate-800 p-4">
                      <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300 mb-2">
                        Saved Autonomous Ventures ({savedVentures.length})
                      </h3>
                      {savedVentures.length === 0 ? (
                        <p className="text-xs text-slate-500">No saved ventures yet. Launch your first brand above.</p>
                      ) : (
                        <div className="space-y-2">
                          {savedVentures.map((v) => (
                            <div
                              key={v.id}
                              className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800 flex items-center justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <div className="text-xs font-bold text-white truncate">{v.brandName}</div>
                                <div className="text-[10px] font-mono text-slate-400">
                                  {v.itemCount} items · {v.status} · {String(v.updatedAt || '').slice(0, 19).replace('T', ' ')}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={async () => { await deleteSavedVenture(v.id); await refreshSaved(); }}
                                className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-900/60 text-slate-400 hover:text-rose-200"
                                title="Delete saved venture record"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  </div>
                )}
              </>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
