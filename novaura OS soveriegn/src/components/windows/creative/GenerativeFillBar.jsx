// GenerativeFillBar.jsx — Photoshop-Style Contextual Selection Bar for Generative Fill / Inpainting.
// Appears cleanly over the bottom of the Creative Studio canvas whenever a selection is active.

import React, { useState } from 'react';
import { Sparkles, Loader2, Check, SlidersHorizontal, X, Layers } from 'lucide-react';
import { useStudio } from './useStudio.js';
import {
  GENERATIVE_FILL_PROVIDERS,
  runGenerativeFill,
  commitGenerativeFillVariation,
} from '../../../creative/generativeFill.js';

export default function GenerativeFillBar({ store, openRequestId = 0 }) {
  useStudio(store, s => s.version);
  const tab = useStudio(store, s => s.tab);
  const session = store.active();
  const sel = session?.doc?.selection || null;

  const [prompt, setPrompt] = useState('');
  const [provider, setProvider] = useState('content_aware');
  const [featherPx, setFeatherPx] = useState(6);
  const [count, setCount] = useState(2);
  const [apiKey, setApiKey] = useState('');
  const [checkpointName, setCheckpointName] = useState('');
  const [showOptions, setShowOptions] = useState(false);

  const [generating, setGenerating] = useState(false);
  const [progressMsg, setProgressMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [variations, setVariations] = useState([]);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [dismissedSelId, setDismissedSelId] = useState(null);
  const [lastOpenReq, setLastOpenReq] = useState(0);

  // If PhotoPanel explicitly requested opening the bar, clear any prior dismissal
  if (openRequestId > lastOpenReq) {
    setLastOpenReq(openRequestId);
    if (dismissedSelId !== null) setDismissedSelId(null);
  }

  if (!session || !sel || !sel.bounds || dismissedSelId === sel.id) return null;

  const handleGenerate = async () => {
    if (generating) return;
    setGenerating(true);
    setErrorMsg('');
    setProgressMsg('Preparing masked selection context…');
    try {
      const res = await runGenerativeFill({
        session,
        prompt,
        provider,
        count,
        featherPx,
        apiKey: apiKey.trim() || undefined,
        checkpointName: checkpointName.trim() || undefined,
        onProgress: (msg) => setProgressMsg(msg),
      });
      setVariations(res.variations || []);
      setSelectedIdx(0);
      setProgressMsg('');
      store.notify(`Generated ${res.variations.length} fill variation${res.variations.length > 1 ? 's' : ''}. Pick one and click Apply Layer.`);
    } catch (err) {
      setErrorMsg(err?.message || String(err));
      setProgressMsg('');
    } finally {
      setGenerating(false);
    }
  };

  const handleApply = () => {
    const chosen = variations[selectedIdx];
    if (!chosen) return;
    const r = commitGenerativeFillVariation(session, chosen, { prompt, tab });
    if (!r.ok) {
      setErrorMsg(r.reason);
      return;
    }
    store.bump();
    store.notify(`Applied non-destructive "${r.layer.name}" with feathered layer mask (Ctrl+Z to undo).`);
    setVariations([]);
    setSelectedIdx(0);
  };

  return (
    <div
      data-testid="generative-fill-bar"
      className="absolute left-1/2 -translate-x-1/2 bottom-10 z-20 w-[min(640px,calc(100%-32px))] rounded-2xl border border-cyan-500/40 bg-slate-900/95 backdrop-blur-md shadow-2xl shadow-black/70 p-2.5 space-y-2 text-xs text-slate-100"
    >
      {/* Main Prompt + Action Row */}
      <div className="flex items-center gap-2">
        <div className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-cyan-500/15 border border-cyan-500/30 text-cyan-300 font-bold shrink-0">
          <Sparkles className="w-3.5 h-3.5" />
          <span className="text-[11px]">Gen Fill</span>
          <span className="text-[10px] font-mono text-cyan-200/80">
            {sel.bounds.w}×{sel.bounds.h}
          </span>
        </div>

        <input
          type="text"
          data-testid="genfill-prompt-input"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !generating) {
              e.preventDefault();
              handleGenerate();
            }
          }}
          placeholder="Describe fill (e.g. 'glowing cyan crystal') or leave blank to Content-Aware Remove…"
          className="flex-1 min-w-0 bg-slate-950 border border-slate-700 focus:border-cyan-400 focus:outline-none rounded-lg px-2.5 py-1.5 text-xs text-white select-text"
        />

        <button
          type="button"
          data-testid="genfill-options-btn"
          onClick={() => setShowOptions(v => !v)}
          title="Engine & Edge Feather Settings"
          className={`p-1.5 rounded-lg border transition ${
            showOptions
              ? 'bg-cyan-500/20 border-cyan-400 text-cyan-200'
              : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
          }`}
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          data-testid="genfill-generate-btn"
          disabled={generating}
          onClick={handleGenerate}
          className="px-3 py-1.5 rounded-lg bg-gradient-to-r from-cyan-500 to-fuchsia-500 hover:brightness-110 text-slate-950 font-bold text-xs flex items-center gap-1.5 shrink-0 disabled:opacity-50"
        >
          {generating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
          <span>{generating ? 'Filling…' : 'Generate'}</span>
        </button>

        <button
          type="button"
          onClick={() => setDismissedSelId(sel.id)}
          title="Hide bar for this selection"
          className="p-1 text-slate-400 hover:text-white"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Expandable Engine, Feather & Variations Drawer */}
      {showOptions && (
        <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-800 text-[11px]">
          <label className="col-span-3 sm:col-span-1 block">
            <span className="text-[10px] uppercase text-slate-400 font-semibold">Inpaint Engine</span>
            <select
              data-testid="genfill-provider-select"
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
              className="mt-1 w-full bg-slate-950 border border-slate-700 rounded-md px-2 py-1 text-[11px] text-white"
            >
              {GENERATIVE_FILL_PROVIDERS.map(p => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="flex justify-between text-[10px] uppercase text-slate-400 font-semibold">
              <span>Edge Feather</span>
              <span className="font-mono text-cyan-300">{featherPx}px</span>
            </span>
            <input
              type="range"
              min={0}
              max={24}
              value={featherPx}
              onChange={(e) => setFeatherPx(Number(e.target.value))}
              className="w-full accent-cyan-400 mt-1.5"
            />
          </label>

          <label className="block">
            <span className="text-[10px] uppercase text-slate-400 font-semibold">Variations</span>
            <select
              value={count}
              onChange={(e) => setCount(Number(e.target.value))}
              className="mt-1 w-full bg-slate-950 border border-slate-700 rounded-md px-2 py-1 text-[11px] text-white"
            >
              <option value={1}>1 variation</option>
              <option value={2}>2 variations</option>
              <option value={3}>3 variations</option>
            </select>
          </label>

          {provider === 'comfy' && (
            <input
              type="text"
              value={checkpointName}
              onChange={(e) => setCheckpointName(e.target.value)}
              placeholder="Local ComfyUI checkpoint filename (e.g. sdxl_inpaint.safetensors)"
              className="col-span-3 bg-slate-950 border border-slate-700 rounded-md px-2 py-1 text-[11px] select-text"
            />
          )}
          {provider !== 'content_aware' && provider !== 'comfy' && (
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="Optional BYOK Key (auto-reads Sovereign Vault if left blank)"
              className="col-span-3 bg-slate-950 border border-slate-700 rounded-md px-2 py-1 text-[11px] select-text"
            />
          )}
        </div>
      )}

      {/* Honest Offline Heuristic Disclosure */}
      {provider === 'content_aware' && prompt.trim() && !/\b(remove|erase|heal|clean|delete|patch|clear|blemish|seam|smooth|background)\b/i.test(prompt) && (
        <div
          data-testid="genfill-offline-notice"
          className="text-[10.5px] text-amber-200/90 bg-amber-950/50 border border-amber-600/40 rounded-lg px-2.5 py-1"
        >
          Offline mode renders lighting-matched gradient concepts (no neural diffusion model). Open settings to select ComfyUI, Gemini, Vertex, or OpenAI for neural generation.
        </div>
      )}

      {/* Progress / Error Feedback */}
      {progressMsg && (
        <div className="text-[11px] text-cyan-300 font-mono">{progressMsg}</div>
      )}
      {errorMsg && (
        <div className="text-[11px] text-rose-300 bg-rose-950/60 border border-rose-800/70 rounded-lg px-2.5 py-1">
          {errorMsg}
        </div>
      )}

      {/* Multi-Variation Candidate Picker + Apply Non-Destructive Layer CTA */}
      {variations.length > 0 && (
        <div className="pt-2 border-t border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 overflow-x-auto">
            {variations.map((v, idx) => (
              <button
                key={v.id}
                type="button"
                data-testid={`genfill-var-${idx}`}
                onClick={() => setSelectedIdx(idx)}
                className={`relative rounded-lg overflow-hidden border-2 transition shrink-0 ${
                  selectedIdx === idx
                    ? 'border-cyan-400 ring-2 ring-cyan-400/40'
                    : 'border-slate-700 opacity-75 hover:opacity-100'
                }`}
              >
                {v.previewUrl ? (
                  <img src={v.previewUrl} alt={v.label} className="w-16 h-12 object-cover block" />
                ) : (
                  <div className="w-16 h-12 bg-slate-800 flex items-center justify-center text-[10px]">#{idx + 1}</div>
                )}
                <span className="absolute bottom-0 inset-x-0 bg-black/75 text-[9px] font-mono text-center text-white py-0.5">
                  Var {idx + 1}
                </span>
              </button>
            ))}
          </div>

          <button
            type="button"
            data-testid="genfill-apply-btn"
            onClick={handleApply}
            className="px-3.5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 shrink-0"
          >
            <Layers className="w-3.5 h-3.5" />
            <Check className="w-3.5 h-3.5" />
            <span>Apply Masked Layer</span>
          </button>
        </div>
      )}
    </div>
  );
}
