// Mockup3DStudioTab.jsx — Interactive Three.js WebGL 3D Product Mockup Studio
// Maps any artwork from Creative Studio, Card Forge, PixAI, Vault, or disk onto 6 physical
// 3D commercial products with PBR lighting, orbit camera, 2K transparent PNG, 360° WebM turntable,
// and 1-click Commerce Studio hero export.

import React, { useEffect, useRef, useState } from 'react';
import {
  Box, Upload, Download, Video, RotateCcw, Sparkles, ShoppingBag,
  Palette, Sun, Layers, Check, Loader2, Play, Pause,
} from 'lucide-react';
import {
  MOCKUP_3D_MODELS,
  MOCKUP_LIGHTING_PRESETS,
  createMockup3DController,
} from '../../../services/media/mockup3dEngine.js';
import {
  sendImageToCommerceStudio,
  sendImageToCreativeStudio,
} from '../../../services/media/creativeBridge.js';

const COLOR_SWATCHES = [
  { hex: '#0f172a', label: 'Obsidian' },
  { hex: '#f8fafc', label: 'Chalk' },
  { hex: '#1e1b4b', label: 'Midnight' },
  { hex: '#78350f', label: 'Brushed Gold' },
  { hex: '#064e3b', label: 'Forest' },
  { hex: '#881337', label: 'Crimson' },
];

function triggerDownload(urlOrBlob, filename) {
  let url = urlOrBlob;
  let revoke = false;
  if (urlOrBlob instanceof Blob) {
    url = URL.createObjectURL(urlOrBlob);
    revoke = true;
  }
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  if (revoke) setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function Mockup3DStudioTab({
  initialImageUrl = '',
  initialModelId = 'tcg_slab',
  initialTitle = '',
  vaultArtworks = [],
  onNotice = () => {},
}) {
  const canvasRef = useRef(null);
  const stageRef = useRef(null);
  const ctrlRef = useRef(null);
  const fileRef = useRef(null);

  const [modelId, setModelId] = useState(initialModelId || 'tcg_slab');
  const [lightingId, setLightingId] = useState('cyber_neon');
  const [bodyColor, setBodyColor] = useState('#0f172a');
  const [holoSheen, setHoloSheen] = useState(true);
  const [autoSpin, setAutoSpin] = useState(true);
  const [transparentBg, setTransparentBg] = useState(false);
  const [slabTitle, setSlabTitle] = useState(initialTitle || 'SOVEREIGN FIRST EDITION');
  const [slabGrade, setSlabGrade] = useState('GEM MT 10');

  const [artworkUrl, setArtworkUrl] = useState(initialImageUrl || '');
  const [webglError, setWebglError] = useState('');
  const [recording, setRecording] = useState(false);
  const [turntableUrl, setTurntableUrl] = useState('');
  const [turntableBlob, setTurntableBlob] = useState(null);
  const [lastExportMeta, setLastExportMeta] = useState(null);

  // Sync incoming cross-app handoff props cleanly
  const [lastPropUrl, setLastPropUrl] = useState(initialImageUrl || '');
  if (initialImageUrl && initialImageUrl !== lastPropUrl) {
    setLastPropUrl(initialImageUrl);
    setArtworkUrl(initialImageUrl);
    if (initialModelId) setModelId(initialModelId);
    if (initialTitle) setSlabTitle(initialTitle);
  }

  // Boot Three.js WebGL controller once
  useEffect(() => {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    if (!canvas || !stage) return undefined;

    let ctrl = null;
    try {
      ctrl = createMockup3DController(canvas, {
        modelId,
        lightingId,
        bodyColor,
        holoSheen,
        autoSpin,
        transparentBg,
        slabTitle,
        slabGrade,
      });
      ctrlRef.current = ctrl;
      ctrl.resize(stage.clientWidth || 720, stage.clientHeight || 520);
    } catch (err) {
      setWebglError(err?.message || 'WebGL 3D context could not initialize on this display.');
      return undefined;
    }

    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          if (stageRef.current && ctrlRef.current) {
            ctrlRef.current.resize(stageRef.current.clientWidth, stageRef.current.clientHeight);
          }
        })
      : null;
    ro?.observe(stage);

    return () => {
      ro?.disconnect();
      ctrl?.dispose();
      ctrlRef.current = null;
    };
    // Mount/unmount lifecycle only; subsequent prop changes flow through setOptions below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Push live option changes into Three.js controller
  useEffect(() => {
    ctrlRef.current?.setOptions({
      modelId,
      lightingId,
      bodyColor,
      holoSheen,
      autoSpin,
      transparentBg,
      slabTitle,
      slabGrade,
    });
  }, [modelId, lightingId, bodyColor, holoSheen, autoSpin, transparentBg, slabTitle, slabGrade]);

  // Push artwork URL texture updates
  useEffect(() => {
    if (!artworkUrl || !ctrlRef.current) return;
    ctrlRef.current.setArtworkUrl(artworkUrl).catch((err) => {
      onNotice?.(`Texture load note: ${err.message}`);
    });
  }, [artworkUrl, onNotice]);

  const handleSelectModel = (m) => {
    setModelId(m.id);
    setBodyColor(m.defaultColor);
    ctrlRef.current?.resetCamera();
  };

  const handleUploadFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setArtworkUrl(reader.result);
        onNotice?.(`Mapped "${file.name}" onto 3D ${MOCKUP_3D_MODELS.find(x => x.id === modelId)?.label || 'product'}!`);
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleExportPng = (transparent) => {
    const ctrl = ctrlRef.current;
    if (!ctrl) return;
    const dataUrl = ctrl.exportSnapshotPng({ width: 1600, height: 1600, transparent });
    const filename = `novaura_3d_${modelId}_${transparent ? 'alpha' : lightingId}_1600px.png`;
    triggerDownload(dataUrl, filename);
    setLastExportMeta({ filename, transparent, sizeChars: dataUrl.length, ts: Date.now() });
    onNotice?.(`Exported 1600×1600 ${transparent ? 'Transparent Alpha ' : ''}3D Studio PNG!`);
  };

  const handleRecordTurntable = async () => {
    const ctrl = ctrlRef.current;
    if (!ctrl || recording) return;
    setRecording(true);
    try {
      const blob = await ctrl.recordTurntableWebm({ durationSec: 3.0, fps: 24 });
      if (turntableUrl) URL.revokeObjectURL(turntableUrl);
      const url = URL.createObjectURL(blob);
      setTurntableBlob(blob);
      setTurntableUrl(url);
      onNotice?.(`Recorded 360° Turntable WebM (${(blob.size / 1024).toFixed(1)} KB)!`);
    } catch (err) {
      onNotice?.(`Turntable recording failed: ${err.message}`);
    } finally {
      setRecording(false);
    }
  };

  const handleSendToCommerce = () => {
    const ctrl = ctrlRef.current;
    if (!ctrl) return;
    const dataUrl = ctrl.exportSnapshotPng({ width: 1200, height: 1200, transparent: false });
    sendImageToCommerceStudio({
      imageUrl: dataUrl,
      title: `${slabTitle} (${MOCKUP_3D_MODELS.find(x => x.id === modelId)?.label || '3D Mockup'})`,
      prompt: `Commercial 3D product render`,
    });
    onNotice?.('Sent 3D Studio render to Sovereign Commerce Studio!');
  };

  const handleSendToCreative = () => {
    const ctrl = ctrlRef.current;
    if (!ctrl) return;
    const dataUrl = ctrl.exportSnapshotPng({ width: 1600, height: 1600, transparent: true });
    sendImageToCreativeStudio({
      imageUrl: dataUrl,
      title: `3D_${modelId}_Transparent`,
    });
    onNotice?.('Opened transparent 3D render as a layer in Creative Studio!');
  };

  return (
    <div
      data-testid="mockup3d-studio"
      className="h-full min-h-[600px] grid grid-cols-1 lg:grid-cols-12 gap-4 text-slate-100"
    >
      {/* LEFT CONTROLS SIDEBAR */}
      <div className="lg:col-span-4 space-y-3 overflow-y-auto pr-1">
        {/* 1. 6 Physical 3D Product Selector */}
        <section className="rounded-2xl bg-slate-900/80 border border-slate-800 p-3 space-y-2">
          <div className="text-[11px] font-bold uppercase tracking-wider text-cyan-300 flex items-center gap-1.5">
            <Box className="w-3.5 h-3.5" /> 1. 3D Physical Product Model
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {MOCKUP_3D_MODELS.map((m) => (
              <button
                key={m.id}
                type="button"
                data-testid={`mockup-model-${m.id}`}
                onClick={() => handleSelectModel(m)}
                className={`p-2 rounded-xl border text-left transition cursor-pointer ${
                  modelId === m.id
                    ? 'bg-cyan-500/20 border-cyan-400 text-white'
                    : 'bg-slate-950/80 border-slate-800 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="text-xs font-bold flex items-center gap-1.5 truncate">
                  <span>{m.icon}</span>
                  <span className="truncate">{m.label}</span>
                </div>
                <div className="text-[10px] text-slate-400 mt-0.5 truncate">{m.badge}</div>
              </button>
            ))}
          </div>
        </section>

        {/* 2. Artwork Input & Media Vault Picker */}
        <section className="rounded-2xl bg-slate-900/80 border border-slate-800 p-3 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-amber-300 flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5" /> 2. Mapped Artwork Texture
            </span>
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer"
            >
              <Upload className="w-3 h-3" /> Upload PNG/JPG
            </button>
            <input ref={fileRef} type="file" accept="image/*" hidden onChange={handleUploadFile} />
          </div>

          {vaultArtworks.length > 0 && (
            <div className="flex gap-1.5 overflow-x-auto pt-1">
              {vaultArtworks.slice(0, 6).map((art) => (
                <button
                  key={art.id}
                  type="button"
                  onClick={() => setArtworkUrl(art.dataUrl || art.imageUrl || '')}
                  className="w-12 h-14 rounded-lg overflow-hidden border border-slate-700 hover:border-cyan-400 shrink-0 cursor-pointer"
                  title={art.title || 'Apply vault artwork'}
                >
                  <img src={art.dataUrl || art.imageUrl} alt="" className="w-full h-full object-cover" />
                </button>
              ))}
            </div>
          )}
        </section>

        {/* 3. Studio Lighting, Material Color & Slab Grading Plaque */}
        <section className="rounded-2xl bg-slate-900/80 border border-slate-800 p-3 space-y-2.5">
          <div className="text-[11px] font-bold uppercase tracking-wider text-purple-300 flex items-center gap-1.5">
            <Sun className="w-3.5 h-3.5" /> 3. Studio Lighting &amp; Materials
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {MOCKUP_LIGHTING_PRESETS.map((l) => (
              <button
                key={l.id}
                type="button"
                data-testid={`mockup-light-${l.id}`}
                onClick={() => setLightingId(l.id)}
                className={`px-2 py-1.5 rounded-lg border text-[11px] font-semibold text-left truncate cursor-pointer ${
                  lightingId === l.id
                    ? 'bg-purple-500/20 border-purple-400 text-purple-100'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-white'
                }`}
              >
                {l.label}
              </button>
            ))}
          </div>

          {/* Material / Garment / Frame Color Swatches */}
          <div>
            <div className="text-[10px] text-slate-400 uppercase mb-1">Base / Fabric / Frame Color</div>
            <div className="flex items-center gap-1.5 flex-wrap">
              {COLOR_SWATCHES.map((sw) => (
                <button
                  key={sw.hex}
                  type="button"
                  onClick={() => setBodyColor(sw.hex)}
                  title={sw.label}
                  className={`w-6 h-6 rounded-full border-2 cursor-pointer ${
                    bodyColor.toLowerCase() === sw.hex ? 'border-cyan-400 scale-110' : 'border-slate-600'
                  }`}
                  style={{ backgroundColor: sw.hex }}
                />
              ))}
              <input
                type="color"
                value={bodyColor}
                onChange={(e) => setBodyColor(e.target.value)}
                className="w-7 h-6 rounded bg-slate-950 border border-slate-700 cursor-pointer"
              />
            </div>
          </div>

          {/* Toggles */}
          <div className="grid grid-cols-2 gap-2 text-[11px]">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={holoSheen} onChange={(e) => setHoloSheen(e.target.checked)} className="accent-cyan-400" />
              <span>Iridescent Foil Sheen</span>
            </label>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={transparentBg} onChange={(e) => setTransparentBg(e.target.checked)} className="accent-cyan-400" />
              <span>Transparent Alpha BG</span>
            </label>
          </div>

          {modelId === 'tcg_slab' && (
            <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-800">
              <label className="col-span-2 block">
                <span className="text-[10px] uppercase text-slate-400">Slab Title Plaque</span>
                <input
                  value={slabTitle}
                  onChange={(e) => setSlabTitle(e.target.value)}
                  className="mt-0.5 w-full bg-slate-950 border border-slate-700 rounded-md px-2 py-1 text-xs select-text"
                />
              </label>
              <label className="block">
                <span className="text-[10px] uppercase text-slate-400">Grade</span>
                <input
                  value={slabGrade}
                  onChange={(e) => setSlabGrade(e.target.value)}
                  className="mt-0.5 w-full bg-slate-950 border border-slate-700 rounded-md px-2 py-1 text-xs font-mono select-text"
                />
              </label>
            </div>
          )}
        </section>
      </div>

      {/* RIGHT INTERACTIVE WEBGL 3D STAGE & EXPORTS */}
      <div className="lg:col-span-8 flex flex-col gap-3 min-h-[520px]">
        <div
          ref={stageRef}
          className="relative flex-1 min-h-[420px] rounded-2xl overflow-hidden border border-slate-700/80 bg-[radial-gradient(#1e293b_1px,transparent_1px)] [background-size:16px_16px] bg-slate-950"
        >
          {webglError ? (
            <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-rose-300 text-xs">
              {webglError}
            </div>
          ) : (
            <canvas
              ref={canvasRef}
              data-testid="mockup3d-canvas"
              className="w-full h-full block cursor-grab active:cursor-grabbing"
            />
          )}

          {/* Top Floating Camera Controls */}
          <div className="absolute top-3 left-3 flex items-center gap-1.5">
            <span className="px-2.5 py-1 rounded-full bg-slate-950/80 border border-slate-700 text-[10px] font-mono text-cyan-300 backdrop-blur">
              THREE.JS WEBGL PBR · DRAG TO ORBIT · SCROLL TO ZOOM
            </span>
          </div>
          <div className="absolute top-3 right-3 flex items-center gap-1.5">
            <button
              type="button"
              data-testid="mockup-toggle-spin"
              onClick={() => setAutoSpin(v => !v)}
              className="px-2.5 py-1 rounded-lg bg-slate-950/80 hover:bg-slate-800 border border-slate-700 text-[11px] text-slate-200 flex items-center gap-1 cursor-pointer"
            >
              {autoSpin ? <Pause className="w-3 h-3 text-cyan-400" /> : <Play className="w-3 h-3 text-emerald-400" />}
              {autoSpin ? 'Pause Spin' : 'Turntable'}
            </button>
            <button
              type="button"
              onClick={() => ctrlRef.current?.resetCamera()}
              className="px-2 py-1 rounded-lg bg-slate-950/80 hover:bg-slate-800 border border-slate-700 text-[11px] text-slate-200 flex items-center gap-1 cursor-pointer"
              title="Reset 3D Camera"
            >
              <RotateCcw className="w-3 h-3" /> Reset
            </button>
          </div>
        </div>

        {/* Commercial Export & Cross-App Pipeline Bar */}
        <div className="rounded-2xl bg-slate-900/90 border border-slate-800 p-3 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="mockup-export-png"
              onClick={() => handleExportPng(false)}
              className="px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> Export Studio PNG (1600px)
            </button>
            <button
              type="button"
              data-testid="mockup-export-transparent"
              onClick={() => handleExportPng(true)}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-white font-semibold text-xs flex items-center gap-1.5 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5 text-cyan-300" /> Transparent Alpha PNG
            </button>
            <button
              type="button"
              data-testid="mockup-record-webm"
              disabled={recording}
              onClick={handleRecordTurntable}
              className="px-3 py-1.5 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-500 text-white font-bold text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {recording ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Video className="w-3.5 h-3.5" />}
              {recording ? 'Recording 360°…' : 'Record 360° Turntable (.webm)'}
            </button>
            <button
              type="button"
              data-testid="mockup-send-commerce"
              onClick={handleSendToCommerce}
              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs flex items-center gap-1.5 cursor-pointer"
            >
              <ShoppingBag className="w-3.5 h-3.5" /> Set as Commerce Hero
            </button>
            <button
              type="button"
              onClick={handleSendToCreative}
              className="px-3 py-1.5 rounded-lg bg-pink-600 hover:bg-pink-500 text-white font-semibold text-xs flex items-center gap-1.5 cursor-pointer"
            >
              <Palette className="w-3.5 h-3.5" /> Edit in Creative Studio
            </button>
          </div>

          {lastExportMeta && (
            <div data-testid="mockup-export-receipt" className="text-[11px] text-emerald-300 flex items-center gap-1.5">
              <Check className="w-3.5 h-3.5" />
              Exported <span className="font-mono">{lastExportMeta.filename}</span> ({Math.round(lastExportMeta.sizeChars / 1024)} KB data payload)
            </div>
          )}

          {turntableUrl && (
            <div className="flex items-center gap-3 pt-2 border-t border-slate-800">
              <video
                data-testid="mockup-turntable-video"
                src={turntableUrl}
                controls
                autoPlay
                loop
                muted
                playsInline
                className="h-24 rounded-lg border border-slate-700 bg-black"
              />
              <div className="text-xs space-y-1">
                <div className="font-bold text-white">360° Turntable Promo Clip Ready</div>
                <div className="text-[11px] text-slate-400">
                  {turntableBlob ? `${(turntableBlob.size / 1024).toFixed(1)} KB WebM` : 'WebM'}
                </div>
                {turntableBlob && (
                  <button
                    type="button"
                    onClick={() => triggerDownload(turntableBlob, `novaura_360_${modelId}_turntable.webm`)}
                    className="px-2.5 py-1 rounded bg-fuchsia-500/20 border border-fuchsia-500/40 text-fuchsia-200 text-[11px] font-semibold cursor-pointer"
                  >
                    Download WebM
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
