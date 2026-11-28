// ArrangerPanel.jsx — Horizontal Multi-Track DAW Arranger & 4-Stem Splitter — Spectral DSP offline,
// ComfyUI neural when available — for Novaura Sovereign Music Studio.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Pause,
  Square,
  Mic,
  Undo2,
  Redo2,
  Scissors,
  Plus,
  Download,
  Save,
  Upload,
  Sparkles,
  Sliders,
  Trash2,
  Copy,
  Layers,
  Volume2,
  Activity,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Radio,
  X,
} from 'lucide-react';
import {
  STEM_IDS,
  STEM_META,
  detectStemBackends,
  separateAudioStems,
} from '../../../services/music/stemSeparator.js';
import {
  createDawProject,
  createUndoHistory,
  snapTimeToGrid,
  addLane,
  removeLane,
  updateLane,
  addClipToLane,
  moveClip,
  trimClip,
  updateClip,
  splitClipAtPlayhead,
  duplicateClip,
  removeClip,
  loadStemsIntoProject,
  projectAudioEndSec,
  projectDurationSec,
  renderProjectMixdown,
  createDawTransport,
} from '../../../services/music/dawArranger.js';
import { decodeAudio, wavBlob, durationOf } from '../../../services/music/audioTools.js';
import { getBlob, saveAudioFile } from '../../../services/music/musicStudio.js';
import { fmtTime } from './shared.jsx';

const SNAP_OPTIONS = [
  { id: 'off', label: 'Off' },
  { id: 'quarter', label: '1/4 Beat' },
  { id: 'beat', label: '1 Beat' },
  { id: 'bar', label: '1 Bar' },
];

function getSnapConfig(snapMode, beatsPerBar = 4) {
  if (snapMode === 'off') return { snapEnabled: false, divisions: 1 };
  if (snapMode === 'quarter') return { snapEnabled: true, divisions: 4 };
  if (snapMode === 'beat') return { snapEnabled: true, divisions: 1 };
  if (snapMode === 'bar') return { snapEnabled: true, divisions: 1 / Math.max(1, beatsPerBar) };
  return { snapEnabled: true, divisions: 4 };
}

function getLaneTestKey(lane) {
  return lane.role && lane.role !== 'custom' ? lane.role : lane.id;
}

function formatDb(linear) {
  if (!(linear > 0.0001)) return '-∞ dB';
  const db = 20 * Math.log10(linear);
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

function formatPan(pan) {
  if (Math.abs(pan) < 0.03) return 'C';
  return pan < 0 ? `L${Math.round(Math.abs(pan) * 100)}` : `R${Math.round(pan * 100)}`;
}

function sliceAudioForClip(clip) {
  const audio = clip?.audio;
  if (!audio?.channels?.[0]?.length || !Number.isFinite(audio.sampleRate) || audio.sampleRate <= 0) {
    return null;
  }
  const sr = audio.sampleRate;
  const srcLen = Math.min(...audio.channels.map(ch => ch.length));
  if (srcLen <= 0) return null;
  const startIdx = Math.max(0, Math.min(srcLen - 1, Math.floor((Number(clip.trimStartSec) || 0) * sr)));
  const rawDur = clip.durationSec !== undefined && Number.isFinite(Number(clip.durationSec))
    ? Number(clip.durationSec)
    : durationOf(audio);
  const reqSamples = Math.max(1, Math.round(rawDur * sr));
  const endIdx = Math.min(srcLen, startIdx + reqSamples);
  const outLen = endIdx - startIdx;
  if (outLen <= 0) return null;

  const rawGain = Number(clip.gain);
  const clipGain = Math.max(0, Math.min(2, Number.isFinite(rawGain) ? rawGain : 1.0));
  let fadeInSamples = Math.min(outLen, Math.max(0, Math.floor((Number(clip.fadeInSec) || 0) * sr)));
  let fadeOutSamples = Math.min(outLen, Math.max(0, Math.floor((Number(clip.fadeOutSec) || 0) * sr)));
  if (fadeInSamples + fadeOutSamples > outLen && fadeInSamples + fadeOutSamples > 0) {
    const scale = outLen / (fadeInSamples + fadeOutSamples);
    fadeInSamples = Math.floor(fadeInSamples * scale);
    fadeOutSamples = Math.floor(fadeOutSamples * scale);
  }

  const channels = audio.channels.map((ch) => {
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      let env = clipGain;
      if (fadeInSamples > 0 && i < fadeInSamples) {
        env *= i / fadeInSamples;
      } else if (fadeOutSamples > 0 && i >= outLen - fadeOutSamples) {
        env *= (outLen - 1 - i) / fadeOutSamples;
      }
      const raw = ch[startIdx + i];
      const sample = Number.isFinite(raw) ? raw : 0;
      out[i] = Math.max(-1, Math.min(1, sample * env));
    }
    return out;
  });

  return { sampleRate: sr, channels };
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function ClipWaveformSvg({ clip, widthPx }) {
  const peaks = clip.peaks;
  const bars = useMemo(() => {
    if (!peaks || !peaks.length) return [];
    const rawDur = clip.audio?.channels?.[0]?.length
      ? durationOf(clip.audio)
      : Math.max(0.05, (clip.trimStartSec || 0) + (clip.durationSec || 0));
    const startRatio = Math.max(0, Math.min(1, (clip.trimStartSec || 0) / Math.max(0.05, rawDur)));
    const endRatio = Math.max(startRatio + 0.01, Math.min(1, ((clip.trimStartSec || 0) + (clip.durationSec || 0)) / Math.max(0.05, rawDur)));
    const idxStart = Math.floor(startRatio * peaks.length);
    const idxEnd = Math.max(idxStart + 1, Math.ceil(endRatio * peaks.length));
    const slice = peaks.subarray(idxStart, idxEnd);

    const targetBars = Math.max(12, Math.min(120, Math.floor(widthPx / 3)));
    const out = [];
    for (let i = 0; i < targetBars; i++) {
      const a = Math.floor((i / targetBars) * slice.length);
      const b = Math.max(a + 1, Math.floor(((i + 1) / targetBars) * slice.length));
      let m = 0;
      for (let j = a; j < b && j < slice.length; j++) {
        if (slice[j] > m) m = slice[j];
      }
      out.push(m);
    }
    return out;
  }, [peaks, clip.audio, clip.trimStartSec, clip.durationSec, widthPx]);

  if (!bars.length) return null;

  return (
    <svg
      viewBox={`0 0 ${bars.length} 40`}
      preserveAspectRatio="none"
      className="w-full h-full pointer-events-none select-none"
      aria-hidden="true"
    >
      {bars.map((amp, i) => {
        const h = Math.max(2, Math.min(38, amp * 36));
        const y = (40 - h) / 2;
        return (
          <rect
            key={i}
            x={i + 0.15}
            y={y}
            width={0.7}
            height={h}
            rx={0.2}
            fill={clip.color || '#22d3ee'}
            fillOpacity={0.85}
          />
        );
      })}
    </svg>
  );
}

export default function ArrangerPanel({
  isActive = true,
  tracks = [],
  initialTrack = null,
  onInitialConsumed,
  onSavedTrack,
}) {
  // Core DAW project + undo/redo history
  const [project, setProject] = useState(() =>
    createDawProject({ title: 'Sovereign Arrangement', bpm: 120, beatsPerBar: 4 })
  );
  const projectRef = useRef(project);
  useEffect(() => {
    projectRef.current = project;
  }, [project]);

  const historyRef = useRef(null);
  const getHistory = useCallback(() => {
    if (!historyRef.current) {
      historyRef.current = createUndoHistory(projectRef.current, 40);
    }
    return historyRef.current;
  }, []);
  const [historyMeta, setHistoryMeta] = useState({ canUndo: false, canRedo: false });

  const syncHistoryMeta = useCallback(() => {
    const hist = getHistory();
    setHistoryMeta({
      canUndo: hist.canUndo(),
      canRedo: hist.canRedo(),
    });
  }, [getHistory]);

  const commitProject = useCallback((nextProject) => {
    const pushed = getHistory().push(nextProject);
    projectRef.current = pushed;
    setProject(pushed);
    syncHistoryMeta();
    return pushed;
  }, [getHistory, syncHistoryMeta]);

  // Transport & timeline state
  const transportRef = useRef(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playheadSec, setPlayheadSec] = useState(0);
  const playheadRef = useRef(0);
  useEffect(() => {
    playheadRef.current = playheadSec;
  }, [playheadSec]);

  const [bpmInput, setBpmInput] = useState('120');
  const [snapMode, setSnapMode] = useState('quarter');
  const snapModeRef = useRef(snapMode);
  useEffect(() => {
    snapModeRef.current = snapMode;
  }, [snapMode]);

  const [pxPerSec, setPxPerSec] = useState(70);
  const [selectedClip, setSelectedClip] = useState(null); // { laneId, clipId }
  const [selectedLaneId, setSelectedLaneId] = useState(() => project.lanes[0]?.id || '');

  // Source audio & 4-stem separation state
  const [selectedTrackId, setSelectedTrackId] = useState('');
  const [sourceBlob, setSourceBlob] = useState(null);
  const [sourceAudio, setSourceAudio] = useState(null);
  const [sourceTitle, setSourceTitle] = useState('');
  const [stemEngine, setStemEngine] = useState('auto');
  const [backendInfo, setBackendInfo] = useState({
    comfyAvailable: false,
    comfyNodeClass: null,
    offlineEngine: 'spectral_hpss',
    offlineLabel: 'Offline Spectral DSP (STFT/HPSS)',
  });
  const [separating, setSeparating] = useState(false);
  const [stemProgress, setStemProgress] = useState({ stage: '', pct: 0 });
  const [lastStemResult, setLastStemResult] = useState(null);
  const [savingStems, setSavingStems] = useState(false);
  const [savedStemsSplitId, setSavedStemsSplitId] = useState('');
  const stemAbortRef = useRef(null);

  // Incoming track banner when timeline already contains clips
  const [incomingTrackPrompt, setIncomingTrackPrompt] = useState(null); // { title }

  // Live Microphone overdub state
  const [isRecording, setIsRecording] = useState(false);
  const [recordSec, setRecordSec] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [clickTrackOn, setClickTrackOn] = useState(true);
  const mountedRef = useRef(true);
  const startingRecRef = useRef(false);
  const mediaRecRef = useRef(null);
  const recChunksRef = useRef([]);
  const recStreamRef = useRef(null);
  const recTimerRef = useRef(null);
  const recMetroRef = useRef(null);
  const meterRafRef = useRef(null);
  const recCtxRef = useRef(null);
  const recTargetLaneIdRef = useRef('');
  const recStartSecRef = useRef(0);

  // Master bounce / mixdown state
  const [masterDspOn, setMasterDspOn] = useState(true);
  const [mixdownResult, setMixdownResult] = useState(null);
  const [mixdownUrl, setMixdownUrl] = useState('');
  const mixdownUrlRef = useRef('');
  const [bouncing, setBouncing] = useState(false);
  const [savingMixdown, setSavingMixdown] = useState(false);
  const [savedMixdownId, setSavedMixdownId] = useState('');

  // Status / error banner
  const [notice, setNotice] = useState(null); // { kind: 'info'|'good'|'warn'|'error', text: string }
  const fileInputRef = useRef(null);
  const timelineScrollRef = useRef(null);
  const rulerRef = useRef(null);
  const dragCleanupRef = useRef(null);
  const sliderDirtyRef = useRef(false);
  const sliderWindowCleanupRef = useRef(null);

  const showNotice = useCallback((text, kind = 'info') => {
    setNotice({ kind, text });
  }, []);

  // Initialize transport, global pause listener & probe stem backends on mount
  useEffect(() => {
    mountedRef.current = true;
    const transport = createDawTransport();
    transportRef.current = transport;

    detectStemBackends()
      .then((info) => {
        if (mountedRef.current && info) setBackendInfo(info);
      })
      .catch(() => {});

    const onExternalPause = () => {
      if (transport.isPlaying()) {
        const pos = transport.getPlayheadSec();
        transport.stop();
        if (mountedRef.current) {
          setPlayheadSec(pos);
          setIsPlaying(false);
        }
      }
    };
    window.addEventListener('novaura:daw_pause', onExternalPause);

    return () => {
      mountedRef.current = false;
      window.removeEventListener('novaura:daw_pause', onExternalPause);
      stemAbortRef.current?.abort();
      stemAbortRef.current = null;
      dragCleanupRef.current?.();
      sliderWindowCleanupRef.current?.();
      clearInterval(recTimerRef.current);
      clearInterval(recMetroRef.current);
      cancelAnimationFrame(meterRafRef.current);
      if (mediaRecRef.current) {
        mediaRecRef.current.ondataavailable = null;
        mediaRecRef.current.onstop = null;
        mediaRecRef.current.onerror = null;
        if (mediaRecRef.current.state !== 'inactive') {
          try { mediaRecRef.current.stop(); } catch { /* ignore */ }
        }
        mediaRecRef.current = null;
      }
      recStreamRef.current?.getTracks().forEach(t => t.stop());
      recStreamRef.current = null;
      recCtxRef.current?.close?.().catch(() => {});
      recCtxRef.current = null;
      transport.dispose();
      if (mixdownUrlRef.current) {
        URL.revokeObjectURL(mixdownUrlRef.current);
        mixdownUrlRef.current = '';
      }
    };
  }, []);

  // Pause DAW playback cleanly when leaving the DAW tab (keeping 100% of project state intact)
  useEffect(() => {
    if (!isActive && transportRef.current?.isPlaying()) {
      const pos = transportRef.current.getPlayheadSec();
      transportRef.current.stop();
      setPlayheadSec(pos);
      setIsPlaying(false);
    }
  }, [isActive]);

  // Load source audio helper
  const loadSourceFromBlob = useCallback(async (blob, title, trackId = '', bpmHint = null, { fromLibrarySend = false } = {}) => {
    if (!blob) return null;
    try {
      const decoded = await decodeAudio(blob);
      if (!mountedRef.current) return null;
      const cleanTitle = title || 'Audio Track';
      setSourceBlob(blob);
      setSourceAudio(decoded);
      setSourceTitle(cleanTitle);
      setSelectedTrackId(trackId || '');
      // Clear stale stems from any previous source track to prevent cross-track mislabeling
      setLastStemResult(null);
      setSavedStemsSplitId('');

      const cur = projectRef.current;
      const hasAnyClips = cur.lanes.some(l => l.clips.length > 0);
      if (bpmHint && Number.isFinite(Number(bpmHint))) {
        const clamped = Math.max(50, Math.min(220, Math.round(Number(bpmHint))));
        if (!hasAnyClips && cur.bpm !== clamped) {
          setBpmInput(String(clamped));
          commitProject({ ...cur, bpm: clamped, updatedAt: Date.now() });
        } else {
          setBpmInput(String(cur.bpm));
        }
      } else {
        setBpmInput(String(cur.bpm));
      }

      if (fromLibrarySend && hasAnyClips) {
        setIncomingTrackPrompt({ title: cleanTitle });
        showNotice(`Loaded "${cleanTitle}" into Source slot — existing arrangement preserved. Choose Append or Replace below.`, 'info');
      } else {
        setIncomingTrackPrompt(null);
        showNotice(`Loaded "${cleanTitle}" (${fmtTime(durationOf(decoded))}) — ready for 4-Stem Separation or Timeline Drop.`, 'good');
      }
      return decoded;
    } catch (err) {
      if (mountedRef.current) {
        showNotice(err?.message || 'Failed to decode source audio.', 'error');
      }
      return null;
    }
  }, [commitProject, showNotice]);

  // Consume initialTrack from Music Studio Library ("Send to DAW / Stem Split")
  useEffect(() => {
    if (!initialTrack?.audioBlobId) return undefined;
    let cancelled = false;
    getBlob(initialTrack.audioBlobId)
      .then((blob) => {
        if (cancelled || !blob) return;
        loadSourceFromBlob(blob, initialTrack.title, initialTrack.id, initialTrack.spec?.bpm, {
          fromLibrarySend: true,
        });
        onInitialConsumed?.();
      })
      .catch((err) => {
        if (!cancelled) showNotice(err?.message || 'Could not load selected track audio.', 'error');
      });
    return () => { cancelled = true; };
  }, [initialTrack, loadSourceFromBlob, onInitialConsumed, showNotice]);

  // Transport controls
  const startPlaybackAt = useCallback((fromSec) => {
    const transport = transportRef.current;
    if (!transport) return;
    const proj = projectRef.current;
    const actualEnd = projectAudioEndSec(proj);
    if (actualEnd <= 0) {
      showNotice('Add a track or separate stems onto the timeline before playing.', 'info');
      return;
    }
    const startSec = fromSec >= Math.max(0, actualEnd - 0.02) ? 0 : Math.max(0, fromSec);
    try {
      window.dispatchEvent(new CustomEvent('novaura:music_pause_player'));
      setPlayheadSec(startSec);
      transport.play(proj, startSec, {
        onTick: (pos) => {
          if (mountedRef.current) setPlayheadSec(pos);
        },
        onEnd: () => {
          if (mountedRef.current) setIsPlaying(false);
        },
      });
      setIsPlaying(true);
    } catch (err) {
      setIsPlaying(false);
      showNotice(err?.message || 'Audio playback failed.', 'error');
    }
  }, [showNotice]);

  // Hot-resync live playback whenever structural/clip edits or Undo/Redo happen while playing
  const resyncTransportIfPlaying = useCallback((nextProject) => {
    const transport = transportRef.current;
    if (!transport?.isPlaying()) return;
    const pos = transport.getPlayheadSec();
    const endSec = projectAudioEndSec(nextProject);
    if (endSec <= 0 || pos >= endSec) {
      transport.stop();
      setIsPlaying(false);
      setPlayheadSec(Math.min(pos, endSec));
      return;
    }
    try {
      transport.play(nextProject, pos, {
        onTick: (p) => {
          if (mountedRef.current) setPlayheadSec(p);
        },
        onEnd: () => {
          if (mountedRef.current) setIsPlaying(false);
        },
      });
    } catch {
      setIsPlaying(false);
    }
  }, []);

  const commitSliderIfDirty = useCallback((resyncLive = false) => {
    if (!sliderDirtyRef.current) return;
    sliderDirtyRef.current = false;
    const cur = projectRef.current;
    if (cur !== getHistory().current()) {
      commitProject(cur);
      if (resyncLive) resyncTransportIfPlaying(cur);
    }
  }, [commitProject, getHistory, resyncTransportIfPlaying]);

  const handleSliderPointerDown = useCallback((resyncLive = false) => {
    sliderWindowCleanupRef.current?.();
    const onDone = () => {
      window.removeEventListener('pointerup', onDone);
      window.removeEventListener('pointercancel', onDone);
      sliderWindowCleanupRef.current = null;
      commitSliderIfDirty(resyncLive);
    };
    window.addEventListener('pointerup', onDone);
    window.addEventListener('pointercancel', onDone);
    sliderWindowCleanupRef.current = () => {
      window.removeEventListener('pointerup', onDone);
      window.removeEventListener('pointercancel', onDone);
    };
  }, [commitSliderIfDirty]);

  const handleTogglePlay = () => {
    const transport = transportRef.current;
    if (!transport) return;
    if (isPlaying) {
      const pos = transport.getPlayheadSec();
      transport.stop();
      setPlayheadSec(pos);
      setIsPlaying(false);
      return;
    }
    const hasAudio = projectRef.current.lanes.some(l => l.clips.some(c => c.audio?.channels?.[0]?.length));
    if (!hasAudio) {
      showNotice('Add a track or separate stems onto the timeline before playing.', 'info');
      return;
    }
    startPlaybackAt(playheadRef.current);
  };

  const handleStop = () => {
    transportRef.current?.stop();
    setIsPlaying(false);
    setPlayheadSec(0);
  };

  // Undo / Redo
  const handleUndo = () => {
    const prev = getHistory().undo();
    projectRef.current = prev;
    setProject(prev);
    setBpmInput(String(prev.bpm));
    syncHistoryMeta();
    if (transportRef.current?.isPlaying()) {
      resyncTransportIfPlaying(prev);
    }
  };

  const handleRedo = () => {
    const next = getHistory().redo();
    projectRef.current = next;
    setProject(next);
    setBpmInput(String(next.bpm));
    syncHistoryMeta();
    if (transportRef.current?.isPlaying()) {
      resyncTransportIfPlaying(next);
    }
  };

  // BPM change
  const commitBpm = (raw) => {
    const cur = projectRef.current;
    const num = Math.max(50, Math.min(220, Math.round(Number(raw) || cur.bpm || 120)));
    setBpmInput(String(num));
    if (num !== cur.bpm) {
      commitProject({ ...cur, bpm: num, updatedAt: Date.now() });
    }
  };

  // Source Track Selection & Upload
  const handleSourceSelect = async (trackId) => {
    setSelectedTrackId(trackId);
    if (!trackId) return;
    const trk = tracks.find(t => t.id === trackId);
    if (!trk?.audioBlobId) {
      showNotice('Selected library track has no audio data.', 'error');
      return;
    }
    const blob = await getBlob(trk.audioBlobId).catch(() => null);
    if (!mountedRef.current) return;
    if (!blob) {
      showNotice('Audio blob not found in library storage.', 'error');
      return;
    }
    await loadSourceFromBlob(blob, trk.title, trk.id, trk.spec?.bpm);
  };

  const handleFileUpload = async (file) => {
    if (!file) return;
    const cleanTitle = file.name.replace(/\.[^.]+$/, '') || 'Uploaded Track';
    await loadSourceFromBlob(file, cleanTitle, '');
  };

  // Add raw source track directly to first empty or selected lane
  const handleAddSourceToLane = async ({ appendAtEnd = false } = {}) => {
    if (!sourceAudio && !sourceBlob) {
      showNotice('Pick a library track or upload an audio file first.', 'info');
      return;
    }
    let audio = sourceAudio;
    if (!audio && sourceBlob) {
      try {
        audio = await decodeAudio(sourceBlob);
        if (!mountedRef.current) return;
        setSourceAudio(audio);
      } catch (err) {
        if (mountedRef.current) showNotice(err?.message || 'Could not decode audio.', 'error');
        return;
      }
    }
    const curProj = projectRef.current;
    const targetLane =
      curProj.lanes.find(l => l.clips.length === 0 && l.id === selectedLaneId) ||
      curProj.lanes.find(l => l.clips.length === 0) ||
      curProj.lanes.find(l => l.id === selectedLaneId) ||
      curProj.lanes[0];
    if (!targetLane) return;

    const snapCfg = getSnapConfig(snapModeRef.current, curProj.beatsPerBar);
    const baseSec = appendAtEnd ? projectAudioEndSec(curProj) : playheadRef.current;
    const insertAt = snapTimeToGrid(baseSec, curProj.bpm, snapCfg);
    const next = addClipToLane(curProj, targetLane.id, {
      name: sourceTitle || 'Audio Track',
      trackId: selectedTrackId || '',
      startSec: insertAt,
      audio,
      color: targetLane.color,
    });
    commitProject(next);
    resyncTransportIfPlaying(next);
    setIncomingTrackPrompt(null);
    const updatedLane = next.lanes.find(l => l.id === targetLane.id);
    const newClip = updatedLane?.clips[updatedLane.clips.length - 1];
    if (newClip) setSelectedClip({ laneId: targetLane.id, clipId: newClip.id });
    showNotice(`Added "${sourceTitle || 'Audio Track'}" to ${targetLane.name} at ${fmtTime(insertAt)}.`, 'good');
  };

  const handleClearTimelineFresh = () => {
    const cur = projectRef.current;
    const cleared = {
      ...cur,
      lanes: cur.lanes.map(l => ({ ...l, clips: [] })),
      updatedAt: Date.now(),
    };
    commitProject(cleared);
    resyncTransportIfPlaying(cleared);
    setSelectedClip(null);
    setIncomingTrackPrompt(null);
    showNotice('Timeline cleared (Undo available) — ready for new arrangement.', 'info');
  };

  // 4-Stem Separation (cancellable via AbortController, safe against stale closures)
  const handleCancelSplit = () => {
    stemAbortRef.current?.abort();
  };

  const handleSplitStems = async ({ replaceExisting = false } = {}) => {
    if (separating) return;
    if (!sourceBlob && !sourceAudio) {
      showNotice('Select a library track or upload audio before splitting into 4 stems.', 'info');
      return;
    }

    const controller = new AbortController();
    stemAbortRef.current = controller;
    const runTitle = sourceTitle || 'Track';
    const runTrackId = selectedTrackId || '';
    const runEngine = stemEngine;

    setSeparating(true);
    setStemProgress({ stage: 'decoding', pct: 2 });
    try {
      const audio = sourceAudio || (await decodeAudio(sourceBlob));
      if (!mountedRef.current || controller.signal.aborted) return;
      if (!sourceAudio) setSourceAudio(audio);

      const res = await separateAudioStems(audio, {
        engine: runEngine,
        signal: controller.signal,
        onProgress: (p) => {
          if (mountedRef.current && !controller.signal.aborted) {
            setStemProgress({ stage: p.stage || 'processing', pct: p.pct ?? 0 });
          }
        },
      });
      if (!mountedRef.current || controller.signal.aborted) return;

      const splitId = `split_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setLastStemResult({
        ...res,
        sourceTitle: runTitle,
        sourceTrackId: runTrackId,
        splitId,
      });
      setSavedStemsSplitId('');
      setIncomingTrackPrompt(null);

      // Always read latest projectRef.current after async separation
      let baseProj = projectRef.current;
      let startAt = 0;
      const hasExistingClips = baseProj.lanes.some(l => l.clips.length > 0);
      if (hasExistingClips) {
        if (replaceExisting) {
          baseProj = {
            ...baseProj,
            lanes: baseProj.lanes.map(l => ({ ...l, clips: [] })),
            updatedAt: Date.now(),
          };
          startAt = 0;
        } else {
          const snapCfg = getSnapConfig(snapModeRef.current, baseProj.beatsPerBar);
          startAt = snapTimeToGrid(projectAudioEndSec(baseProj), baseProj.bpm, snapCfg);
        }
      }

      const next = loadStemsIntoProject(baseProj, res, {
        sourceTitle: runTitle,
        startSec: startAt,
      });
      commitProject(next);
      resyncTransportIfPlaying(next);

      if (res.fallbackReason) {
        showNotice(
          `ComfyUI stem engine failed (${res.fallbackReason}) — fell back to ${res.engineLabel} (Recon Sum ${res.qualityMetrics.reconstructionErrorDb} dB).`,
          'warn'
        );
      } else {
        showNotice(
          `4 Stems separated via ${res.engineLabel} (Recon Sum ${res.qualityMetrics.reconstructionErrorDb} dB)${startAt > 0 ? ` — appended at ${fmtTime(startAt)}` : ''}.`,
          'good'
        );
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        showNotice('4-Stem separation cancelled.', 'info');
      } else {
        showNotice(err?.message || 'Stem separation failed.', 'error');
      }
    } finally {
      if (stemAbortRef.current === controller) {
        stemAbortRef.current = null;
      }
      if (mountedRef.current) {
        setSeparating(false);
      }
    }
  };

  const handleSaveAllFourStems = async () => {
    if (!lastStemResult?.stems || savingStems) return;
    if (lastStemResult.splitId && savedStemsSplitId === lastStemResult.splitId) return;
    setSavingStems(true);
    try {
      const baseTitle = lastStemResult.sourceTitle || sourceTitle || 'Track';
      const bpm = projectRef.current.bpm;
      for (const stemId of STEM_IDS) {
        const stemAudio = lastStemResult.stems[stemId];
        if (!stemAudio?.channels?.[0]?.length) continue;
        const blob = wavBlob(stemAudio);
        await saveAudioFile(blob, {
          title: `${baseTitle} (${STEM_META[stemId].label} Stem)`,
          spec: { bpm, genre: 'Stem' },
        });
      }
      if (mountedRef.current) {
        setSavedStemsSplitId(lastStemResult.splitId || 'saved');
      }
      onSavedTrack?.();
      if (mountedRef.current) {
        showNotice(`Saved all 4 stems for "${baseTitle}" to Music Studio Library!`, 'good');
      }
    } catch (err) {
      if (mountedRef.current) {
        showNotice(err?.message || 'Failed to save stems to library.', 'error');
      }
    } finally {
      if (mountedRef.current) setSavingStems(false);
    }
  };

  // Live Vocal Overdub Recording onto Armed Lane
  const stopRecording = useCallback(() => {
    clearInterval(recTimerRef.current);
    clearInterval(recMetroRef.current);
    cancelAnimationFrame(meterRafRef.current);
    if (mountedRef.current) {
      setMicLevel(0);
      setIsRecording(false);
    }
    if (mediaRecRef.current && mediaRecRef.current.state !== 'inactive') {
      try { mediaRecRef.current.stop(); } catch { /* ignore */ }
    }
    recStreamRef.current?.getTracks().forEach(t => t.stop());
    recStreamRef.current = null;
    recCtxRef.current?.close?.().catch(() => {});
    recCtxRef.current = null;
  }, []);

  const startRecording = async () => {
    if (startingRecRef.current || isRecording) return;
    startingRecRef.current = true;
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        throw new Error('Microphone recording is unavailable in this browser/environment.');
      }

      window.dispatchEvent(new CustomEvent('novaura:music_pause_player'));

      // Ensure an armed lane exists (auto-arm Vocals or first lane if none armed)
      let armedLane = projectRef.current.lanes.find(l => l.armed);
      if (!armedLane) {
        armedLane = projectRef.current.lanes.find(l => l.role === 'vocals') || projectRef.current.lanes[0];
        if (armedLane) {
          const armedProj = updateLane(projectRef.current, armedLane.id, { armed: true });
          commitProject(armedProj);
        }
      }
      if (!armedLane) throw new Error('Create a lane before recording.');

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      if (!mountedRef.current) {
        stream.getTracks().forEach(t => t.stop());
        return;
      }

      recStreamRef.current = stream;
      recTargetLaneIdRef.current = armedLane.id;
      recStartSecRef.current = playheadRef.current;

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        recCtxRef.current = ctx;
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        const tickMeter = () => {
          if (!mountedRef.current || !recCtxRef.current || recCtxRef.current.state === 'closed') return;
          analyser.getByteTimeDomainData(data);
          let peak = 0;
          for (let i = 0; i < data.length; i++) {
            peak = Math.max(peak, Math.abs(data[i] - 128) / 128);
          }
          setMicLevel(Math.min(1, peak * 1.8));
          meterRafRef.current = requestAnimationFrame(tickMeter);
        };
        tickMeter();

        if (clickTrackOn) {
          const beatMs = Math.max(250, Math.round(60000 / Math.max(50, Math.min(220, projectRef.current.bpm || 120))));
          let beat = 0;
          const bpb = projectRef.current.beatsPerBar || 4;
          const click = () => {
            if (!mountedRef.current || !recCtxRef.current || recCtxRef.current.state === 'closed') return;
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.frequency.value = beat % bpb === 0 ? 1100 : 760;
            gain.gain.setValueAtTime(0.14, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.04);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            osc.stop(ctx.currentTime + 0.05);
            beat++;
          };
          click();
          recMetroRef.current = setInterval(click, beatMs);
        }
      }

      recChunksRef.current = [];
      const mr = new MediaRecorder(stream);
      mediaRecRef.current = mr;
      mr.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) recChunksRef.current.push(e.data);
      };
      mr.onerror = (ev) => {
        stopRecording();
        if (mountedRef.current) {
          showNotice(ev?.error?.message || 'Microphone recording encountered an error.', 'error');
        }
      };
      mr.onstop = async () => {
        if (!mountedRef.current) return;
        try {
          const blob = new Blob(recChunksRef.current, { type: mr.mimeType || 'audio/webm' });
          if (!blob.size) return;
          const audio = await decodeAudio(blob);
          if (!mountedRef.current) return;
          const laneId = recTargetLaneIdRef.current;
          const latestProj = projectRef.current;
          const lane = latestProj.lanes.find(l => l.id === laneId) || latestProj.lanes[0];
          if (!lane) return;
          const snapCfg = getSnapConfig(snapModeRef.current, latestProj.beatsPerBar);
          const takeStart = snapTimeToGrid(recStartSecRef.current, latestProj.bpm, snapCfg);
          const next = addClipToLane(latestProj, lane.id, {
            name: `Vocal Take ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`,
            startSec: takeStart,
            audio,
            color: lane.color,
          });
          commitProject(next);
          resyncTransportIfPlaying(next);
          showNotice(`Captured vocal overdub onto "${lane.name}" at ${fmtTime(takeStart)}.`, 'good');
        } catch (err) {
          if (mountedRef.current) {
            showNotice(err?.message || 'Could not decode recorded vocal take.', 'error');
          }
        }
      };

      mr.start();
      setRecordSec(0);
      setIsRecording(true);
      recTimerRef.current = setInterval(() => setRecordSec(s => s + 1), 1000);
    } catch (err) {
      stopRecording();
      if (mountedRef.current) {
        showNotice(err?.message || 'Microphone access denied or unavailable.', 'error');
      }
    } finally {
      startingRecRef.current = false;
    }
  };

  // Lane Mixer Updates (real-time transport mixing)
  const handleLaneMixerChange = (laneId, patch, pushUndo = false) => {
    const next = updateLane(projectRef.current, laneId, patch);
    if (pushUndo) {
      commitProject(next);
    } else {
      sliderDirtyRef.current = true;
      projectRef.current = next;
      setProject(next);
    }
    transportRef.current?.updateMixer(next);
  };

  const handleAddLane = () => {
    const cur = projectRef.current;
    const next = addLane(cur, {
      name: `Track ${cur.lanes.length + 1}`,
      role: 'custom',
    });
    commitProject(next);
    const added = next.lanes[next.lanes.length - 1];
    if (added) setSelectedLaneId(added.id);
  };

  const handleRemoveLane = (laneId) => {
    const cur = projectRef.current;
    if (cur.lanes.length <= 1) return;
    const next = removeLane(cur, laneId);
    commitProject(next);
    if (selectedClip?.laneId === laneId) setSelectedClip(null);
    if (selectedLaneId === laneId) setSelectedLaneId(next.lanes[0]?.id || '');
    transportRef.current?.updateMixer(next);
    resyncTransportIfPlaying(next);
  };

  // Clip Actions
  const selectedClipObj = useMemo(() => {
    if (!selectedClip) return null;
    const lane = project.lanes.find(l => l.id === selectedClip.laneId);
    const clip = lane?.clips.find(c => c.id === selectedClip.clipId);
    return lane && clip ? { lane, clip } : null;
  }, [project, selectedClip]);

  const canSplitSelected = Boolean(
    selectedClipObj &&
    playheadSec > selectedClipObj.clip.startSec + 0.05 &&
    playheadSec < selectedClipObj.clip.startSec + selectedClipObj.clip.durationSec - 0.05
  );

  const handleSplitSelected = () => {
    if (!selectedClipObj) return;
    const cur = projectRef.current;
    const next = splitClipAtPlayhead(cur, selectedClipObj.lane.id, selectedClipObj.clip.id, playheadRef.current);
    if (next === cur) {
      showNotice('Move the playhead inside the selected clip to split it.', 'info');
      return;
    }
    commitProject(next);
    resyncTransportIfPlaying(next);
  };

  const handleDuplicateSelected = () => {
    if (!selectedClipObj) return;
    const next = duplicateClip(projectRef.current, selectedClipObj.lane.id, selectedClipObj.clip.id);
    commitProject(next);
    resyncTransportIfPlaying(next);
  };

  const handleDeleteSelected = () => {
    if (!selectedClipObj) return;
    const next = removeClip(projectRef.current, selectedClipObj.lane.id, selectedClipObj.clip.id);
    commitProject(next);
    setSelectedClip(null);
    resyncTransportIfPlaying(next);
  };

  const handleSaveSelectedClip = async () => {
    if (!selectedClipObj?.clip) return;
    const sliced = sliceAudioForClip(selectedClipObj.clip);
    if (!sliced) {
      showNotice('Selected clip has no audio samples.', 'error');
      return;
    }
    try {
      const blob = wavBlob(sliced);
      await saveAudioFile(blob, {
        title: selectedClipObj.clip.name,
        spec: { bpm: projectRef.current.bpm, genre: 'Stem' },
      });
      onSavedTrack?.();
      if (mountedRef.current) {
        showNotice(`Saved clip "${selectedClipObj.clip.name}" to Music Studio Library.`, 'good');
      }
    } catch (err) {
      if (mountedRef.current) {
        showNotice(err?.message || 'Failed to save clip to library.', 'error');
      }
    }
  };

  // Ruler scrubbing
  const handleRulerPointerDown = (e) => {
    e.preventDefault();
    const rulerEl = rulerRef.current;
    if (!rulerEl) return;
    dragCleanupRef.current?.();

    const updateFromClientX = (clientX) => {
      const rect = rulerEl.getBoundingClientRect();
      const rawSec = Math.max(0, (clientX - rect.left) / pxPerSec);
      const snapCfg = getSnapConfig(snapModeRef.current, projectRef.current.beatsPerBar);
      const snapped = snapTimeToGrid(rawSec, projectRef.current.bpm, snapCfg);
      setPlayheadSec(snapped);
      return snapped;
    };

    let lastSec = updateFromClientX(e.clientX);
    const wasPlaying = transportRef.current?.isPlaying() || false;

    const onMove = (ev) => {
      lastSec = updateFromClientX(ev.clientX);
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      dragCleanupRef.current = null;
    };
    const onUp = () => {
      cleanup();
      if (wasPlaying) {
        startPlaybackAt(lastSec);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    dragCleanupRef.current = cleanup;
  };

  // Clip horizontal drag to move
  const handleClipPointerDown = (e, lane, clip) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    dragCleanupRef.current?.();
    setSelectedClip({ laneId: lane.id, clipId: clip.id });
    setSelectedLaneId(lane.id);

    const startX = e.clientX;
    const origStart = clip.startSec;
    const snapshotProject = projectRef.current;
    const snapCfg = getSnapConfig(snapModeRef.current, snapshotProject.beatsPerBar);
    let latestProject = snapshotProject;
    let didMove = false;

    const onMove = (ev) => {
      const deltaPx = ev.clientX - startX;
      if (Math.abs(deltaPx) > 2) didMove = true;
      const rawStart = Math.max(0, origStart + deltaPx / pxPerSec);
      const nextStart = snapTimeToGrid(rawStart, snapshotProject.bpm, snapCfg);
      latestProject = moveClip(snapshotProject, {
        fromLaneId: lane.id,
        toLaneId: lane.id,
        clipId: clip.id,
        startSec: nextStart,
      });
      projectRef.current = latestProject;
      setProject(latestProject);
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      dragCleanupRef.current = null;
    };

    const onUp = () => {
      cleanup();
      if (didMove && latestProject !== snapshotProject) {
        commitProject(latestProject);
        resyncTransportIfPlaying(latestProject);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    dragCleanupRef.current = cleanup;
  };

  // Clip left/right 6px non-destructive trim handles
  const handleTrimPointerDown = (e, lane, clip, edge) => {
    e.preventDefault();
    e.stopPropagation();
    dragCleanupRef.current?.();
    setSelectedClip({ laneId: lane.id, clipId: clip.id });

    const startX = e.clientX;
    const origStart = clip.startSec;
    const origTrimStart = clip.trimStartSec;
    const origDuration = clip.durationSec;
    const rawDur = clip.audio?.channels?.[0]?.length
      ? durationOf(clip.audio)
      : origTrimStart + origDuration;
    const minDur = Math.min(0.1, Math.max(0.001, rawDur));
    const snapshotProject = projectRef.current;
    const snapCfg = getSnapConfig(snapModeRef.current, snapshotProject.beatsPerBar);
    let latestProject = snapshotProject;
    let didTrim = false;

    const onMove = (ev) => {
      const deltaPx = ev.clientX - startX;
      if (Math.abs(deltaPx) > 1) didTrim = true;
      const deltaSec = deltaPx / pxPerSec;

      if (edge === 'left') {
        const rightEdge = origStart + origDuration;
        const maxLeftAdvance = -origTrimStart;
        const maxRightTrim = Math.max(0, origDuration - minDur);
        const rawNewStart = Math.max(0, origStart + deltaSec);
        const snappedStart = snapTimeToGrid(rawNewStart, snapshotProject.bpm, snapCfg);
        const clampedDelta = Math.max(
          Math.max(-origStart, maxLeftAdvance),
          Math.min(maxRightTrim, snappedStart - origStart)
        );
        const nextStart = Math.max(0, origStart + clampedDelta);
        const nextTrimStart = Math.max(0, origTrimStart + clampedDelta);
        const nextDuration = Math.max(minDur, rightEdge - nextStart);

        latestProject = trimClip(snapshotProject, lane.id, clip.id, {
          startSec: nextStart,
          trimStartSec: nextTrimStart,
          durationSec: nextDuration,
        });
      } else {
        const maxDur = Math.max(0, rawDur - origTrimStart);
        const effectiveMin = Math.min(minDur, maxDur);
        const rawEnd = Math.max(origStart + effectiveMin, origStart + origDuration + deltaSec);
        const snappedEnd = snapTimeToGrid(rawEnd, snapshotProject.bpm, snapCfg);
        const nextDur = Math.max(effectiveMin, Math.min(maxDur, snappedEnd - origStart));
        latestProject = trimClip(snapshotProject, lane.id, clip.id, {
          durationSec: nextDur,
        });
      }
      projectRef.current = latestProject;
      setProject(latestProject);
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      dragCleanupRef.current = null;
    };

    const onUp = () => {
      cleanup();
      if (didTrim && latestProject !== snapshotProject) {
        commitProject(latestProject);
        resyncTransportIfPlaying(latestProject);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    dragCleanupRef.current = cleanup;
  };

  // Bounce Master WAV Mixdown
  const handleBounceMixdown = () => {
    const curProj = projectRef.current;
    const hasClips = curProj.lanes.some(l => l.clips.some(c => c.audio?.channels?.[0]?.length));
    if (!hasClips) {
      showNotice('Add audio clips or separate stems before bouncing a Master WAV.', 'info');
      return;
    }
    setBouncing(true);
    try {
      const res = renderProjectMixdown(curProj, { applyMasterDsp: masterDspOn });
      const mixId = `mix_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      // Drop raw res.audio Float32Arrays from React state so GC can reclaim PCM memory immediately
      setMixdownResult({
        id: mixId,
        durationSec: res.durationSec,
        peakDb: res.peakDb,
        clipped: res.clipped,
        activeLaneCount: res.activeLaneCount,
        clipCount: res.clipCount,
        blob: res.blob,
      });
      setSavedMixdownId('');
      if (mixdownUrlRef.current) URL.revokeObjectURL(mixdownUrlRef.current);
      const url = URL.createObjectURL(res.blob);
      mixdownUrlRef.current = url;
      setMixdownUrl(url);
      showNotice(
        `Master WAV bounced (${fmtTime(res.durationSec)}, Peak ${res.peakDb} dB${res.clipped ? ', soft-limited' : ''}, ${res.activeLaneCount} active lanes).`,
        res.clipped ? 'warn' : 'good'
      );
    } catch (err) {
      showNotice(err?.message || 'Mixdown bounce failed.', 'error');
    } finally {
      setBouncing(false);
    }
  };

  const handleSaveMixdown = async () => {
    if (!mixdownResult?.blob || savingMixdown) return;
    if (mixdownResult.id && savedMixdownId === mixdownResult.id) return;
    setSavingMixdown(true);
    try {
      const curProj = projectRef.current;
      const title = `${sourceTitle || curProj.title || 'Sovereign Mix'} (Master Bounce)`;
      await saveAudioFile(mixdownResult.blob, {
        title,
        spec: { bpm: curProj.bpm, genre: 'Master Mix' },
      });
      if (mountedRef.current) {
        setSavedMixdownId(mixdownResult.id || 'saved');
      }
      onSavedTrack?.();
      if (mountedRef.current) {
        showNotice(`Saved "${title}" to Music Studio Library!`, 'good');
      }
    } catch (err) {
      if (mountedRef.current) {
        showNotice(err?.message || 'Could not save master WAV to library.', 'error');
      }
    } finally {
      if (mountedRef.current) setSavingMixdown(false);
    }
  };

  const handleDownloadMixdown = () => {
    if (!mixdownResult?.blob) return;
    const safeName = (sourceTitle || projectRef.current.title || 'sovereign-master')
      .replace(/[^\w\- ]+/g, '')
      .trim()
      .replace(/\s+/g, '_');
    triggerBlobDownload(mixdownResult.blob, `${safeName || 'sovereign-master'}.wav`);
  };

  // Timeline geometry & grid lines
  const timelineSec = Math.max(16, Math.ceil(projectDurationSec(project) + 4));
  const timelineWidthPx = Math.max(720, Math.round(timelineSec * pxPerSec));
  const beatSec = 60 / Math.max(50, project.bpm || 120);
  const beatsPerBar = project.beatsPerBar || 4;
  const totalBeats = Math.ceil(timelineSec / beatSec);

  const gridMarkers = useMemo(() => {
    const markers = [];
    for (let b = 0; b <= totalBeats; b++) {
      const sec = b * beatSec;
      const isBar = b % beatsPerBar === 0;
      const barNum = Math.floor(b / beatsPerBar) + 1;
      markers.push({
        beatIdx: b,
        leftPx: sec * pxPerSec,
        isBar,
        barNum,
      });
    }
    return markers;
  }, [totalBeats, beatSec, beatsPerBar, pxPerSec]);

  const currentBarBeat = useMemo(() => {
    const b = Math.floor(playheadSec / beatSec);
    const bar = Math.floor(b / beatsPerBar) + 1;
    const beat = (b % beatsPerBar) + 1;
    return `${bar}.${beat}`;
  }, [playheadSec, beatSec, beatsPerBar]);

  const energyRatios = lastStemResult?.qualityMetrics?.energyRatios || null;
  const reconDb = lastStemResult?.qualityMetrics?.reconstructionErrorDb;
  const usingNeuralStemEngine =
    stemEngine === 'comfy_demucs' || (stemEngine === 'auto' && backendInfo.comfyAvailable);
  const stemsAlreadySaved = Boolean(lastStemResult?.splitId && savedStemsSplitId === lastStemResult.splitId);
  const mixdownAlreadySaved = Boolean(mixdownResult?.id && savedMixdownId === mixdownResult.id);

  return (
    <div className="h-full flex flex-col bg-slate-950 text-slate-100 select-none overflow-hidden">
      {/* 1. TOP STUDIO TRANSPORT & MASTER BAR */}
      <div className="shrink-0 border-b border-white/10 bg-slate-900/90 px-3 py-2 flex flex-wrap items-center gap-2">
        {/* Transport Play / Stop / Record */}
        <div className="flex items-center gap-1.5 bg-black/40 border border-white/10 rounded-lg p-1">
          <button
            type="button"
            data-testid="daw-play-btn"
            onClick={handleTogglePlay}
            title={isPlaying ? 'Pause' : 'Play'}
            className={`px-2.5 py-1.5 rounded-md text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors ${
              isPlaying
                ? 'bg-cyan-500 text-slate-950'
                : 'bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-300 border border-cyan-400/30'
            }`}
          >
            {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 fill-current" />}
            <span>{isPlaying ? 'Pause' : 'Play'}</span>
          </button>

          <button
            type="button"
            data-testid="daw-stop-btn"
            onClick={handleStop}
            title="Stop & Rewind"
            className="p-1.5 rounded-md bg-white/5 hover:bg-white/15 text-slate-200 cursor-pointer transition-colors"
          >
            <Square className="w-3.5 h-3.5 fill-current" />
          </button>

          <button
            type="button"
            data-testid="daw-record-btn"
            onClick={isRecording ? stopRecording : startRecording}
            title="Record Vocal Overdub onto Armed Lane"
            className={`px-2.5 py-1.5 rounded-md text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors ${
              isRecording
                ? 'bg-rose-600 hover:bg-rose-500 text-white animate-pulse'
                : 'bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-400/30'
            }`}
          >
            <Mic className="w-3.5 h-3.5" />
            <span>{isRecording ? `REC ${fmtTime(recordSec)}` : 'Rec Vocal'}</span>
          </button>

          {isRecording && (
            <div className="w-16 h-2 rounded-full bg-black/60 border border-white/10 overflow-hidden" title="Live Mic Level">
              <div
                className="h-full bg-gradient-to-r from-emerald-400 via-amber-400 to-rose-500 transition-all duration-75"
                style={{ width: `${Math.round(micLevel * 100)}%` }}
              />
            </div>
          )}

          <label className="flex items-center gap-1 px-1.5 text-[11px] text-slate-300 cursor-pointer" title="Metronome Click while Recording">
            <input
              type="checkbox"
              checked={clickTrackOn}
              onChange={(e) => setClickTrackOn(e.target.checked)}
              disabled={isRecording}
              className="accent-cyan-400"
            />
            <span>Click</span>
          </label>
        </div>

        {/* Digital Playhead Clock */}
        <div
          data-testid="daw-playhead-clock"
          className="px-2.5 py-1 rounded-lg bg-black/60 border border-cyan-500/30 font-mono text-xs text-cyan-300 flex items-center gap-2"
        >
          <span className="font-bold">{fmtTime(playheadSec)}</span>
          <span className="text-slate-500">|</span>
          <span className="text-[11px] text-slate-300">Bar {currentBarBeat}</span>
        </div>

        {/* BPM, Snap, Zoom */}
        <div className="flex items-center gap-2 bg-black/30 border border-white/10 rounded-lg px-2 py-1 text-[11px]">
          <label className="flex items-center gap-1 text-slate-300">
            <span>BPM</span>
            <input
              type="number"
              data-testid="daw-bpm-input"
              min={50}
              max={220}
              value={bpmInput}
              onChange={(e) => setBpmInput(e.target.value)}
              onBlur={(e) => commitBpm(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitBpm(e.currentTarget.value);
              }}
              className="w-14 bg-slate-950 border border-white/15 rounded px-1.5 py-0.5 text-xs font-mono text-white"
            />
          </label>

          <label className="flex items-center gap-1 text-slate-300">
            <span>Snap</span>
            <select
              data-testid="daw-snap-select"
              value={snapMode}
              onChange={(e) => setSnapMode(e.target.value)}
              className="bg-slate-950 border border-white/15 rounded px-1.5 py-0.5 text-xs text-white"
            >
              {SNAP_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="flex items-center gap-1.5 text-slate-300">
            <span>Zoom</span>
            <input
              type="range"
              min={30}
              max={140}
              step={2}
              value={pxPerSec}
              onChange={(e) => setPxPerSec(Number(e.target.value))}
              className="w-20 accent-cyan-400"
            />
            <span className="font-mono text-[10px] text-slate-400 w-11">{pxPerSec}px/s</span>
          </label>
        </div>

        {/* Undo / Redo / Split / Add Lane */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="daw-undo-btn"
            onClick={handleUndo}
            disabled={!historyMeta.canUndo}
            title="Undo"
            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/15 disabled:opacity-35 text-slate-200 cursor-pointer disabled:cursor-not-allowed"
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            data-testid="daw-redo-btn"
            onClick={handleRedo}
            disabled={!historyMeta.canRedo}
            title="Redo"
            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/15 disabled:opacity-35 text-slate-200 cursor-pointer disabled:cursor-not-allowed"
          >
            <Redo2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            data-testid="daw-split-btn"
            onClick={handleSplitSelected}
            disabled={!canSplitSelected}
            title="Split Selected Clip at Playhead"
            className="px-2 py-1.5 rounded-lg bg-white/5 hover:bg-white/15 disabled:opacity-35 text-xs text-slate-200 flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed"
          >
            <Scissors className="w-3.5 h-3.5 text-amber-400" />
            <span>Split</span>
          </button>
          <button
            type="button"
            data-testid="daw-add-lane-btn"
            onClick={handleAddLane}
            title="Add Custom Audio Lane"
            className="px-2 py-1.5 rounded-lg bg-white/5 hover:bg-white/15 text-xs text-slate-200 flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 text-emerald-400" />
            <span>Lane</span>
          </button>
        </div>

        {/* Master DSP & Bounce WAV */}
        <div className="ml-auto flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={masterDspOn}
              onChange={(e) => setMasterDspOn(e.target.checked)}
              className="accent-fuchsia-500"
            />
            <span>Master DSP Polish</span>
          </label>
          <button
            type="button"
            data-testid="daw-mixdown-btn"
            onClick={handleBounceMixdown}
            disabled={bouncing}
            className="px-3 py-1.5 rounded-lg bg-gradient-to-r from-fuchsia-600 to-cyan-600 hover:from-fuchsia-500 hover:to-cyan-500 text-xs font-bold text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {bouncing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sliders className="w-3.5 h-3.5" />}
            <span>Bounce Master WAV</span>
          </button>
        </div>
      </div>

      {/* 2. 4-STEM SEPARATOR COMMAND STRIP */}
      <div className="shrink-0 border-b border-white/10 bg-slate-900/55 px-3 py-2 flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1.5 text-xs font-bold text-fuchsia-300">
          <Layers className="w-4 h-4 text-fuchsia-400" />
          <span>
            {usingNeuralStemEngine
              ? '4-Stem Splitter (Neural ComfyUI)'
              : '4-Stem Splitter (Spectral DSP — Offline)'}
          </span>
        </div>

        <select
          data-testid="daw-source-select"
          value={selectedTrackId}
          onChange={(e) => handleSourceSelect(e.target.value)}
          className="max-w-[220px] bg-slate-950 border border-white/15 rounded-lg px-2 py-1 text-xs text-white"
        >
          <option value="">-- Pick Library Track --</option>
          {tracks.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title} ({fmtTime(t.seconds || 0)})
            </option>
          ))}
        </select>

        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) handleFileUpload(f);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/15 border border-white/10 text-xs text-slate-200 flex items-center gap-1.5 cursor-pointer"
        >
          <Upload className="w-3.5 h-3.5 text-cyan-400" />
          <span>Upload Audio</span>
        </button>

        <button
          type="button"
          data-testid="daw-add-source-clip-btn"
          onClick={() => handleAddSourceToLane()}
          disabled={!sourceBlob && !sourceAudio}
          className="px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/30 disabled:opacity-40 text-xs font-semibold text-emerald-300 flex items-center gap-1.5 cursor-pointer disabled:cursor-not-allowed"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>Add Track to Lane</span>
        </button>

        <div className="flex items-center gap-1.5 pl-1 border-l border-white/10">
          <select
            value={stemEngine}
            onChange={(e) => setStemEngine(e.target.value)}
            disabled={separating}
            className="bg-slate-950 border border-white/15 rounded-lg px-2 py-1 text-xs text-slate-200"
            title="Stem Separation Engine"
          >
            <option value="auto">Auto (ComfyUI → Offline DSP)</option>
            <option value="comfy_demucs">ComfyUI Neural (Demucs)</option>
            <option value="spectral_hpss">Offline Spectral DSP (STFT/HPSS)</option>
          </select>

          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-medium border flex items-center gap-1 ${
              stemEngine === 'spectral_hpss'
                ? 'bg-cyan-500/10 border-cyan-400/30 text-cyan-300'
                : backendInfo.comfyAvailable
                  ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-300'
                  : stemEngine === 'comfy_demucs'
                    ? 'bg-amber-500/15 border-amber-400/40 text-amber-300'
                    : 'bg-cyan-500/10 border-cyan-400/30 text-cyan-300'
            }`}
          >
            <Cpu className="w-3 h-3" />
            <span>
              {stemEngine === 'spectral_hpss'
                ? 'Offline Spectral DSP'
                : backendInfo.comfyAvailable
                  ? `ComfyUI ${backendInfo.comfyNodeClass}`
                  : stemEngine === 'comfy_demucs'
                    ? 'ComfyUI Offline'
                    : 'Offline Spectral DSP'}
            </span>
          </span>
        </div>

        <button
          type="button"
          data-testid="daw-split-stems-btn"
          onClick={() => handleSplitStems()}
          disabled={separating || (!sourceBlob && !sourceAudio)}
          className="px-3 py-1 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-500 disabled:opacity-45 text-xs font-bold text-white flex items-center gap-1.5 cursor-pointer disabled:cursor-not-allowed"
        >
          {separating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
          <span>{separating ? `Splitting ${stemProgress.pct}%…` : 'Split into 4 Stems'}</span>
        </button>

        {separating && (
          <button
            type="button"
            data-testid="daw-cancel-split-btn"
            onClick={handleCancelSplit}
            className="px-2 py-1 rounded-lg bg-rose-600/25 hover:bg-rose-600/45 border border-rose-400/40 text-xs font-semibold text-rose-200 flex items-center gap-1 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
            <span>Cancel</span>
          </button>
        )}

        {sourceTitle && (
          <span className="text-[11px] text-slate-400 truncate max-w-[180px]" title={sourceTitle}>
            Src: <strong className="text-slate-200">{sourceTitle}</strong>
          </span>
        )}

        {/* Stem Energy Ratio Pills & Sum Fidelity Quality */}
        {energyRatios && (
          <div data-testid="daw-stem-metrics" className="flex flex-wrap items-center gap-1.5 ml-auto">
            {STEM_IDS.map((stemId) => {
              const meta = STEM_META[stemId];
              const pct = Math.round((energyRatios[stemId] || 0) * 100);
              return (
                <span
                  key={stemId}
                  className={`px-2 py-0.5 rounded-full text-[10px] font-mono border ${meta.bgClass} ${meta.borderClass} text-white`}
                >
                  {meta.shortLabel} {pct}%
                </span>
              );
            })}
            <span
              title="Sum Fidelity (Partition-of-Unity Reconstruction Error): measures how accurately Vocals + Drums + Bass + Other sum back to the input signal (not neural isolation SDR)."
              className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-white/5 border border-white/15 text-emerald-300"
            >
              Recon Sum {reconDb} dB
            </span>
            <button
              type="button"
              onClick={handleSaveAllFourStems}
              disabled={savingStems || stemsAlreadySaved}
              className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-[11px] font-semibold text-amber-200 flex items-center gap-1 cursor-pointer disabled:opacity-55 disabled:cursor-default"
            >
              {savingStems ? <Loader2 className="w-3 h-3 animate-spin" /> : stemsAlreadySaved ? <CheckCircle2 className="w-3 h-3 text-emerald-300" /> : <Save className="w-3 h-3" />}
              <span>{stemsAlreadySaved ? 'Saved 4 Stems' : 'Save All 4 Stems'}</span>
            </button>
          </div>
        )}
      </div>

      {/* Separation Progress Bar */}
      {separating && (
        <div className="shrink-0 h-1.5 bg-slate-900 overflow-hidden">
          <div
            className="h-full bg-gradient-to-r from-fuchsia-500 via-cyan-400 to-emerald-400 transition-all duration-150"
            style={{ width: `${Math.max(4, Math.min(100, stemProgress.pct || 0))}%` }}
          />
        </div>
      )}

      {/* Non-Destructive Incoming Track Action Banner (when timeline already has clips) */}
      {incomingTrackPrompt && (
        <div className="shrink-0 px-3 py-1.5 text-xs flex flex-wrap items-center justify-between gap-2 border-b bg-cyan-950/50 border-cyan-500/35 text-cyan-100">
          <span className="truncate">
            <strong>{incomingTrackPrompt.title}</strong> loaded into Source — keep existing timeline work or place it now:
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => handleAddSourceToLane({ appendAtEnd: true })}
              className="px-2 py-0.5 rounded bg-emerald-600/80 hover:bg-emerald-500 text-white font-semibold cursor-pointer"
            >
              Append Track
            </button>
            <button
              type="button"
              disabled={separating}
              onClick={() => handleSplitStems({ replaceExisting: false })}
              className="px-2 py-0.5 rounded bg-fuchsia-600/80 hover:bg-fuchsia-500 text-white font-semibold cursor-pointer disabled:opacity-45"
            >
              Split &amp; Append Stems
            </button>
            <button
              type="button"
              disabled={separating}
              onClick={() => handleSplitStems({ replaceExisting: true })}
              className="px-2 py-0.5 rounded bg-amber-600/80 hover:bg-amber-500 text-white font-semibold cursor-pointer disabled:opacity-45"
            >
              Replace with 4 Stems
            </button>
            <button
              type="button"
              onClick={handleClearTimelineFresh}
              className="px-2 py-0.5 rounded bg-white/10 hover:bg-white/20 text-slate-200 cursor-pointer"
            >
              Clear Timeline
            </button>
            <button
              type="button"
              onClick={() => setIncomingTrackPrompt(null)}
              className="text-[11px] text-white/60 hover:text-white px-1 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Status / Error Banner */}
      {notice && (
        <div
          className={`shrink-0 px-3 py-1.5 text-xs flex items-center justify-between gap-2 border-b ${
            notice.kind === 'error'
              ? 'bg-rose-950/60 border-rose-500/40 text-rose-200'
              : notice.kind === 'warn'
                ? 'bg-amber-950/60 border-amber-500/40 text-amber-200'
                : notice.kind === 'good'
                  ? 'bg-emerald-950/40 border-emerald-500/30 text-emerald-200'
                  : 'bg-slate-900/90 border-white/10 text-slate-300'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {notice.kind === 'error' ? (
              <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
            ) : notice.kind === 'warn' ? (
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            ) : notice.kind === 'good' ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            ) : (
              <Activity className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
            )}
            <span className="truncate">{notice.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-[11px] text-white/50 hover:text-white cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Bounced Master Mixdown Preview Strip */}
      {mixdownResult && mixdownUrl && (
        <div className="shrink-0 border-b border-fuchsia-500/30 bg-fuchsia-950/20 px-3 py-2 flex flex-wrap items-center gap-3">
          <div className="text-xs font-semibold text-fuchsia-200 flex items-center gap-1.5">
            <Volume2 className="w-4 h-4 text-fuchsia-400" />
            <span>Master Bounce</span>
          </div>
          <audio data-testid="daw-mixdown-audio" src={mixdownUrl} controls className="h-8 max-w-xs" />
          <div className="flex items-center gap-2 text-[11px] font-mono text-slate-300">
            <span className="px-2 py-0.5 rounded bg-black/40 border border-white/10">
              Peak {mixdownResult.peakDb} dB
            </span>
            {mixdownResult.clipped && (
              <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/40 text-amber-200">
                Clipped (Limited)
              </span>
            )}
            <span className="px-2 py-0.5 rounded bg-black/40 border border-white/10">
              Dur {fmtTime(mixdownResult.durationSec)}
            </span>
            <span className="px-2 py-0.5 rounded bg-black/40 border border-white/10">
              {mixdownResult.activeLaneCount} Active Lanes
            </span>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              data-testid="daw-save-mixdown-btn"
              onClick={handleSaveMixdown}
              disabled={savingMixdown || mixdownAlreadySaved}
              className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-55 disabled:cursor-default"
            >
              {savingMixdown ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : mixdownAlreadySaved ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Save className="w-3.5 h-3.5" />}
              <span>{mixdownAlreadySaved ? 'Saved to Library' : 'Save to Library'}</span>
            </button>
            <button
              type="button"
              data-testid="daw-download-mixdown-btn"
              onClick={handleDownloadMixdown}
              className="px-2.5 py-1 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download WAV</span>
            </button>
          </div>
        </div>
      )}

      {/* 3. HORIZONTAL MULTI-TRACK TIMELINE */}
      <div className="flex-1 min-h-0 overflow-y-auto flex">
        {/* Left Pinned Track Header Column (230px wide) */}
        <div className="w-[230px] shrink-0 border-r border-white/10 bg-slate-900/90 flex flex-col">
          {/* Corner Header aligning with sticky Ruler */}
          <div className="h-7 shrink-0 border-b border-white/10 px-2.5 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-400 bg-slate-950/95 sticky top-0 z-20">
            <span>Tracks ({project.lanes.length})</span>
            <span>M / S / R</span>
          </div>

          {project.lanes.map((lane) => {
            const laneKey = getLaneTestKey(lane);
            const isSelectedLane = selectedLaneId === lane.id;
            return (
              <div
                key={lane.id}
                data-testid={`daw-lane-${laneKey}`}
                onClick={() => setSelectedLaneId(lane.id)}
                className={`h-20 shrink-0 border-b border-white/10 flex relative transition-colors ${
                  isSelectedLane ? 'bg-white/[0.04]' : 'bg-transparent'
                }`}
              >
                {/* Color accent bar */}
                <div className="w-1.5 shrink-0 h-full" style={{ backgroundColor: lane.color }} />

                <div className="flex-1 min-w-0 px-2 py-1.5 flex flex-col justify-between">
                  {/* Row 1: Name, Role Pill, M/S/R, Delete */}
                  <div className="flex items-center gap-1 min-w-0">
                    <input
                      type="text"
                      value={lane.name}
                      onChange={(e) => handleLaneMixerChange(lane.id, { name: e.target.value })}
                      onBlur={() => commitSliderIfDirty(false)}
                      className="min-w-0 flex-1 bg-transparent text-xs font-semibold text-white focus:bg-black/40 focus:outline-none rounded px-1 truncate"
                    />
                    <span className="px-1 py-0.2 rounded text-[9px] uppercase font-mono bg-white/5 text-slate-400 border border-white/10 shrink-0">
                      {STEM_META[lane.role]?.shortLabel || 'AUD'}
                    </span>

                    <button
                      type="button"
                      data-testid={`daw-mute-${laneKey}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleLaneMixerChange(lane.id, { mute: !lane.mute }, true);
                      }}
                      title="Mute Lane"
                      className={`w-5 h-5 rounded text-[10px] font-bold flex items-center justify-center cursor-pointer ${
                        lane.mute ? 'bg-amber-500 text-slate-950' : 'bg-white/5 text-slate-300 hover:bg-white/15'
                      }`}
                    >
                      M
                    </button>

                    <button
                      type="button"
                      data-testid={`daw-solo-${laneKey}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleLaneMixerChange(lane.id, { solo: !lane.solo }, true);
                      }}
                      title="Solo Lane"
                      className={`w-5 h-5 rounded text-[10px] font-bold flex items-center justify-center cursor-pointer ${
                        lane.solo ? 'bg-cyan-400 text-slate-950' : 'bg-white/5 text-slate-300 hover:bg-white/15'
                      }`}
                    >
                      S
                    </button>

                    <button
                      type="button"
                      data-testid={`daw-arm-${laneKey}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleLaneMixerChange(lane.id, { armed: !lane.armed }, true);
                      }}
                      title="Arm Lane for Vocal Recording"
                      className={`w-5 h-5 rounded text-[10px] font-bold flex items-center justify-center cursor-pointer ${
                        lane.armed ? 'bg-rose-500 text-white' : 'bg-white/5 text-slate-300 hover:bg-white/15'
                      }`}
                    >
                      R
                    </button>

                    {project.lanes.length > 1 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemoveLane(lane.id);
                        }}
                        title="Delete Lane"
                        className="w-5 h-5 rounded text-slate-500 hover:text-rose-400 flex items-center justify-center cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>

                  {/* Row 2: Volume Fader & dB readout */}
                  <div className="flex items-center gap-1.5 text-[10px]">
                    <span className="text-slate-400 w-5">Vol</span>
                    <input
                      type="range"
                      data-testid={`daw-vol-${laneKey}`}
                      min={0}
                      max={150}
                      step={1}
                      value={Math.round((lane.volume ?? 1) * 100)}
                      onPointerDown={() => handleSliderPointerDown(false)}
                      onChange={(e) => handleLaneMixerChange(lane.id, { volume: Number(e.target.value) / 100 })}
                      onPointerUp={() => commitSliderIfDirty(false)}
                      onBlur={() => commitSliderIfDirty(false)}
                      onKeyUp={() => commitSliderIfDirty(false)}
                      className="flex-1 min-w-0 accent-cyan-400 h-1"
                    />
                    <span className="font-mono text-[9.5px] text-slate-300 w-[74px] whitespace-nowrap text-right shrink-0">
                      {Math.round((lane.volume ?? 1) * 100)}% {formatDb(lane.volume ?? 1).replace(' dB', 'dB')}
                    </span>
                  </div>

                  {/* Row 3: Stereo Pan Slider */}
                  <div className="flex items-center gap-1.5 text-[10px]">
                    <span className="text-slate-400 w-5">Pan</span>
                    <input
                      type="range"
                      data-testid={`daw-pan-${laneKey}`}
                      min={-1}
                      max={1}
                      step={0.05}
                      value={lane.pan ?? 0}
                      onPointerDown={() => handleSliderPointerDown(false)}
                      onChange={(e) => handleLaneMixerChange(lane.id, { pan: Number(e.target.value) })}
                      onPointerUp={() => commitSliderIfDirty(false)}
                      onBlur={() => commitSliderIfDirty(false)}
                      onKeyUp={() => commitSliderIfDirty(false)}
                      className="flex-1 min-w-0 accent-fuchsia-400 h-1"
                    />
                    <span className="font-mono text-[9.5px] text-slate-300 w-[74px] whitespace-nowrap text-right shrink-0">
                      {formatPan(lane.pan ?? 0)}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Right Scrollable Timeline Area */}
        <div ref={timelineScrollRef} className="flex-1 min-w-0 overflow-x-auto bg-slate-950 relative">
          <div style={{ width: `${timelineWidthPx}px` }} className="relative min-h-full">
            {/* Clickable Bar.Beat Ruler */}
            <div
              ref={rulerRef}
              data-testid="daw-ruler"
              onPointerDown={handleRulerPointerDown}
              className="h-7 border-b border-white/15 bg-slate-900/95 relative cursor-pointer sticky top-0 z-20"
            >
              {gridMarkers.map((m) => (
                <div
                  key={m.beatIdx}
                  style={{ left: `${m.leftPx}px` }}
                  className={`absolute top-0 bottom-0 border-l ${
                    m.isBar ? 'border-slate-500/70' : 'border-slate-700/40 top-3'
                  }`}
                >
                  {m.isBar && (
                    <span className="pl-1 text-[10px] font-mono text-slate-300">{m.barNum}</span>
                  )}
                </div>
              ))}
            </div>

            {/* Lane Rows + Clips */}
            <div className="relative">
              {/* Vertical Beat Grid Lines */}
              <div className="absolute inset-0 pointer-events-none">
                {gridMarkers.map((m) => (
                  <div
                    key={m.beatIdx}
                    style={{ left: `${m.leftPx}px` }}
                    className={`absolute top-0 bottom-0 border-l ${
                      m.isBar ? 'border-white/[0.08]' : 'border-white/[0.03]'
                    }`}
                  />
                ))}
              </div>

              {project.lanes.map((lane) => (
                <div
                  key={lane.id}
                  onClick={() => {
                    setSelectedLaneId(lane.id);
                    setSelectedClip(null);
                  }}
                  className={`h-20 border-b border-white/10 relative ${
                    lane.mute ? 'opacity-45' : ''
                  }`}
                >
                  {lane.clips.length === 0 && (
                    <div className="absolute inset-0 flex items-center pl-4 pointer-events-none">
                      <span className="text-[11px] text-slate-600">
                        {lane.armed ? 'Armed for vocal overdub — click Rec Vocal' : 'Empty lane'}
                      </span>
                    </div>
                  )}

                  {lane.clips.map((clip) => {
                    const leftPx = clip.startSec * pxPerSec;
                    const widthPx = Math.max(24, clip.durationSec * pxPerSec);
                    const isSelected =
                      selectedClip?.laneId === lane.id && selectedClip?.clipId === clip.id;

                    return (
                      <div
                        key={clip.id}
                        data-testid={`daw-clip-${clip.id}`}
                        data-clip-role={lane.role}
                        onPointerDown={(e) => handleClipPointerDown(e, lane, clip)}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedClip({ laneId: lane.id, clipId: clip.id });
                        }}
                        style={{
                          left: `${leftPx}px`,
                          width: `${widthPx}px`,
                          borderColor: isSelected ? '#ffffff' : clip.color || lane.color,
                        }}
                        className={`absolute top-1.5 bottom-1.5 rounded-lg border bg-slate-900/90 overflow-hidden cursor-grab active:cursor-grabbing group ${
                          isSelected ? 'ring-2 ring-cyan-400/80 z-10' : 'hover:brightness-110'
                        }`}
                      >
                        {/* Top Clip Label Strip */}
                        <div
                          className="h-4 px-2 flex items-center justify-between text-[10px] font-semibold text-white truncate"
                          style={{ backgroundColor: `${clip.color || lane.color}33` }}
                        >
                          <span className="truncate">{clip.name}</span>
                          <span className="font-mono text-[9px] text-white/75 ml-1 shrink-0">
                            {fmtTime(clip.durationSec)}
                          </span>
                        </div>

                        {/* Miniature SVG Waveform */}
                        <div className="h-[calc(100%-16px)] px-0.5 py-0.5">
                          <ClipWaveformSvg clip={clip} widthPx={widthPx} />
                        </div>

                        {/* Left 6px Trim Handle */}
                        <div
                          onPointerDown={(e) => handleTrimPointerDown(e, lane, clip, 'left')}
                          title="Trim Clip Start"
                          className="absolute left-0 top-0 bottom-0 w-1.5 cursor-ew-resize bg-white/0 hover:bg-white/40 transition-colors"
                        />

                        {/* Right 6px Trim Handle */}
                        <div
                          onPointerDown={(e) => handleTrimPointerDown(e, lane, clip, 'right')}
                          title="Trim Clip End"
                          className="absolute right-0 top-0 bottom-0 w-1.5 cursor-ew-resize bg-white/0 hover:bg-white/40 transition-colors"
                        />
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>

            {/* Vertical Cyan Playhead Needle */}
            <div
              style={{ left: `${playheadSec * pxPerSec}px` }}
              className="absolute top-0 bottom-0 w-0.5 bg-cyan-400 pointer-events-none z-30 shadow-[0_0_8px_rgba(34,211,238,0.8)]"
            >
              <div className="w-2.5 h-2.5 -ml-[4px] bg-cyan-400 rotate-45 -mt-1" />
            </div>
          </div>
        </div>
      </div>

      {/* 4. COMPACT SELECTED CLIP INSPECTOR BAR */}
      {selectedClipObj && (
        <div className="shrink-0 border-t border-white/10 bg-slate-900/95 px-3 py-2 flex flex-wrap items-center gap-3 text-xs">
          <div className="flex items-center gap-1.5 text-cyan-300 font-semibold">
            <Radio className="w-3.5 h-3.5" />
            <span>Clip Inspector</span>
          </div>

          <label className="flex items-center gap-1 text-slate-300">
            <span>Name</span>
            <input
              type="text"
              value={selectedClipObj.clip.name}
              onChange={(e) => {
                const next = updateClip(projectRef.current, selectedClipObj.lane.id, selectedClipObj.clip.id, {
                  name: e.target.value,
                });
                sliderDirtyRef.current = true;
                projectRef.current = next;
                setProject(next);
              }}
              onBlur={() => commitSliderIfDirty(false)}
              className="w-36 bg-slate-950 border border-white/15 rounded px-2 py-0.5 text-xs text-white"
            />
          </label>

          <label className="flex items-center gap-1 text-slate-300">
            <span>Start (s)</span>
            <input
              type="number"
              min={0}
              step={0.1}
              value={Number(selectedClipObj.clip.startSec.toFixed(2))}
              onChange={(e) => {
                const next = updateClip(projectRef.current, selectedClipObj.lane.id, selectedClipObj.clip.id, {
                  startSec: Math.max(0, Number(e.target.value) || 0),
                });
                commitProject(next);
                resyncTransportIfPlaying(next);
              }}
              className="w-16 bg-slate-950 border border-white/15 rounded px-1.5 py-0.5 text-xs font-mono text-white"
            />
          </label>

          <label className="flex items-center gap-1.5 text-slate-300">
            <span>Gain</span>
            <input
              type="range"
              min={0}
              max={200}
              step={5}
              value={Math.round((selectedClipObj.clip.gain ?? 1) * 100)}
              onPointerDown={() => handleSliderPointerDown(true)}
              onChange={(e) => {
                const next = updateClip(projectRef.current, selectedClipObj.lane.id, selectedClipObj.clip.id, {
                  gain: Number(e.target.value) / 100,
                });
                sliderDirtyRef.current = true;
                projectRef.current = next;
                setProject(next);
              }}
              onPointerUp={() => commitSliderIfDirty(true)}
              onBlur={() => commitSliderIfDirty(true)}
              onKeyUp={() => commitSliderIfDirty(true)}
              className="w-20 accent-cyan-400"
            />
            <span className="font-mono text-[11px] w-9">
              {Math.round((selectedClipObj.clip.gain ?? 1) * 100)}%
            </span>
          </label>

          <label className="flex items-center gap-1.5 text-slate-300">
            <span>Fade In</span>
            <input
              type="range"
              min={0}
              max={3}
              step={0.05}
              value={selectedClipObj.clip.fadeInSec ?? 0}
              onPointerDown={() => handleSliderPointerDown(true)}
              onChange={(e) => {
                const next = updateClip(projectRef.current, selectedClipObj.lane.id, selectedClipObj.clip.id, {
                  fadeInSec: Number(e.target.value),
                });
                sliderDirtyRef.current = true;
                projectRef.current = next;
                setProject(next);
              }}
              onPointerUp={() => commitSliderIfDirty(true)}
              onBlur={() => commitSliderIfDirty(true)}
              onKeyUp={() => commitSliderIfDirty(true)}
              className="w-16 accent-emerald-400"
            />
            <span className="font-mono text-[11px] w-8">
              {(selectedClipObj.clip.fadeInSec ?? 0).toFixed(2)}s
            </span>
          </label>

          <label className="flex items-center gap-1.5 text-slate-300">
            <span>Fade Out</span>
            <input
              type="range"
              min={0}
              max={3}
              step={0.05}
              value={selectedClipObj.clip.fadeOutSec ?? 0}
              onPointerDown={() => handleSliderPointerDown(true)}
              onChange={(e) => {
                const next = updateClip(projectRef.current, selectedClipObj.lane.id, selectedClipObj.clip.id, {
                  fadeOutSec: Number(e.target.value),
                });
                sliderDirtyRef.current = true;
                projectRef.current = next;
                setProject(next);
              }}
              onPointerUp={() => commitSliderIfDirty(true)}
              onBlur={() => commitSliderIfDirty(true)}
              onKeyUp={() => commitSliderIfDirty(true)}
              className="w-16 accent-amber-400"
            />
            <span className="font-mono text-[11px] w-8">
              {(selectedClipObj.clip.fadeOutSec ?? 0).toFixed(2)}s
            </span>
          </label>

          <div className="ml-auto flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleDuplicateSelected}
              className="px-2 py-1 rounded bg-white/5 hover:bg-white/15 text-slate-200 flex items-center gap-1 cursor-pointer"
            >
              <Copy className="w-3 h-3" />
              <span>Duplicate</span>
            </button>
            <button
              type="button"
              onClick={handleSplitSelected}
              disabled={!canSplitSelected}
              className="px-2 py-1 rounded bg-white/5 hover:bg-white/15 disabled:opacity-35 text-slate-200 flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed"
            >
              <Scissors className="w-3 h-3 text-amber-400" />
              <span>Split at Playhead</span>
            </button>
            <button
              type="button"
              onClick={handleSaveSelectedClip}
              className="px-2 py-1 rounded bg-emerald-600/30 hover:bg-emerald-600/50 border border-emerald-400/30 text-emerald-200 flex items-center gap-1 cursor-pointer"
            >
              <Save className="w-3 h-3" />
              <span>Save Stem to Library</span>
            </button>
            <button
              type="button"
              onClick={handleDeleteSelected}
              className="px-2 py-1 rounded bg-rose-600/25 hover:bg-rose-600/45 border border-rose-500/30 text-rose-200 flex items-center gap-1 cursor-pointer"
            >
              <Trash2 className="w-3 h-3" />
              <span>Delete</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
