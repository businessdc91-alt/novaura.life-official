// dawArranger.js — Multi-Track DAW Arrangement Engine, Pure-JS Stereo PCM Mixdown,
// Undo/Redo Timeline History, and Real-Time Web Audio Multi-Track Transport.

import { applyDspMastering, durationOf, resampleAudio, wavBlob, waveformPeaks } from './audioTools.js';
import { STEM_IDS, STEM_META } from './stemSeparator.js';

export const LANE_COLORS = [
  '#22d3ee', // cyan
  '#f59e0b', // amber
  '#e879f9', // fuchsia
  '#10b981', // emerald
  '#818cf8', // indigo
  '#38bdf8', // sky
  '#fb7185', // rose
  '#a3e635', // lime
];

const ROLE_DEFAULTS = {
  vocals: { name: 'Vocals', color: STEM_META.vocals.color },
  drums: { name: 'Drums', color: STEM_META.drums.color },
  bass: { name: 'Bass', color: STEM_META.bass.color },
  other: { name: 'Other / Synth', color: STEM_META.other.color },
};

const clamp = (val, min, max) => Math.max(min, Math.min(max, val));
const finiteOr = (val, fallback) => {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
};
const genId = (prefix) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

function resolveClipFades(clipDur, fadeInSec, fadeOutSec) {
  let fadeIn = Math.max(0, finiteOr(fadeInSec, 0));
  let fadeOut = Math.max(0, finiteOr(fadeOutSec, 0));
  if (fadeIn + fadeOut > clipDur && fadeIn + fadeOut > 0) {
    const scale = clipDur / (fadeIn + fadeOut);
    fadeIn *= scale;
    fadeOut *= scale;
  }
  return { fadeIn, fadeOut };
}

/**
 * Create a DAW track lane.
 */
export function createLane({
  id,
  name,
  role = 'custom',
  color,
  volume = 1.0,
  pan = 0,
  mute = false,
  solo = false,
  armed = false,
  clips = [],
} = {}) {
  const roleDef = ROLE_DEFAULTS[role];
  return {
    id: id || genId('lane'),
    name: name ?? roleDef?.name ?? 'Audio Lane',
    role,
    color: color || roleDef?.color || LANE_COLORS[0],
    volume: clamp(finiteOr(volume, 1.0), 0, 1.5),
    pan: clamp(finiteOr(pan, 0), -1, 1),
    mute: Boolean(mute),
    solo: Boolean(solo),
    armed: Boolean(armed),
    clips: Array.isArray(clips) ? [...clips] : [],
  };
}

/**
 * Create a timeline clip with precomputed waveform peaks (180 buckets)
 * and validated trim/duration bounds.
 */
export function createClip({
  id,
  name = 'Audio Clip',
  trackId = '',
  startSec = 0,
  trimStartSec = 0,
  durationSec,
  gain = 1.0,
  fadeInSec = 0.02,
  fadeOutSec = 0.05,
  color = '#22d3ee',
  audio,
  peaks,
} = {}) {
  const hasAudio = Boolean(audio?.channels?.[0]?.length && Number.isFinite(audio.sampleRate) && audio.sampleRate > 0);
  const rawDur = hasAudio ? durationOf(audio) : Math.max(0.001, finiteOr(durationSec, 0.05));
  const minAllowedDur = Math.min(0.05, rawDur);
  const safeTrimStart = clamp(finiteOr(trimStartSec, 0), 0, Math.max(0, rawDur - minAllowedDur));
  const maxAvail = Math.max(0, rawDur - safeTrimStart);

  let safeDuration;
  if (durationSec !== undefined && durationSec !== null) {
    const requested = finiteOr(durationSec, maxAvail);
    safeDuration = clamp(requested, Math.min(minAllowedDur, maxAvail), maxAvail);
  } else {
    safeDuration = maxAvail;
  }

  const computedPeaks =
    peaks instanceof Float32Array && peaks.length > 0
      ? peaks
      : hasAudio
        ? waveformPeaks(audio, 180)
        : new Float32Array(180);

  return {
    id: id || genId('clip'),
    name: String(name || 'Audio Clip'),
    trackId: String(trackId || ''),
    startSec: Math.max(0, finiteOr(startSec, 0)),
    trimStartSec: safeTrimStart,
    durationSec: safeDuration,
    gain: clamp(finiteOr(gain, 1.0), 0, 2.0),
    fadeInSec: Math.max(0, finiteOr(fadeInSec, 0.02)),
    fadeOutSec: Math.max(0, finiteOr(fadeOutSec, 0.05)),
    color: color || '#22d3ee',
    audio: audio || null,
    peaks: computedPeaks,
  };
}

/**
 * Create a new DAW arrangement project pre-populated with 4 empty stem lanes:
 * Vocals, Drums, Bass, and Other / Synth.
 */
export function createDawProject({
  title = 'Untitled Arrangement',
  bpm = 120,
  beatsPerBar = 4,
  sampleRate = 44100,
} = {}) {
  const lanes = [
    createLane({ role: 'vocals', name: 'Vocals', color: STEM_META.vocals.color }),
    createLane({ role: 'drums', name: 'Drums', color: STEM_META.drums.color }),
    createLane({ role: 'bass', name: 'Bass', color: STEM_META.bass.color }),
    createLane({ role: 'other', name: 'Other / Synth', color: STEM_META.other.color }),
  ];

  return {
    id: genId('proj'),
    title: String(title || 'Untitled Arrangement'),
    bpm: clamp(Number(bpm) || 120, 30, 300),
    beatsPerBar: clamp(Math.round(Number(beatsPerBar) || 4), 1, 16),
    sampleRate: Math.max(8000, Math.round(Number(sampleRate) || 44100)),
    masterVolume: 1.0,
    lanes,
    updatedAt: Date.now(),
  };
}

/**
 * Snap a timeline position (in seconds) to a musical beat/subdivision grid.
 */
export function snapTimeToGrid(sec, bpm, { snapEnabled = true, divisions = 4 } = {}) {
  const safeSec = Math.max(0, Number(sec) || 0);
  if (!snapEnabled || !(bpm > 0) || !(divisions > 0)) return safeSec;
  const gridSec = 60 / bpm / divisions;
  return Math.max(0, Number((Math.round(safeSec / gridSec) * gridSec).toFixed(6)));
}

function touchProject(project, lanes) {
  return {
    ...project,
    lanes,
    updatedAt: Date.now(),
  };
}

export function addLane(project, laneOpts = {}) {
  const fallbackColor = LANE_COLORS[project.lanes.length % LANE_COLORS.length];
  const lane = createLane({ color: fallbackColor, ...laneOpts });
  return touchProject(project, [...project.lanes, lane]);
}

export function removeLane(project, laneId) {
  const nextLanes = project.lanes.filter(l => l.id !== laneId);
  if (nextLanes.length === project.lanes.length) return project;
  return touchProject(project, nextLanes);
}

export function updateLane(project, laneId, patch = {}) {
  let changed = false;
  const nextLanes = project.lanes.map(lane => {
    if (lane.id !== laneId) return lane;
    const next = { ...lane, ...patch };
    if (patch.volume !== undefined) next.volume = clamp(finiteOr(patch.volume, lane.volume), 0, 1.5);
    if (patch.pan !== undefined) next.pan = clamp(finiteOr(patch.pan, lane.pan), -1, 1);
    if (patch.mute !== undefined) next.mute = Boolean(patch.mute);
    if (patch.solo !== undefined) next.solo = Boolean(patch.solo);
    if (patch.armed !== undefined) next.armed = Boolean(patch.armed);
    const laneDiffers = Object.keys(patch).some(k => next[k] !== lane[k]);
    if (!laneDiffers) return lane;
    changed = true;
    return next;
  });
  return changed ? touchProject(project, nextLanes) : project;
}

export function addClipToLane(project, laneId, clipOpts = {}) {
  let added = false;
  const nextLanes = project.lanes.map(lane => {
    if (lane.id !== laneId) return lane;
    added = true;
    const clip = createClip({ color: lane.color, ...clipOpts });
    return { ...lane, clips: [...lane.clips, clip] };
  });
  return added ? touchProject(project, nextLanes) : project;
}

export function moveClip(project, { fromLaneId, toLaneId, clipId, startSec } = {}) {
  const targetLaneId = toLaneId || fromLaneId;
  const sourceLane = project.lanes.find(l => l.id === fromLaneId);
  const targetLane = project.lanes.find(l => l.id === targetLaneId);
  if (!sourceLane || !targetLane) return project;

  const clip = sourceLane.clips.find(c => c.id === clipId);
  if (!clip) return project;

  const nextStart = Math.max(0, startSec !== undefined ? finiteOr(startSec, clip.startSec) : clip.startSec);
  if (fromLaneId === targetLaneId && Math.abs(nextStart - clip.startSec) < 1e-9) {
    return project;
  }

  const movedClip = { ...clip, startSec: nextStart };

  const nextLanes = project.lanes.map(lane => {
    if (fromLaneId === targetLaneId && lane.id === fromLaneId) {
      return {
        ...lane,
        clips: lane.clips.map(c => (c.id === clipId ? movedClip : c)),
      };
    }
    if (lane.id === fromLaneId) {
      return { ...lane, clips: lane.clips.filter(c => c.id !== clipId) };
    }
    if (lane.id === targetLaneId) {
      return { ...lane, clips: [...lane.clips, movedClip] };
    }
    return lane;
  });

  return touchProject(project, nextLanes);
}

export function trimClip(project, laneId, clipId, { trimStartSec, durationSec, startSec } = {}) {
  let changed = false;
  const nextLanes = project.lanes.map(lane => {
    if (lane.id !== laneId) return lane;
    let laneChanged = false;
    const nextClips = lane.clips.map(clip => {
      if (clip.id !== clipId) return clip;
      const rawDur = clip.audio?.channels?.[0]?.length
        ? durationOf(clip.audio)
        : Math.max(0, (clip.trimStartSec || 0) + (clip.durationSec || 0));

      const minAllowedDur = Math.min(0.05, rawDur);
      const nextStart = startSec !== undefined ? Math.max(0, finiteOr(startSec, clip.startSec)) : clip.startSec;
      const maxTrim = Math.max(0, rawDur - minAllowedDur);
      const nextTrimStart =
        trimStartSec !== undefined
          ? clamp(finiteOr(trimStartSec, clip.trimStartSec), 0, maxTrim)
          : clamp(clip.trimStartSec, 0, maxTrim);

      const maxDur = Math.max(0, rawDur - nextTrimStart);
      const requestedDur = durationSec !== undefined ? finiteOr(durationSec, clip.durationSec) : clip.durationSec;
      const nextDur = clamp(requestedDur, Math.min(minAllowedDur, maxDur), maxDur);

      if (
        Math.abs(nextStart - clip.startSec) < 1e-9 &&
        Math.abs(nextTrimStart - clip.trimStartSec) < 1e-9 &&
        Math.abs(nextDur - clip.durationSec) < 1e-9
      ) {
        return clip;
      }

      changed = true;
      laneChanged = true;
      return {
        ...clip,
        startSec: nextStart,
        trimStartSec: nextTrimStart,
        durationSec: nextDur,
      };
    });
    return laneChanged ? { ...lane, clips: nextClips } : lane;
  });

  return changed ? touchProject(project, nextLanes) : project;
}

export function updateClip(project, laneId, clipId, patch = {}) {
  let changed = false;
  const nextLanes = project.lanes.map(lane => {
    if (lane.id !== laneId) return lane;
    let laneChanged = false;
    const nextClips = lane.clips.map(clip => {
      if (clip.id !== clipId) return clip;
      const next = { ...clip, ...patch };
      if (patch.gain !== undefined) next.gain = clamp(finiteOr(patch.gain, clip.gain), 0, 2.0);
      if (patch.fadeInSec !== undefined) next.fadeInSec = Math.max(0, finiteOr(patch.fadeInSec, clip.fadeInSec));
      if (patch.fadeOutSec !== undefined) next.fadeOutSec = Math.max(0, finiteOr(patch.fadeOutSec, clip.fadeOutSec));
      if (patch.startSec !== undefined) next.startSec = Math.max(0, finiteOr(patch.startSec, clip.startSec));
      if (patch.name !== undefined) next.name = String(patch.name);
      const clipDiffers = Object.keys(patch).some(k => next[k] !== clip[k]);
      if (!clipDiffers) return clip;
      changed = true;
      laneChanged = true;
      return next;
    });
    return laneChanged ? { ...lane, clips: nextClips } : lane;
  });
  return changed ? touchProject(project, nextLanes) : project;
}

export function splitClipAtPlayhead(project, laneId, clipId, splitSec) {
  const lane = project.lanes.find(l => l.id === laneId);
  if (!lane) return project;
  const idx = lane.clips.findIndex(c => c.id === clipId);
  if (idx === -1) return project;

  const clip = lane.clips[idx];
  const minSplit = clip.startSec + 0.05;
  const maxSplit = clip.startSec + clip.durationSec - 0.05;
  if (!(splitSec > minSplit && splitSec < maxSplit)) return project;

  const leftDur = splitSec - clip.startSec;
  const rightDur = clip.durationSec - leftDur;

  const leftClip = {
    ...clip,
    durationSec: leftDur,
    fadeOutSec: Math.min(clip.fadeOutSec, 0.002),
  };

  const rightClip = {
    ...clip,
    id: genId('clip'),
    name: `${clip.name} (2)`,
    startSec: splitSec,
    trimStartSec: clip.trimStartSec + leftDur,
    durationSec: rightDur,
    fadeInSec: Math.min(clip.fadeInSec, 0.002),
  };

  const nextClips = [...lane.clips];
  nextClips.splice(idx, 1, leftClip, rightClip);

  return touchProject(
    project,
    project.lanes.map(l => (l.id === laneId ? { ...l, clips: nextClips } : l))
  );
}

export function duplicateClip(project, laneId, clipId) {
  const lane = project.lanes.find(l => l.id === laneId);
  if (!lane) return project;
  const clip = lane.clips.find(c => c.id === clipId);
  if (!clip) return project;

  const copy = {
    ...clip,
    id: genId('clip'),
    name: `${clip.name} (copy)`,
    startSec: clip.startSec + clip.durationSec,
  };

  return touchProject(
    project,
    project.lanes.map(l => (l.id === laneId ? { ...l, clips: [...l.clips, copy] } : l))
  );
}

export function removeClip(project, laneId, clipId) {
  let changed = false;
  const nextLanes = project.lanes.map(lane => {
    if (lane.id !== laneId) return lane;
    const filtered = lane.clips.filter(c => c.id !== clipId);
    if (filtered.length !== lane.clips.length) changed = true;
    return { ...lane, clips: filtered };
  });
  return changed ? touchProject(project, nextLanes) : project;
}

/**
 * Load 4 separated stems ({ stems: { vocals, drums, bass, other } }) onto matching role lanes,
 * creating any missing role lanes automatically, aligned at startSec.
 */
export function loadStemsIntoProject(project, stemsResult, { sourceTitle = 'Track', startSec = 0 } = {}) {
  const stemMap = stemsResult?.stems || {};
  let nextProject = project;

  for (const stemId of STEM_IDS) {
    const stemAudio = stemMap[stemId];
    if (!stemAudio?.channels?.[0]?.length) continue;

    const meta = STEM_META[stemId];
    let lane = nextProject.lanes.find(l => l.role === stemId);
    if (!lane) {
      nextProject = addLane(nextProject, {
        role: stemId,
        name: ROLE_DEFAULTS[stemId]?.name || meta.label,
        color: meta.color,
      });
      lane = nextProject.lanes[nextProject.lanes.length - 1];
    }

    nextProject = addClipToLane(nextProject, lane.id, {
      name: `${sourceTitle} — ${meta.label}`,
      startSec: Math.max(0, Number(startSec) || 0),
      color: meta.color,
      audio: stemAudio,
    });
  }

  return nextProject;
}

export function projectAudioEndSec(project) {
  let maxEnd = 0;
  for (const lane of project?.lanes || []) {
    for (const clip of lane.clips || []) {
      const end = (Number(clip.startSec) || 0) + (Number(clip.durationSec) || 0);
      if (end > maxEnd) maxEnd = end;
    }
  }
  return maxEnd;
}

export function projectDurationSec(project) {
  return Math.max(4, projectAudioEndSec(project));
}

/**
 * Bounded immutable undo/redo history stack for DAW project state.
 */
export function createUndoHistory(initialProject, maxDepth = 30) {
  const limit = Math.max(1, Math.round(Number(maxDepth) || 30));
  const past = [];
  let present = initialProject;
  let future = [];

  return {
    push(next) {
      if (next === present) return present;
      past.push(present);
      if (past.length > limit) past.shift();
      present = next;
      future = [];
      return present;
    },
    undo() {
      if (!past.length) return present;
      future.unshift(present);
      present = past.pop();
      return present;
    },
    redo() {
      if (!future.length) return present;
      past.push(present);
      present = future.shift();
      return present;
    },
    canUndo() {
      return past.length > 0;
    },
    canRedo() {
      return future.length > 0;
    },
    current() {
      return present;
    },
  };
}

/**
 * Pure-JS stereo PCM mixdown engine with Solo-in-Place, exact W3C StereoPannerNode
 * panning, proportional clip fade ramps, optional mastering DSP, and soft brickwall limiter (>0.95).
 */
export function renderProjectMixdown(
  project,
  { applyMasterDsp = false, masterDspParams = null, targetSampleRate = null } = {}
) {
  const sr = Math.max(
    8000,
    Math.round(finiteOr(targetSampleRate, finiteOr(project?.sampleRate, 44100)))
  );
  const lanes = project?.lanes || [];
  const anySolo = lanes.some(l => l.solo);
  const activeLanes = lanes.filter(l => (anySolo ? l.solo : true) && !l.mute);

  let maxClipEnd = 0;
  let clipCount = 0;
  for (const lane of activeLanes) {
    for (const clip of lane.clips || []) {
      if (!clip?.audio?.channels?.[0]?.length) continue;
      clipCount++;
      const end = (Number(clip.startSec) || 0) + (Number(clip.durationSec) || 0);
      if (end > maxClipEnd) maxClipEnd = end;
    }
  }

  if (maxClipEnd === 0) {
    for (const lane of lanes) {
      for (const clip of lane.clips || []) {
        const end = (Number(clip.startSec) || 0) + (Number(clip.durationSec) || 0);
        if (end > maxClipEnd) maxClipEnd = end;
      }
    }
  }

  const outDurSec = Math.max(0.1, maxClipEnd);
  const totalSamples = Math.max(1, Math.round(outDurSec * sr));
  const outL = new Float32Array(totalSamples);
  const outR = new Float32Array(totalSamples);

  for (const lane of activeLanes) {
    const pan = clamp(finiteOr(lane.pan, 0), -1, 1);
    const laneVol = clamp(finiteOr(lane.volume, 1.0), 0, 1.5);

    // Precompute W3C StereoPannerNode equal-power coefficients
    const monoX = (pan + 1) * 0.5;
    const monoGainL = monoX === 1 ? 0 : Math.cos((monoX * Math.PI) / 2);
    const monoGainR = monoX === 0 ? 0 : Math.sin((monoX * Math.PI) / 2);

    const stereoX = pan <= 0 ? pan + 1 : pan;
    const stereoCos = stereoX === 1 ? 0 : Math.cos((stereoX * Math.PI) / 2);
    const stereoSin = stereoX === 0 ? 0 : Math.sin((stereoX * Math.PI) / 2);

    for (const clip of lane.clips || []) {
      if (!clip?.audio?.channels?.[0]?.length) continue;

      const srcAudio = clip.audio.sampleRate === sr ? clip.audio : resampleAudio(clip.audio, sr);
      const isStereo = srcAudio.channels.length >= 2;
      const srcL = srcAudio.channels[0];
      const srcR = isStereo ? srcAudio.channels[1] : srcAudio.channels[0];
      const srcLen = isStereo ? Math.min(srcL.length, srcR.length) : srcL.length;

      const clipGain = clamp(finiteOr(clip.gain, 1.0), 0, 2.0);
      const baseGain = laneVol * clipGain;

      const outStart = Math.max(0, Math.round((Number(clip.startSec) || 0) * sr));
      const srcStart = Math.max(0, Math.round((Number(clip.trimStartSec) || 0) * sr));
      const requestedSamples = Math.round((Number(clip.durationSec) || 0) * sr);
      const clipSamples = Math.min(
        requestedSamples,
        Math.max(0, srcLen - srcStart),
        Math.max(0, totalSamples - outStart)
      );
      if (clipSamples <= 0) continue;

      const clipDurSec = clipSamples / sr;
      const { fadeIn, fadeOut } = resolveClipFades(clipDurSec, clip.fadeInSec, clip.fadeOutSec);
      let fadeInSamples = Math.min(clipSamples, Math.max(0, Math.round(fadeIn * sr)));
      let fadeOutSamples = Math.min(clipSamples, Math.max(0, Math.round(fadeOut * sr)));
      if (fadeInSamples + fadeOutSamples > clipSamples && fadeInSamples + fadeOutSamples > 0) {
        const scale = clipSamples / (fadeInSamples + fadeOutSamples);
        fadeInSamples = Math.floor(fadeInSamples * scale);
        fadeOutSamples = Math.floor(fadeOutSamples * scale);
      }

      for (let i = 0; i < clipSamples; i++) {
        let env = baseGain;
        if (fadeInSamples > 0 && i < fadeInSamples) {
          env *= i / fadeInSamples;
        } else if (fadeOutSamples > 0 && i >= clipSamples - fadeOutSamples) {
          env *= (clipSamples - 1 - i) / fadeOutSamples;
        }

        const rawL = srcL[srcStart + i];
        const sL = (Number.isFinite(rawL) ? rawL : 0) * env;

        if (!isStereo) {
          outL[outStart + i] += sL * monoGainL;
          outR[outStart + i] += sL * monoGainR;
        } else {
          const rawR = srcR[srcStart + i];
          const sR = (Number.isFinite(rawR) ? rawR : 0) * env;
          if (pan <= 0) {
            outL[outStart + i] += sL + sR * stereoCos;
            outR[outStart + i] += sR * stereoSin;
          } else {
            outL[outStart + i] += sL * stereoCos;
            outR[outStart + i] += sR + sL * stereoSin;
          }
        }
      }
    }
  }

  const masterVol = clamp(finiteOr(project?.masterVolume, 1.0), 0, 2.0);
  let rawPeak = 0;
  for (let i = 0; i < totalSamples; i++) {
    const l = Number.isFinite(outL[i]) ? outL[i] * masterVol : 0;
    const r = Number.isFinite(outR[i]) ? outR[i] * masterVol : 0;
    outL[i] = l;
    outR[i] = r;
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > rawPeak) rawPeak = al;
    if (ar > rawPeak) rawPeak = ar;
  }
  const clipped = rawPeak >= 1.0;

  let audio = { sampleRate: sr, channels: [outL, outR] };
  if (applyMasterDsp === true) {
    audio = applyDspMastering(audio, {
      fadeInSec: 0,
      fadeOutSec: 0,
      ...(masterDspParams || {}),
    });
  }

  // Soft brickwall safety limiter above 0.95 peak (C1-smooth tanh saturation)
  let finalPeak = 0;
  for (const ch of audio.channels) {
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i];
      if (!Number.isFinite(v)) {
        ch[i] = 0;
        continue;
      }
      const av = Math.abs(v);
      if (av > 0.95) {
        const sign = v < 0 ? -1 : 1;
        const limited = sign * (0.95 + 0.045 * Math.tanh((av - 0.95) / 0.045));
        ch[i] = limited;
        const al = Math.abs(limited);
        if (al > finalPeak) finalPeak = al;
      } else if (av > finalPeak) {
        finalPeak = av;
      }
    }
  }

  const peakDb = Number((20 * Math.log10(Math.max(1e-6, finalPeak))).toFixed(2));

  return {
    audio,
    durationSec: durationOf(audio),
    peakDb,
    clipped,
    activeLaneCount: activeLanes.length,
    clipCount,
    blob: wavBlob(audio),
  };
}

/**
 * Real-time Web Audio API synced multi-track playback controller supporting
 * live Mute / Solo / Volume / Pan updates, AudioBuffer caching, and deleted-lane cleanup.
 */
export function createDawTransport() {
  let ctx = null;
  let playing = false;
  let scheduled = false;
  let playToken = 0;
  let startCtxTime = 0;
  let startOffsetSec = 0;
  let totalDuration = 0;
  let masterGain = null;
  let rafId = null;
  let tickTimer = null;
  let activeSources = [];
  let activeProject = null;
  let bufferCache = new WeakMap();
  const laneNodes = new Map();

  function setParamSmooth(param, value, now) {
    if (!param) return;
    if (typeof param.setTargetAtTime === 'function') {
      param.setTargetAtTime(value, now, 0.015);
    } else {
      param.value = value;
    }
  }

  function applyLaneState(lane, anySolo, now) {
    const nodes = laneNodes.get(lane.id);
    if (!nodes) return;
    const isActive = (anySolo ? lane.solo : true) && !lane.mute;
    const vol = isActive ? clamp(finiteOr(lane.volume, 1.0), 0, 1.5) : 0;
    const pan = clamp(finiteOr(lane.pan, 0), -1, 1);
    setParamSmooth(nodes.gainNode.gain, vol, now);
    if (nodes.pannerNode?.pan) {
      setParamSmooth(nodes.pannerNode.pan, pan, now);
    }
  }

  function clearTick() {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function getCachedBuffer(audio) {
    let buffer = bufferCache.get(audio);
    if (!buffer) {
      const chCount = audio.channels.length;
      const frameLen = Math.min(...audio.channels.map(ch => ch.length));
      buffer = ctx.createBuffer(chCount, Math.max(1, frameLen), audio.sampleRate);
      for (let c = 0; c < chCount; c++) {
        const srcCh = audio.channels[c];
        const dest = buffer.getChannelData(c);
        for (let i = 0; i < frameLen; i++) {
          const v = srcCh[i];
          dest[i] = Number.isFinite(v) ? v : 0;
        }
      }
      bufferCache.set(audio, buffer);
    }
    return buffer;
  }

  function stop() {
    playToken++;
    clearTick();
    for (const item of activeSources) {
      try { item.src.stop(); } catch { /* already stopped */ }
      try { item.src.disconnect(); } catch { /* ignore */ }
      try { item.clipGainNode.disconnect(); } catch { /* ignore */ }
    }
    activeSources = [];

    for (const nodes of laneNodes.values()) {
      try { nodes.gainNode.disconnect(); } catch { /* ignore */ }
      try { nodes.pannerNode?.disconnect(); } catch { /* ignore */ }
    }
    laneNodes.clear();

    if (masterGain) {
      try { masterGain.disconnect(); } catch { /* ignore */ }
      masterGain = null;
    }

    if (playing && scheduled && ctx) {
      startOffsetSec = Math.max(0, startOffsetSec + (ctx.currentTime - startCtxTime));
    }
    scheduled = false;
    playing = false;
    activeProject = null;
  }

  function play(project, fromSec = 0, { onTick, onEnd } = {}) {
    stop();

    const AudioCtx =
      typeof window !== 'undefined' ? window.AudioContext || window.webkitAudioContext : null;
    if (!AudioCtx) {
      throw new Error('Web Audio API is unavailable in this environment.');
    }
    if (!ctx || ctx.state === 'closed') {
      ctx = new AudioCtx();
      bufferCache = new WeakMap();
    }

    activeProject = project;
    const offsetBase = Math.max(0, finiteOr(fromSec, 0));
    const initialLanes = project?.lanes || [];

    let maxEnd = 0;
    for (const lane of initialLanes) {
      for (const clip of lane.clips || []) {
        const end = (Number(clip.startSec) || 0) + (Number(clip.durationSec) || 0);
        if (end > maxEnd) maxEnd = end;
      }
    }
    totalDuration = Math.max(offsetBase, maxEnd);
    startOffsetSec = offsetBase;
    playing = true;
    scheduled = false;
    const token = ++playToken;

    const scheduleGraph = () => {
      if (playToken !== token || !playing || !ctx || ctx.state === 'closed') return;

      const curProj = activeProject || project;
      const lanes = curProj?.lanes || [];
      const anySolo = lanes.some(l => l.solo);

      masterGain = ctx.createGain();
      masterGain.gain.value = clamp(finiteOr(curProj?.masterVolume, 1.0), 0, 2.0);
      masterGain.connect(ctx.destination);

      const now = ctx.currentTime;
      startCtxTime = now;
      scheduled = true;

      for (const lane of lanes) {
        const gainNode = ctx.createGain();
        const pannerNode = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
        if (pannerNode) {
          gainNode.connect(pannerNode);
          pannerNode.connect(masterGain);
        } else {
          gainNode.connect(masterGain);
        }

        laneNodes.set(lane.id, { gainNode, pannerNode });
        applyLaneState(lane, anySolo, now);

        for (const clip of lane.clips || []) {
          if (!clip?.audio?.channels?.[0]?.length) continue;
          const clipStart = Math.max(0, finiteOr(clip.startSec, 0));
          const clipDur = Math.max(0, finiteOr(clip.durationSec, 0));
          const clipEnd = clipStart + clipDur;
          if (clipEnd <= offsetBase || clipDur <= 0) continue;

          const buffer = getCachedBuffer(clip.audio);
          const src = ctx.createBufferSource();
          src.buffer = buffer;

          const clipGainNode = ctx.createGain();
          const clipGain = clamp(finiteOr(clip.gain, 1.0), 0, 2.0);
          const { fadeIn, fadeOut } = resolveClipFades(clipDur, clip.fadeInSec, clip.fadeOutSec);
          const fadeOutStart = clipDur - fadeOut;

          const envAt = (tClip) => {
            if (fadeIn > 0 && tClip < fadeIn) return clipGain * Math.max(0, tClip / fadeIn);
            if (fadeOut > 0 && tClip > fadeOutStart) {
              return clipGain * Math.max(0, (clipDur - tClip) / fadeOut);
            }
            return clipGain;
          };

          let when;
          let bufferOffset;
          let playDur;

          if (clipStart >= offsetBase) {
            when = now + (clipStart - offsetBase);
            bufferOffset = Math.max(0, finiteOr(clip.trimStartSec, 0));
            playDur = clipDur;
            const endWhen = when + playDur;

            if (fadeIn > 0) {
              clipGainNode.gain.setValueAtTime(0, when);
              clipGainNode.gain.linearRampToValueAtTime(clipGain, when + fadeIn);
            } else {
              clipGainNode.gain.setValueAtTime(clipGain, when);
            }

            if (fadeOut > 0) {
              const foStartWhen = when + fadeOutStart;
              if (foStartWhen > when + fadeIn) {
                clipGainNode.gain.setValueAtTime(clipGain, foStartWhen);
              }
              clipGainNode.gain.linearRampToValueAtTime(0, endWhen);
            }
          } else {
            const elapsed = offsetBase - clipStart;
            when = now;
            bufferOffset = Math.max(0, finiteOr(clip.trimStartSec, 0)) + elapsed;
            playDur = clipEnd - offsetBase;
            const endWhen = when + playDur;

            if (fadeIn > 0 && elapsed < fadeIn) {
              const startGain = envAt(elapsed);
              const fiEndWhen = when + (fadeIn - elapsed);
              clipGainNode.gain.setValueAtTime(startGain, when);
              clipGainNode.gain.linearRampToValueAtTime(clipGain, fiEndWhen);
              if (fadeOut > 0) {
                const foStartWhen = when + (fadeOutStart - elapsed);
                if (foStartWhen > fiEndWhen) {
                  clipGainNode.gain.setValueAtTime(clipGain, foStartWhen);
                }
                clipGainNode.gain.linearRampToValueAtTime(0, endWhen);
              }
            } else if (fadeOut > 0 && elapsed >= fadeOutStart) {
              const startGain = envAt(elapsed);
              clipGainNode.gain.setValueAtTime(startGain, when);
              clipGainNode.gain.linearRampToValueAtTime(0, endWhen);
            } else {
              clipGainNode.gain.setValueAtTime(clipGain, when);
              if (fadeOut > 0) {
                const foStartWhen = when + (fadeOutStart - elapsed);
                clipGainNode.gain.setValueAtTime(clipGain, foStartWhen);
                clipGainNode.gain.linearRampToValueAtTime(0, endWhen);
              }
            }
          }

          src.connect(clipGainNode);
          clipGainNode.connect(gainNode);
          src.start(when, bufferOffset, playDur);
          activeSources.push({ laneId: lane.id, src, clipGainNode });
        }
      }

      const tick = () => {
        if (!playing || playToken !== token) return;
        const pos = getPlayheadSec();
        onTick?.(pos);
        if (totalDuration > 0 && pos >= totalDuration) {
          stop();
          startOffsetSec = totalDuration;
          onEnd?.();
          return;
        }
        if (typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(tick);
        }
      };

      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(tick);
      } else {
        tickTimer = setInterval(tick, 33);
      }
    };

    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      ctx
        .resume()
        .then(() => {
          scheduleGraph();
        })
        .catch(() => {
          if (playToken === token) {
            stop();
            onEnd?.();
          }
        });
    } else {
      scheduleGraph();
    }
  }

  function updateMixer(project) {
    if (!playing || !ctx) return;
    activeProject = project;
    if (!scheduled) return;
    const now = ctx.currentTime;
    const lanes = project?.lanes || [];
    const liveIds = new Set(lanes.map(l => l.id));

    // Mute, disconnect, and prune any lanes removed while playback is live
    for (const [laneId, nodes] of laneNodes.entries()) {
      if (!liveIds.has(laneId)) {
        try { setParamSmooth(nodes.gainNode.gain, 0, now); } catch { /* ignore */ }
        try { nodes.gainNode.disconnect(); } catch { /* ignore */ }
        try { nodes.pannerNode?.disconnect(); } catch { /* ignore */ }
        laneNodes.delete(laneId);
      }
    }

    if (activeSources.length) {
      const surviving = [];
      for (const item of activeSources) {
        if (item.laneId && !liveIds.has(item.laneId)) {
          try { item.src.stop(); } catch { /* already stopped */ }
          try { item.src.disconnect(); } catch { /* ignore */ }
          try { item.clipGainNode.disconnect(); } catch { /* ignore */ }
        } else {
          surviving.push(item);
        }
      }
      activeSources = surviving;
    }

    const anySolo = lanes.some(l => l.solo);

    if (masterGain) {
      const mVol = clamp(finiteOr(project?.masterVolume, 1.0), 0, 2.0);
      setParamSmooth(masterGain.gain, mVol, now);
    }

    for (const lane of lanes) {
      applyLaneState(lane, anySolo, now);
    }
  }

  function getPlayheadSec() {
    if (!playing || !scheduled || !ctx) return startOffsetSec;
    const elapsed = Math.max(0, ctx.currentTime - startCtxTime);
    const pos = startOffsetSec + elapsed;
    return totalDuration > 0 ? Math.min(totalDuration, pos) : pos;
  }

  function isPlaying() {
    return playing;
  }

  function dispose() {
    stop();
    if (ctx && typeof ctx.close === 'function') {
      ctx.close().catch(() => {});
    }
    ctx = null;
    bufferCache = new WeakMap();
  }

  return {
    play,
    stop,
    updateMixer,
    getPlayheadSec,
    isPlaying,
    dispose,
  };
}
