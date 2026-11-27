// stemSeparator.js — Production 4-Stem Audio Source Separation Engine.
//
// Primary local GPU path: delegates to ComfyUI stem nodes (AudioSeparation, Demucs,
// MelBandRoformer, OpenUnmix) when running & available.
// Offline Sovereign DSP path: exact COLA Hann STFT (2048/512) + Fitzgerald 2D Median
// HPSS (Harmonic-Percussive Source Separation) + Mid-Side Stereo Center Coherence +
// 4-Stem Soft Wiener Partition-of-Unity Masking.
//
// Because masks sum to 1.0 at every (frame, bin) and COLA window normalization is exact,
// stems.vocals + stems.drums + stems.bass + stems.other reconstructs the input signal
// with negligible residual error (< -40 dB, typically < -100 dB).

import { decodeAudio, durationOf, resampleAudio, wavBlob } from './audioTools.js';
import { fftRadix2 } from './songAnalyzer.js';
import { fetchOutput, nodeInfo, probeComfy, runWorkflow, uploadInput } from '../engines/comfyEngine.js';

export const STEM_IDS = ['vocals', 'drums', 'bass', 'other'];

export const STEM_META = {
  vocals: {
    id: 'vocals',
    label: 'Vocals',
    shortLabel: 'VOX',
    color: '#22d3ee',
    bgClass: 'bg-cyan-500/15',
    borderClass: 'border-cyan-400/40',
    description: 'Lead & backing vocals isolated via centered harmonic formant masking',
  },
  drums: {
    id: 'drums',
    label: 'Drums',
    shortLabel: 'DRM',
    color: '#f59e0b',
    bgClass: 'bg-amber-500/15',
    borderClass: 'border-amber-400/40',
    description: 'Transient percussion, kick punch, snare snap & hi-hats via HPSS',
  },
  bass: {
    id: 'bass',
    label: 'Bass',
    shortLabel: 'BAS',
    color: '#e879f9',
    bgClass: 'bg-fuchsia-500/15',
    borderClass: 'border-fuchsia-400/40',
    description: 'Sub-bass, basslines & low-end harmonic fundamentals below 280 Hz',
  },
  other: {
    id: 'other',
    label: 'Other',
    shortLabel: 'OTH',
    color: '#10b981',
    bgClass: 'bg-emerald-500/15',
    borderClass: 'border-emerald-400/40',
    description: 'Synths, guitars, keys, pads & stereo instrumental ambience',
  },
};

const COMFY_STEM_NODES = ['AudioSeparation', 'Demucs', 'DemucsSeparate', 'MelBandRoformer', 'OpenUnmix'];
const OFFLINE_ENGINE = 'spectral_hpss';
const OFFLINE_LABEL = 'Sovereign STFT Spectral + HPSS + Mid-Side 4-Stem Engine';

const FFT_SIZE = 2048;
const HOP_SIZE = 512;
const HALF_BINS = (FFT_SIZE >> 1) + 1;
const PAD_LEFT = FFT_SIZE - HOP_SIZE;
const RING_FRAMES = 9;
const RING_HALF = 4;
const COMFY_STEM_TIMEOUT_MS = 5 * 60 * 1000;

function createAbortError(message = 'Stem separation cancelled.') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function yieldToUi() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

function buildPeriodicHann(size) {
  const w = new Float32Array(size);
  const scale = (2 * Math.PI) / size;
  for (let i = 0; i < size; i++) {
    w[i] = 0.5 * (1 - Math.cos(scale * i));
  }
  return w;
}

function computeBandWeights(sampleRate) {
  const bassBand = new Float32Array(HALF_BINS);
  const vocalBand = new Float32Array(HALF_BINS);
  const drumBand = new Float32Array(HALF_BINS);
  const binHz = sampleRate / FFT_SIZE;

  for (let k = 0; k < HALF_BINS; k++) {
    const freq = k * binHz;

    // bassBand: 1.0 below 160 Hz, cosine rolloff to 0.0 at 280 Hz
    if (freq <= 160) {
      bassBand[k] = 1.0;
    } else if (freq < 280) {
      bassBand[k] = 0.5 * (1 + Math.cos((Math.PI * (freq - 160)) / 120));
    } else {
      bassBand[k] = 0.0;
    }

    // vocalBand: cosine rise 160..320 Hz, 1.0 across 320..3600 Hz, cosine fall 3600..6500 Hz
    if (freq <= 160 || freq >= 6500) {
      vocalBand[k] = 0.0;
    } else if (freq < 320) {
      vocalBand[k] = 0.5 * (1 - Math.cos((Math.PI * (freq - 160)) / 160));
    } else if (freq <= 3600) {
      vocalBand[k] = 1.0;
    } else {
      vocalBand[k] = 0.5 * (1 + Math.cos((Math.PI * (freq - 3600)) / 2900));
    }

    // drumBand: 0.35 below 50 Hz, 1.0 across 50..14000 Hz, 0.6 above
    if (freq < 50) {
      drumBand[k] = 0.35;
    } else if (freq <= 14000) {
      drumBand[k] = 1.0;
    } else {
      drumBand[k] = 0.6;
    }
  }

  return { bassBand, vocalBand, drumBand };
}

function medianInPlace(buf, len) {
  for (let i = 1; i < len; i++) {
    const x = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > x) {
      buf[j + 1] = buf[j];
      j--;
    }
    buf[j + 1] = x;
  }
  const mid = len >> 1;
  return (len & 1) === 1 ? buf[mid] : 0.5 * (buf[mid - 1] + buf[mid]);
}

function synthesizeMaskedChannel(specR, specI, frameOffset, mask, hann, reBuf, imBuf, outBuf, origLen, frameStart) {
  const n = FFT_SIZE;
  const half = n >> 1;

  reBuf[0] = specR[frameOffset] * mask[0];
  imBuf[0] = -specI[frameOffset] * mask[0];
  reBuf[half] = specR[frameOffset + half] * mask[half];
  imBuf[half] = -specI[frameOffset + half] * mask[half];

  for (let k = 1; k < half; k++) {
    const m = mask[k];
    const r = specR[frameOffset + k] * m;
    const im = specI[frameOffset + k] * m;
    reBuf[k] = r;
    imBuf[k] = -im;
    reBuf[n - k] = r;
    imBuf[n - k] = im;
  }

  fftRadix2(reBuf, imBuf);

  const invN = 1 / n;
  for (let i = 0; i < n; i++) {
    const outIdx = frameStart + i - PAD_LEFT;
    if (outIdx >= 0 && outIdx < origLen) {
      outBuf[outIdx] += reBuf[i] * invN * hann[i];
    }
  }
}

function computeQualityMetrics(inL, inR, stems) {
  const vL = stems.vocals.channels[0];
  const vR = stems.vocals.channels[1];
  const dL = stems.drums.channels[0];
  const dR = stems.drums.channels[1];
  const bL = stems.bass.channels[0];
  const bR = stems.bass.channels[1];
  const oL = stems.other.channels[0];
  const oR = stems.other.channels[1];

  const len = Math.min(
    inL.length,
    inR.length,
    vL.length,
    vR.length,
    dL.length,
    dR.length,
    bL.length,
    bR.length,
    oL.length,
    oR.length
  );
  let totalEnergy = 0;
  let errEnergy = 0;
  const stemEnergy = { vocals: 0, drums: 0, bass: 0, other: 0 };

  for (let i = 0; i < len; i++) {
    const rawL = inL[i];
    const rawR = inR[i];
    const l = Number.isFinite(rawL) ? rawL : 0;
    const r = Number.isFinite(rawR) ? rawR : 0;
    totalEnergy += l * l + r * r;

    const vl = Number.isFinite(vL[i]) ? vL[i] : 0;
    const vr = Number.isFinite(vR[i]) ? vR[i] : 0;
    const dl = Number.isFinite(dL[i]) ? dL[i] : 0;
    const dr = Number.isFinite(dR[i]) ? dR[i] : 0;
    const bl = Number.isFinite(bL[i]) ? bL[i] : 0;
    const br = Number.isFinite(bR[i]) ? bR[i] : 0;
    const ol = Number.isFinite(oL[i]) ? oL[i] : 0;
    const or = Number.isFinite(oR[i]) ? oR[i] : 0;

    stemEnergy.vocals += vl * vl + vr * vr;
    stemEnergy.drums += dl * dl + dr * dr;
    stemEnergy.bass += bl * bl + br * br;
    stemEnergy.other += ol * ol + or * or;

    const el = l - (vl + dl + bl + ol);
    const er = r - (vr + dr + br + or);
    errEnergy += el * el + er * er;
  }

  const stemSum = Math.max(1e-12, stemEnergy.vocals + stemEnergy.drums + stemEnergy.bass + stemEnergy.other);
  const energyRatios = {
    vocals: Number((stemEnergy.vocals / stemSum).toFixed(4)),
    drums: Number((stemEnergy.drums / stemSum).toFixed(4)),
    bass: Number((stemEnergy.bass / stemSum).toFixed(4)),
    other: Number((stemEnergy.other / stemSum).toFixed(4)),
  };
  let reconstructionErrorDb;
  if (totalEnergy <= 1e-15) {
    reconstructionErrorDb = errEnergy <= 1e-15 ? -150 : 0;
  } else {
    reconstructionErrorDb = Number(
      (10 * Math.log10(Math.max(1e-15, errEnergy) / totalEnergy)).toFixed(2)
    );
  }

  return { energyRatios, reconstructionErrorDb, totalEnergy };
}

function comboOptions(spec) {
  if (Array.isArray(spec?.[0])) return spec[0];
  if (spec?.[0] === 'COMBO' && Array.isArray(spec?.[1]?.options)) return spec[1].options;
  return null;
}

function matchStemLabel(label) {
  const lower = String(label || '').toLowerCase();
  if (!lower) return null;
  if (/no[_ -]?vocals|other|inst|music|synth|accomp|guitar|piano/.test(lower)) return 'other';
  if (/vocal|vox|voice|sing/.test(lower)) return 'vocals';
  if (/drum|perc|beat|kit/.test(lower)) return 'drums';
  if (/bass|sub/.test(lower)) return 'bass';
  return null;
}

function populateComfyNodeInputs(nodeInfoData, audioLink) {
  const required = nodeInfoData?.input?.required || {};
  const optional = nodeInfoData?.input?.optional || {};
  const all = { ...required, ...optional };
  const entries = Object.entries(all);
  if (!entries.length) {
    return { audio: audioLink };
  }

  const inputs = {};
  let audioKey = null;

  for (const [name, spec] of entries) {
    const typeName = typeof spec?.[0] === 'string' ? spec[0].toUpperCase() : '';
    const keyLower = name.toLowerCase();
    if (!audioKey && (typeName === 'AUDIO' || keyLower === 'audio' || keyLower === 'audio_input' || keyLower === 'input_audio')) {
      audioKey = name;
      inputs[name] = audioLink;
      continue;
    }

    const options = comboOptions(spec);
    const meta = spec?.[1] && typeof spec[1] === 'object' ? spec[1] : null;
    const isRequired = Object.prototype.hasOwnProperty.call(required, name);

    let value;
    if (meta && 'default' in meta) {
      value = meta.default;
    } else if (options && options.length > 0) {
      value = options[0];
    } else if (isRequired) {
      if (typeName === 'INT' || typeName === 'FLOAT') {
        value = meta && 'min' in meta ? meta.min : 0;
      } else if (typeName === 'BOOLEAN') {
        value = false;
      } else if (typeName === 'STRING') {
        value = '';
      }
    }

    if (value !== undefined) {
      inputs[name] = value;
    }
  }

  if (!audioKey) {
    inputs.audio = audioLink;
  }

  return inputs;
}

/**
 * Build a ComfyUI 4-stem separation workflow (LoadAudio -> nodeClass -> 4 SaveAudio nodes).
 * Uses `nodeInfoData` (from ComfyUI `/object_info/{nodeClass}`) when provided so required
 * parameters are populated and real slot names (e.g. Demucs Bass/Drums/Other/Vocals) are respected.
 */
export function buildComfyStemWorkflow({
  audioFilename,
  nodeClass = 'AudioSeparation',
  nodeInfoData = null,
} = {}) {
  const separatorInputs = populateComfyNodeInputs(nodeInfoData, ['1', 0]);
  const outputNames = Array.isArray(nodeInfoData?.output_name) ? nodeInfoData.output_name : null;

  const prefixForSlot = (idx) => {
    const matched = outputNames ? matchStemLabel(outputNames[idx]) : null;
    return matched ? `audio/stems/slot_${idx}_${matched}` : `audio/stems/slot_${idx}`;
  };

  return {
    1: { class_type: 'LoadAudio', inputs: { audio: audioFilename } },
    2: { class_type: nodeClass, inputs: separatorInputs },
    3: { class_type: 'SaveAudio', inputs: { audio: ['2', 0], filename_prefix: prefixForSlot(0) } },
    4: { class_type: 'SaveAudio', inputs: { audio: ['2', 1], filename_prefix: prefixForSlot(1) } },
    5: { class_type: 'SaveAudio', inputs: { audio: ['2', 2], filename_prefix: prefixForSlot(2) } },
    6: { class_type: 'SaveAudio', inputs: { audio: ['2', 3], filename_prefix: prefixForSlot(3) } },
  };
}

/**
 * Probe whether ComfyUI is reachable and exposes a stem separation node.
 * Never throws when ComfyUI is offline.
 */
export async function detectStemBackends() {
  let comfyNodeClass = null;
  try {
    const stats = await probeComfy(1500);
    if (stats) {
      for (const cls of COMFY_STEM_NODES) {
        const info = await nodeInfo(cls).catch(() => null);
        if (info) {
          comfyNodeClass = cls;
          break;
        }
      }
    }
  } catch {
    comfyNodeClass = null;
  }

  return {
    comfyAvailable: Boolean(comfyNodeClass),
    comfyNodeClass,
    offlineEngine: OFFLINE_ENGINE,
    offlineLabel: OFFLINE_LABEL,
  };
}

/**
 * Separate { sampleRate, channels: Float32Array[] } into 4 stereo stems
 * (vocals, drums, bass, other) using a constant-memory 9-frame sliding ring buffer
 * exact-COLA STFT + Fitzgerald HPSS + Mid-Side coherence + Soft Wiener Partition-of-Unity masking.
 */
export async function separateStemsSpectralHpss(audio, { onProgress, signal } = {}) {
  if (signal?.aborted) throw createAbortError();
  if (
    !audio?.channels?.[0]?.length ||
    !Number.isFinite(audio.sampleRate) ||
    audio.sampleRate <= 0
  ) {
    throw new Error('Cannot separate stems: invalid or empty audio buffer.');
  }

  const sampleRate = audio.sampleRate;
  const inL = audio.channels[0];
  const inR = audio.channels.length >= 2 ? audio.channels[1] : audio.channels[0];
  const origLen = Math.min(inL.length, inR.length);
  if (origLen <= 0) {
    throw new Error('Cannot separate stems: invalid or empty audio buffer.');
  }

  const isBrowser = typeof window !== 'undefined';
  const hann = buildPeriodicHann(FFT_SIZE);
  const { bassBand, vocalBand, drumBand } = computeBandWeights(sampleRate);
  const binHz = sampleRate / FFT_SIZE;

  // Zero-allocation O(N) time-domain Mid/Side ratio pre-pass (Parseval equivalent)
  let isMonoSource = audio.channels.length < 2;
  if (!isMonoSource) {
    let midE = 0;
    let sideE = 0;
    const step = origLen > 500_000 ? Math.floor(origLen / 500_000) : 1;
    for (let i = 0; i < origLen; i += step) {
      const rawL = inL[i];
      const rawR = inR[i];
      const l = Number.isFinite(rawL) ? rawL : 0;
      const r = Number.isFinite(rawR) ? rawR : 0;
      const m = l + r;
      const s = l - r;
      midE += m * m;
      sideE += s * s;
    }
    isMonoSource = sideE / (midE + 1e-12) < 0.01;
  }

  const numFrames = Math.ceil((PAD_LEFT + origLen) / HOP_SIZE);
  const ringSpecSize = RING_FRAMES * HALF_BINS;

  // Constant ~185 KB 9-frame sliding ring buffer regardless of song duration
  const specLr = new Float32Array(ringSpecSize);
  const specLi = new Float32Array(ringSpecSize);
  const specRr = new Float32Array(ringSpecSize);
  const specRi = new Float32Array(ringSpecSize);
  const mag = new Float32Array(ringSpecSize);

  const reL = new Float64Array(FFT_SIZE);
  const imL = new Float64Array(FFT_SIZE);
  const reR = new Float64Array(FFT_SIZE);
  const imR = new Float64Array(FFT_SIZE);

  // Preallocated output stereo buffers & COLA window normalization buffer
  const outVocL = new Float32Array(origLen);
  const outVocR = new Float32Array(origLen);
  const outDrmL = new Float32Array(origLen);
  const outDrmR = new Float32Array(origLen);
  const outBasL = new Float32Array(origLen);
  const outBasR = new Float32Array(origLen);
  const outOthL = new Float32Array(origLen);
  const outOthR = new Float32Array(origLen);
  const wSum = new Float32Array(origLen);

  // Preallocated per-frame HPSS median & Wiener mask buffers (zero inner allocations)
  const medianBuf = new Float32Array(11);
  const maskVoc = new Float32Array(HALF_BINS);
  const maskDrm = new Float32Array(HALF_BINS);
  const maskBas = new Float32Array(HALF_BINS);
  const maskOth = new Float32Array(HALF_BINS);

  const analyzeFrameIntoRing = (frameIdx) => {
    const frameStart = frameIdx * HOP_SIZE;
    for (let i = 0; i < FFT_SIZE; i++) {
      const idx = frameStart + i - PAD_LEFT;
      const w = hann[i];
      if (idx >= 0 && idx < origLen) {
        const rawL = inL[idx];
        const rawR = inR[idx];
        reL[i] = (Number.isFinite(rawL) ? rawL : 0) * w;
        reR[i] = (Number.isFinite(rawR) ? rawR : 0) * w;
      } else {
        reL[i] = 0;
        reR[i] = 0;
      }
      imL[i] = 0;
      imR[i] = 0;
    }

    fftRadix2(reL, imL);
    fftRadix2(reR, imR);

    const slotOffset = (frameIdx % RING_FRAMES) * HALF_BINS;
    for (let k = 0; k < HALF_BINS; k++) {
      const lr = reL[k];
      const li = imL[k];
      const rr = reR[k];
      const ri = imR[k];

      specLr[slotOffset + k] = lr;
      specLi[slotOffset + k] = li;
      specRr[slotOffset + k] = rr;
      specRi[slotOffset + k] = ri;
      mag[slotOffset + k] = 0.5 * (Math.hypot(lr, li) + Math.hypot(rr, ri));
    }
  };

  // Single-pass streaming STFT + Fitzgerald HPSS + Mid-Side 4-Stem Partition-of-Unity + Overlap-Add iFFT
  onProgress?.({ stage: 'stft_analysis', pct: 0 });
  if (signal?.aborted) throw createAbortError();

  let analyzedUpTo = -1;

  for (let t = 0; t < numFrames; t++) {
    if (signal?.aborted) throw createAbortError();

    const targetAnalyze = Math.min(numFrames - 1, t + RING_HALF);
    while (analyzedUpTo < targetAnalyze) {
      analyzedUpTo++;
      analyzeFrameIntoRing(analyzedUpTo);
    }

    const centerOffset = (t % RING_FRAMES) * HALF_BINS;
    const t0 = Math.max(0, t - RING_HALF);
    const t1 = Math.min(numFrames - 1, t + RING_HALF);
    const hWinLen = t1 - t0 + 1;

    for (let k = 0; k < HALF_BINS; k++) {
      // Horizontal 9-frame median across ring slots -> Harmonic estimate H[t][k]
      let hi = 0;
      for (let tt = t0; tt <= t1; tt++) {
        medianBuf[hi++] = mag[(tt % RING_FRAMES) * HALF_BINS + k];
      }
      const H = medianInPlace(medianBuf, hWinLen);

      // Vertical 11-bin median in center frame -> Percussive estimate P[t][k]
      const k0 = Math.max(0, k - 5);
      const k1 = Math.min(HALF_BINS - 1, k + 5);
      let pi = 0;
      for (let kk = k0; kk <= k1; kk++) {
        medianBuf[pi++] = mag[centerOffset + kk];
      }
      const P = medianInPlace(medianBuf, k1 - k0 + 1);

      const H2 = H * H;
      const P2 = P * P;
      const pRatio = P2 / (H2 + P2 + 1e-12);
      const hRatio = 1 - pRatio;

      let centerWeight = 0.72;
      if (!isMonoSource) {
        const lr = specLr[centerOffset + k];
        const li = specLi[centerOffset + k];
        const rr = specRr[centerOffset + k];
        const ri = specRi[centerOffset + k];
        const midMag = Math.hypot(lr + rr, li + ri);
        const sideMag = Math.hypot(lr - rr, li - ri);
        centerWeight = Math.pow(midMag / (midMag + sideMag + 1e-12), 1.6);
      }

      const freq = k * binHz;
      const bBand = bassBand[k];
      const vBand = vocalBand[k];
      const dBand = drumBand[k];

      const sBass = bBand * (0.25 + 0.75 * hRatio);
      const sDrums = dBand * pRatio * (freq < 180 ? 1.15 : 1.0);
      const sVocals = vBand * hRatio * centerWeight;
      const sOther = Math.max(
        0.05,
        (1 - bBand * 0.85) * hRatio * (1 - 0.65 * centerWeight * vBand) + 0.15 * (1 - dBand)
      );

      const sum = sBass + sDrums + sVocals + sOther + 1e-12;
      maskBas[k] = sBass / sum;
      maskDrm[k] = sDrums / sum;
      maskVoc[k] = sVocals / sum;
      maskOth[k] = sOther / sum;
    }

    const frameStart = t * HOP_SIZE;

    // Synthesize all 4 stems (L & R) with Hermitian symmetry & COLA Hann synthesis window
    synthesizeMaskedChannel(specLr, specLi, centerOffset, maskVoc, hann, reL, imL, outVocL, origLen, frameStart);
    synthesizeMaskedChannel(specRr, specRi, centerOffset, maskVoc, hann, reR, imR, outVocR, origLen, frameStart);

    synthesizeMaskedChannel(specLr, specLi, centerOffset, maskDrm, hann, reL, imL, outDrmL, origLen, frameStart);
    synthesizeMaskedChannel(specRr, specRi, centerOffset, maskDrm, hann, reR, imR, outDrmR, origLen, frameStart);

    synthesizeMaskedChannel(specLr, specLi, centerOffset, maskBas, hann, reL, imL, outBasL, origLen, frameStart);
    synthesizeMaskedChannel(specRr, specRi, centerOffset, maskBas, hann, reR, imR, outBasR, origLen, frameStart);

    synthesizeMaskedChannel(specLr, specLi, centerOffset, maskOth, hann, reL, imL, outOthL, origLen, frameStart);
    synthesizeMaskedChannel(specRr, specRi, centerOffset, maskOth, hann, reR, imR, outOthR, origLen, frameStart);

    for (let i = 0; i < FFT_SIZE; i++) {
      const outIdx = frameStart + i - PAD_LEFT;
      if (outIdx >= 0 && outIdx < origLen) {
        const w = hann[i];
        wSum[outIdx] += w * w;
      }
    }

    if (t > 0 && t % 40 === 0) {
      onProgress?.({ stage: 'hpss_masking', pct: Math.min(96, Math.round((t / numFrames) * 96)) });
      if (signal?.aborted) throw createAbortError();
      if (isBrowser) {
        await yieldToUi();
        if (signal?.aborted) throw createAbortError();
      }
    }
  }

  if (signal?.aborted) throw createAbortError();

  // Exact COLA squared-window normalization
  for (let i = 0; i < origLen; i++) {
    const invW = wSum[i] > 1e-12 ? 1 / wSum[i] : 0;
    outVocL[i] *= invW;
    outVocR[i] *= invW;
    outDrmL[i] *= invW;
    outDrmR[i] *= invW;
    outBasL[i] *= invW;
    outBasR[i] *= invW;
    outOthL[i] *= invW;
    outOthR[i] *= invW;
  }

  const stems = {
    vocals: { sampleRate, channels: [outVocL, outVocR] },
    drums: { sampleRate, channels: [outDrmL, outDrmR] },
    bass: { sampleRate, channels: [outBasL, outBasR] },
    other: { sampleRate, channels: [outOthL, outOthR] },
  };

  const qualityMetrics = computeQualityMetrics(inL, inR, stems);
  onProgress?.({ stage: 'complete', pct: 100 });

  return {
    engineUsed: OFFLINE_ENGINE,
    engineLabel: OFFLINE_LABEL,
    sampleRate,
    durationSec: Number(durationOf(stems.vocals).toFixed(4)),
    stems,
    qualityMetrics,
  };
}

/**
 * Map ComfyUI audio outputs onto canonical { vocals, drums, bass, other } stems.
 * Prioritizes real node schema `output_name` indexed by output slot (e.g. Demucs
 * ["Bass", "Drums", "Other", "Vocals"]) before falling back to filename cues.
 */
export function matchComfyStemOutputs(outputs, nodeInfoData) {
  const list = Array.isArray(outputs) ? outputs : [];
  const outputNames = Array.isArray(nodeInfoData?.output_name)
    ? nodeInfoData.output_name.map(s => String(s))
    : null;

  const byStem = {};
  const used = new Set();

  // Pass 1: authoritative slot index + nodeInfoData.output_name
  if (outputNames) {
    for (let i = 0; i < list.length; i++) {
      const out = list[i];
      const fileStr = String(out?.filename || '');
      const slotMatch = fileStr.match(/slot_(\d+)/i);
      const slotIdx = slotMatch ? Number(slotMatch[1]) : i;
      const slotLabel = outputNames[slotIdx];
      const matched = matchStemLabel(slotLabel);
      if (matched && !byStem[matched]) {
        byStem[matched] = out;
        used.add(out);
      }
    }
  }

  // Pass 2: filename basename stem keywords for any remaining unassigned outputs
  for (let i = 0; i < list.length; i++) {
    const out = list[i];
    if (used.has(out)) continue;
    const baseName = String(out?.filename || '').split(/[\\/]/).pop();
    const matched = matchStemLabel(baseName);
    if (matched && !byStem[matched]) {
      byStem[matched] = out;
      used.add(out);
    }
  }

  // Pass 3: positional fallback for any still-unmatched stem
  let cursor = 0;
  for (const id of STEM_IDS) {
    if (!byStem[id]) {
      while (cursor < list.length && used.has(list[cursor])) {
        cursor++;
      }
      if (list[cursor]) {
        byStem[id] = list[cursor];
        used.add(list[cursor]);
      }
    }
  }
  return byStem;
}

/**
 * Separate audio into 4 stems using ComfyUI when requested/available,
 * falling back cleanly to the offline Sovereign STFT + HPSS engine in 'auto' mode.
 * Explicitly requesting engine='comfy_demucs' fails closed with a clear error if ComfyUI fails.
 */
export async function separateAudioStems(audio, { engine = 'auto', onProgress, signal } = {}) {
  if (signal?.aborted) throw createAbortError();
  if (engine !== 'auto' && engine !== 'spectral_hpss' && engine !== 'comfy_demucs') {
    throw new Error(`Unknown stem separation engine: "${engine}".`);
  }

  if (engine === 'spectral_hpss') {
    return separateStemsSpectralHpss(audio, { onProgress, signal });
  }

  let fallbackReason = null;

  const backend = await detectStemBackends();
  if (signal?.aborted) throw createAbortError();

  if (!backend.comfyAvailable || !backend.comfyNodeClass) {
    if (engine === 'comfy_demucs') {
      throw new Error('ComfyUI neural stem separator is unavailable (ComfyUI is offline or no stem node is installed).');
    }
    return separateStemsSpectralHpss(audio, { onProgress, signal });
  }

  if (typeof window === 'undefined') {
    if (engine === 'comfy_demucs') {
      throw new Error('ComfyUI stem decoding requires a browser audio context.');
    }
    return separateStemsSpectralHpss(audio, { onProgress, signal });
  }

  try {
    onProgress?.({ stage: 'comfy_upload', pct: 5 });
    const wav = wavBlob(audio);
    const uploadedName = await raceWithAbort(
      uploadInput(wav, `sovereign_stems_${Date.now()}.wav`),
      signal
    );
    if (signal?.aborted) throw createAbortError();

    const info = await nodeInfo(backend.comfyNodeClass).catch(() => null);
    const wf = buildComfyStemWorkflow({
      audioFilename: uploadedName,
      nodeClass: backend.comfyNodeClass,
      nodeInfoData: info,
    });

    onProgress?.({ stage: 'comfy_separate', pct: 25 });
    const rawOutputs = await raceWithAbort(
      runWorkflow(wf, {
        timeoutMs: COMFY_STEM_TIMEOUT_MS,
        signal,
        onProgress: (p) => {
          if (p?.max) {
            onProgress?.({ stage: 'comfy_separate', pct: 25 + Math.round((p.value / p.max) * 60) });
          }
        },
      }),
      signal
    );
    if (signal?.aborted) throw createAbortError();

    const outputs = (Array.isArray(rawOutputs) ? rawOutputs : []).filter(o => o.kind === 'audio');
    if (outputs.length < 4) {
      throw new Error(`ComfyUI ${backend.comfyNodeClass} returned ${outputs.length} audio output(s); expected 4 stems.`);
    }

    const mapped = matchComfyStemOutputs(outputs, info);
    const stems = {};
    for (const id of STEM_IDS) {
      if (signal?.aborted) throw createAbortError();
      const out = mapped[id];
      if (!out) throw new Error(`Missing ComfyUI stem output for ${id}.`);
      const blob = await raceWithAbort(fetchOutput(out), signal);
      if (signal?.aborted) throw createAbortError();
      const decoded = await decodeAudio(blob);
      const chL = decoded.channels[0];
      const chR = decoded.channels.length >= 2 ? decoded.channels[1] : decoded.channels[0].slice();
      const stereoStem = { sampleRate: decoded.sampleRate, channels: [chL, chR] };
      stems[id] =
        decoded.sampleRate !== audio.sampleRate
          ? resampleAudio(stereoStem, audio.sampleRate)
          : stereoStem;
    }

    const inL = audio.channels[0];
    const inR = audio.channels.length >= 2 ? audio.channels[1] : audio.channels[0];
    const qualityMetrics = computeQualityMetrics(inL, inR, stems);
    onProgress?.({ stage: 'complete', pct: 100 });

    return {
      engineUsed: 'comfy_demucs',
      engineLabel: `ComfyUI (${backend.comfyNodeClass})`,
      sampleRate: audio.sampleRate,
      durationSec: Number(durationOf(stems.vocals).toFixed(4)),
      stems,
      qualityMetrics,
    };
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      throw err;
    }
    if (engine === 'comfy_demucs') {
      throw err;
    }
    fallbackReason = err?.message || 'ComfyUI stem separation failed';
  }

  const fallbackRes = await separateStemsSpectralHpss(audio, { onProgress, signal });
  return fallbackReason ? { ...fallbackRes, fallbackReason } : fallbackRes;
}
