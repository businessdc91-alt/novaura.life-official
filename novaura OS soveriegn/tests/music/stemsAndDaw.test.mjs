import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STEM_IDS,
  buildComfyStemWorkflow,
  matchComfyStemOutputs,
  detectStemBackends,
  separateStemsSpectralHpss,
  separateAudioStems,
} from '../../src/services/music/stemSeparator.js';
import {
  createLane,
  createClip,
  createDawProject,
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
  createUndoHistory,
  renderProjectMixdown,
  createDawTransport,
} from '../../src/services/music/dawArranger.js';
import { applyDspMastering, waveformPeaks } from '../../src/services/music/audioTools.js';
import { nodeInfo } from '../../src/services/engines/comfyEngine.js';

function rms(arr) {
  if (!arr || arr.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    sum += arr[i] * arr[i];
  }
  return Math.sqrt(sum / arr.length);
}

function maxAbs(arr) {
  let peak = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = Math.abs(arr[i]);
    if (v > peak) peak = v;
  }
  return peak;
}

function toneMagnitude(arr, sampleRate, freqHz) {
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  let re = 0;
  let im = 0;
  for (let i = 0; i < arr.length; i++) {
    const angle = omega * i;
    re += arr[i] * Math.cos(angle);
    im += arr[i] * Math.sin(angle);
  }
  return (2 * Math.hypot(re, im)) / Math.max(1, arr.length);
}

function makeToneAudio({ sampleRate = 22050, seconds = 0.5, freq = 440, amp = 0.5, channels = 2 }) {
  const len = Math.round(sampleRate * seconds);
  const chs = [];
  for (let c = 0; c < channels; c++) {
    const buf = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      buf[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp;
    }
    chs.push(buf);
  }
  return { sampleRate, channels: chs };
}

test('buildComfyStemWorkflow wires LoadAudio -> separator -> 4 SaveAudio nodes with neutral/schema prefixes and detectStemBackends falls back gracefully', async () => {
  const defaultWf = buildComfyStemWorkflow({ audioFilename: 'demo_mix.wav' });
  assert.equal(defaultWf[1].class_type, 'LoadAudio');
  assert.equal(defaultWf[1].inputs.audio, 'demo_mix.wav');
  assert.equal(defaultWf[2].class_type, 'AudioSeparation');
  assert.deepEqual(defaultWf[2].inputs.audio, ['1', 0]);

  const expectedPrefixes = [
    'audio/stems/slot_0',
    'audio/stems/slot_1',
    'audio/stems/slot_2',
    'audio/stems/slot_3',
  ];
  for (let idx = 0; idx < 4; idx++) {
    const node = defaultWf[idx + 3];
    assert.equal(node.class_type, 'SaveAudio');
    assert.deepEqual(node.inputs.audio, ['2', idx]);
    assert.equal(node.inputs.filename_prefix, expectedPrefixes[idx]);
  }

  // Schema-driven workflow populates required inputs & respects Demucs (Bass, Drums, Other, Vocals) slot order
  const demucsSchema = {
    input: {
      required: {
        audio: ['AUDIO'],
        chunk_fade_shape: [['linear', 'half_sine', 'logarithmic'], { default: 'linear' }],
        chunk_length: ['FLOAT', { default: 10.0, min: 1.0 }],
        chunk_overlap: ['FLOAT', { default: 0.1, min: 0.0 }],
      },
      optional: {
        model_name: [['htdemucs', 'htdemucs_ft']],
      },
    },
    output_name: ['Bass', 'Drums', 'Other', 'Vocals'],
  };
  const demucsWf = buildComfyStemWorkflow({
    audioFilename: 'song.flac',
    nodeClass: 'AudioSeparation',
    nodeInfoData: demucsSchema,
  });
  assert.equal(demucsWf[2].class_type, 'AudioSeparation');
  assert.deepEqual(demucsWf[2].inputs.audio, ['1', 0]);
  assert.equal(demucsWf[2].inputs.chunk_fade_shape, 'linear');
  assert.equal(demucsWf[2].inputs.chunk_length, 10.0);
  assert.equal(demucsWf[2].inputs.chunk_overlap, 0.1);
  assert.equal(demucsWf[2].inputs.model_name, 'htdemucs');
  assert.equal(demucsWf[3].inputs.filename_prefix, 'audio/stems/slot_0_bass');
  assert.equal(demucsWf[4].inputs.filename_prefix, 'audio/stems/slot_1_drums');
  assert.equal(demucsWf[5].inputs.filename_prefix, 'audio/stems/slot_2_other');
  assert.equal(demucsWf[6].inputs.filename_prefix, 'audio/stems/slot_3_vocals');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('ECONNREFUSED 127.0.0.1:8188');
  };
  try {
    const info = await detectStemBackends();
    assert.equal(info.comfyAvailable, false);
    assert.equal(info.comfyNodeClass, null);
    assert.equal(info.offlineEngine, 'spectral_hpss');
    assert.equal(typeof info.offlineLabel, 'string');
    assert.ok(info.offlineLabel.length > 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('separateStemsSpectralHpss performs exact COLA 4-stem stereo separation with < -40 dB reconstruction error', async () => {
  const sampleRate = 22050;
  const durationSec = 2.5;
  const n = Math.round(sampleRate * durationSec);
  const inL = new Float32Array(n);
  const inR = new Float32Array(n);

  const burstCentersSec = [0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.25];
  const burstFreqs = [2600, 3400, 4300, 5600, 7100];

  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;

    // 1. Sub-bass 90 Hz sine (both L & R)
    const bass = Math.sin(2 * Math.PI * 90 * t) * 0.3;

    // 2. Centered vocal-band 620 Hz harmonic tone (equal L & R)
    const vocal =
      (Math.sin(2 * Math.PI * 620 * t) + 0.35 * Math.sin(2 * Math.PI * 1240 * t)) * 0.24;

    // 3. Wide hard-panned stereo synth (1400 Hz L only / 1900 Hz R only)
    const synthL = Math.sin(2 * Math.PI * 1400 * t) * 0.26;
    const synthR = Math.sin(2 * Math.PI * 1900 * t) * 0.26;

    // 4. Sharp deterministic percussive drum impulses (8ms bursts every 0.25s)
    let drumBurst = 0;
    for (let b = 0; b < burstCentersSec.length; b++) {
      const dt = t - burstCentersSec[b];
      if (dt >= 0 && dt < 0.008) {
        const env = Math.exp(-dt / 0.002);
        let sum = 0;
        for (let f = 0; f < burstFreqs.length; f++) {
          sum += Math.cos(2 * Math.PI * burstFreqs[f] * dt);
        }
        drumBurst += (sum / burstFreqs.length) * env * 0.65;
      }
    }

    inL[i] = bass + vocal + synthL + drumBurst;
    inR[i] = bass + vocal + synthR + drumBurst;
  }

  const progressEvents = [];
  const result = await separateAudioStems(
    { sampleRate, channels: [inL, inR] },
    { engine: 'spectral_hpss', onProgress: (evt) => progressEvents.push(evt) }
  );

  assert.equal(result.engineUsed, 'spectral_hpss');
  assert.equal(result.sampleRate, sampleRate);
  assert.ok(Math.abs(result.durationSec - durationSec) < 1e-3);
  assert.ok(progressEvents.some(e => e.stage === 'complete' && e.pct === 100));

  for (const id of STEM_IDS) {
    const stem = result.stems[id];
    assert.ok(stem, `Missing stem ${id}`);
    assert.equal(stem.sampleRate, sampleRate);
    assert.equal(stem.channels.length, 2);
    assert.equal(stem.channels[0].length, n);
    assert.equal(stem.channels[1].length, n);
  }

  const { reconstructionErrorDb, energyRatios } = result.qualityMetrics;
  assert.ok(
    reconstructionErrorDb < -40,
    `Expected reconstructionErrorDb < -40 dB, got ${reconstructionErrorDb} dB`
  );

  // Sample-by-sample partition-of-unity sum proof: vocals + drums + bass + other === input
  const vL = result.stems.vocals.channels[0];
  const vR = result.stems.vocals.channels[1];
  const dL = result.stems.drums.channels[0];
  const dR = result.stems.drums.channels[1];
  const bL = result.stems.bass.channels[0];
  const bR = result.stems.bass.channels[1];
  const oL = result.stems.other.channels[0];
  const oR = result.stems.other.channels[1];

  let maxErrL = 0;
  let maxErrR = 0;
  for (let i = 0; i < n; i++) {
    const errL = Math.abs(inL[i] - (vL[i] + dL[i] + bL[i] + oL[i]));
    const errR = Math.abs(inR[i] - (vR[i] + dR[i] + bR[i] + oR[i]));
    if (errL > maxErrL) maxErrL = errL;
    if (errR > maxErrR) maxErrR = errR;
    assert.ok(Number.isFinite(errL) && Number.isFinite(errR));
  }
  assert.ok(maxErrL < 1e-4, `Expected L max reconstruction error < 1e-4, got ${maxErrL}`);
  assert.ok(maxErrR < 1e-4, `Expected R max reconstruction error < 1e-4, got ${maxErrR}`);

  const ratioSum =
    energyRatios.vocals + energyRatios.drums + energyRatios.bass + energyRatios.other;
  assert.ok(Math.abs(ratioSum - 1.0) < 0.01, `Expected energyRatios sum ~1.0, got ${ratioSum}`);
  for (const id of STEM_IDS) {
    assert.ok(energyRatios[id] > 0, `Expected positive energy ratio for ${id}`);
  }

  // Bass captures dominant 90 Hz low-end over every other stem
  const bass90 = toneMagnitude(bL, sampleRate, 90);
  const voc90 = toneMagnitude(vL, sampleRate, 90);
  const drm90 = toneMagnitude(dL, sampleRate, 90);
  const oth90 = toneMagnitude(oL, sampleRate, 90);
  assert.ok(
    bass90 > voc90 && bass90 > drm90 && bass90 > oth90,
    `Expected bass 90 Hz (${bass90}) to dominate vocals (${voc90}), drums (${drm90}), other (${oth90})`
  );

  // Vocals captures centered 620 Hz stronger than hard-panned 1400 Hz on L,
  // while Other retains dominant hard-panned 1400 Hz L / 1900 Hz R
  const voc620 = toneMagnitude(vL, sampleRate, 620);
  const oth620 = toneMagnitude(oL, sampleRate, 620);
  const voc1400 = toneMagnitude(vL, sampleRate, 1400);
  const oth1400 = toneMagnitude(oL, sampleRate, 1400);
  const oth1900 = toneMagnitude(oR, sampleRate, 1900);
  const voc1900 = toneMagnitude(vR, sampleRate, 1900);
  assert.ok(voc620 > oth620, `Expected centered 620 Hz in vocals (${voc620}) > other (${oth620})`);
  assert.ok(oth1400 > voc1400, `Expected hard-panned 1400 Hz L in other (${oth1400}) > vocals (${voc1400})`);
  assert.ok(oth1900 > voc1900, `Expected hard-panned 1900 Hz R in other (${oth1900}) > vocals (${voc1900})`);

  // Drums isolates transient 8ms bursts better than steady-state intervals
  let drmBurstSq = 0;
  let drmBurstCnt = 0;
  let drmQuietSq = 0;
  let drmQuietCnt = 0;
  let vocBurstSq = 0;
  let vocQuietSq = 0;

  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const nearBurst = burstCentersSec.some(c => Math.abs(t - c) <= 0.015);
    const inQuiet = burstCentersSec.some(c => t >= c + 0.08 && t <= c + 0.17);
    if (nearBurst) {
      drmBurstSq += dL[i] * dL[i];
      vocBurstSq += vL[i] * vL[i];
      drmBurstCnt++;
    } else if (inQuiet) {
      drmQuietSq += dL[i] * dL[i];
      vocQuietSq += vL[i] * vL[i];
      drmQuietCnt++;
    }
  }

  const drmBurstRms = Math.sqrt(drmBurstSq / drmBurstCnt);
  const drmQuietRms = Math.sqrt(drmQuietSq / drmQuietCnt);
  const vocBurstRms = Math.sqrt(vocBurstSq / drmBurstCnt);
  const vocQuietRms = Math.sqrt(vocQuietSq / drmQuietCnt);
  const drmTransientContrast = drmBurstRms / Math.max(1e-9, drmQuietRms);
  const vocTransientContrast = vocBurstRms / Math.max(1e-9, vocQuietRms);

  assert.ok(
    drmTransientContrast > 2.0,
    `Expected drums burst/quiet contrast > 2.0, got ${drmTransientContrast}`
  );
  assert.ok(
    drmTransientContrast > vocTransientContrast * 1.5,
    `Expected drums contrast (${drmTransientContrast}) to strongly exceed steady vocals (${vocTransientContrast})`
  );
});

test('separateStemsSpectralHpss keeps vocals non-silent on mono input and reconstructs < -40 dB', async () => {
  const sampleRate = 22050;
  const durationSec = 1.5;
  const n = Math.round(sampleRate * durationSec);
  const mono = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const bass = Math.sin(2 * Math.PI * 85 * t) * 0.28;
    const vocal = Math.sin(2 * Math.PI * 660 * t) * 0.32;
    const dt = (t % 0.5);
    const click = dt < 0.006 ? Math.cos(2 * Math.PI * 3500 * dt) * Math.exp(-dt / 0.002) * 0.45 : 0;
    mono[i] = bass + vocal + click;
  }

  const result = await separateStemsSpectralHpss({ sampleRate, channels: [mono] });

  assert.ok(result.qualityMetrics.reconstructionErrorDb < -40);
  const vocRmsL = rms(result.stems.vocals.channels[0]);
  const vocRmsR = rms(result.stems.vocals.channels[1]);
  assert.ok(vocRmsL > 0.05, `Expected non-silent mono vocals L, got RMS=${vocRmsL}`);
  assert.ok(vocRmsR > 0.05, `Expected non-silent mono vocals R, got RMS=${vocRmsR}`);

  const voc660 = toneMagnitude(result.stems.vocals.channels[0], sampleRate, 660);
  assert.ok(voc660 > 0.1, `Expected 660 Hz vocal energy preserved on mono input, got ${voc660}`);

  let maxErr = 0;
  for (let i = 0; i < n; i++) {
    const sumL =
      result.stems.vocals.channels[0][i] +
      result.stems.drums.channels[0][i] +
      result.stems.bass.channels[0][i] +
      result.stems.other.channels[0][i];
    const err = Math.abs(mono[i] - sumL);
    if (err > maxErr) maxErr = err;
  }
  assert.ok(maxErr < 1e-4, `Expected mono reconstruction max error < 1e-4, got ${maxErr}`);
});

test('snapTimeToGrid snaps accurately to 120 BPM quarter, beat, and bar grids and passes through when disabled', () => {
  const bpm = 120;

  // Quarter-beat (16th note) = 60 / 120 / 4 = 0.125s
  assert.equal(snapTimeToGrid(0.19, bpm, { snapEnabled: true, divisions: 4 }), 0.25);
  assert.equal(snapTimeToGrid(0.11, bpm, { snapEnabled: true, divisions: 4 }), 0.125);
  assert.equal(snapTimeToGrid(0.05, bpm, { snapEnabled: true, divisions: 4 }), 0);

  // Beat = 60 / 120 / 1 = 0.5s
  assert.equal(snapTimeToGrid(0.74, bpm, { snapEnabled: true, divisions: 1 }), 0.5);
  assert.equal(snapTimeToGrid(0.76, bpm, { snapEnabled: true, divisions: 1 }), 1);

  // Bar (4/4) = 60 / 120 / 0.25 = 2.0s
  assert.equal(snapTimeToGrid(1.2, bpm, { snapEnabled: true, divisions: 0.25 }), 2);
  assert.equal(snapTimeToGrid(0.9, bpm, { snapEnabled: true, divisions: 0.25 }), 0);
  assert.equal(snapTimeToGrid(3.1, bpm, { snapEnabled: true, divisions: 0.25 }), 4);

  // Passthrough when snapEnabled: false (still clamps negative to 0)
  assert.equal(snapTimeToGrid(0.3712, bpm, { snapEnabled: false, divisions: 4 }), 0.3712);
  assert.equal(snapTimeToGrid(-1.5, bpm, { snapEnabled: false, divisions: 4 }), 0);
});

test('Immutable multi-track DAW mutations and createUndoHistory undo/redo restore exact states', () => {
  const p0 = createDawProject({ title: 'Neon Skyline', bpm: 128, sampleRate: 44100 });
  assert.equal(p0.lanes.length, 4);
  assert.deepEqual(
    p0.lanes.map(l => l.role),
    ['vocals', 'drums', 'bass', 'other']
  );

  const stemAudio = makeToneAudio({ sampleRate: 22050, seconds: 2.0, freq: 330, amp: 0.4, channels: 2 });
  const stemsPayload = {
    stems: {
      vocals: stemAudio,
      drums: makeToneAudio({ sampleRate: 22050, seconds: 2.0, freq: 180, amp: 0.4, channels: 2 }),
      bass: makeToneAudio({ sampleRate: 22050, seconds: 2.0, freq: 80, amp: 0.4, channels: 2 }),
      other: makeToneAudio({ sampleRate: 22050, seconds: 2.0, freq: 880, amp: 0.4, channels: 2 }),
    },
  };

  // Remove 'other' lane first to prove loadStemsIntoProject auto-recreates missing role lanes
  const pMissingOther = removeLane(p0, p0.lanes[3].id);
  assert.equal(pMissingOther.lanes.length, 3);
  assert.equal(p0.lanes.length, 4); // original immutable

  const pLoaded = loadStemsIntoProject(pMissingOther, stemsPayload, {
    sourceTitle: 'Demo',
    startSec: 1.0,
  });
  assert.equal(pLoaded.lanes.length, 4);
  assert.equal(pMissingOther.lanes[0].clips.length, 0); // immutable check
  for (const lane of pLoaded.lanes) {
    assert.equal(lane.clips.length, 1);
    assert.equal(lane.clips[0].startSec, 1.0);
    assert.equal(lane.clips[0].durationSec, 2.0);
    assert.equal(lane.clips[0].peaks.length, 180);
  }
  assert.equal(projectDurationSec(pLoaded), 4); // Math.max(4, 3.0)

  const vocalsLaneId = pLoaded.lanes.find(l => l.role === 'vocals').id;
  const drumsLaneId = pLoaded.lanes.find(l => l.role === 'drums').id;
  const vocalClip = pLoaded.lanes.find(l => l.role === 'vocals').clips[0];

  // Move clip across lanes & check immutability
  const pMoved = moveClip(pLoaded, {
    fromLaneId: vocalsLaneId,
    toLaneId: drumsLaneId,
    clipId: vocalClip.id,
    startSec: 2.5,
  });
  assert.equal(pMoved.lanes.find(l => l.id === vocalsLaneId).clips.length, 0);
  assert.equal(pMoved.lanes.find(l => l.id === drumsLaneId).clips.length, 2);
  assert.equal(pLoaded.lanes.find(l => l.id === vocalsLaneId).clips.length, 1);

  const movedBack = moveClip(pMoved, {
    fromLaneId: drumsLaneId,
    toLaneId: vocalsLaneId,
    clipId: vocalClip.id,
    startSec: 0.5,
  });

  // Trim clip with out-of-bounds clamping (rawDur = 2.0s)
  const pTrimmed = trimClip(movedBack, vocalsLaneId, vocalClip.id, {
    trimStartSec: -10,
    durationSec: 99,
  });
  let trimmedClip = pTrimmed.lanes.find(l => l.id === vocalsLaneId).clips[0];
  assert.equal(trimmedClip.trimStartSec, 0);
  assert.equal(trimmedClip.durationSec, 2.0);

  const pTrimmedUpper = trimClip(pTrimmed, vocalsLaneId, vocalClip.id, {
    trimStartSec: 1.98, // clamped to rawDur - 0.05 = 1.95
    durationSec: 5.0, // clamped to 0.05
  });
  trimmedClip = pTrimmedUpper.lanes.find(l => l.id === vocalsLaneId).clips[0];
  assert.ok(Math.abs(trimmedClip.trimStartSec - 1.95) < 1e-6);
  assert.ok(Math.abs(trimmedClip.durationSec - 0.05) < 1e-6);

  // Split clip at playhead into 2 non-overlapping continuous clips
  const pSplit = splitClipAtPlayhead(pTrimmed, vocalsLaneId, vocalClip.id, 1.25);
  const splitClips = pSplit.lanes.find(l => l.id === vocalsLaneId).clips;
  assert.equal(splitClips.length, 2);
  assert.equal(splitClips[0].startSec, 0.5);
  assert.ok(Math.abs(splitClips[0].durationSec - 0.75) < 1e-6);
  assert.equal(splitClips[1].startSec, 1.25);
  assert.ok(Math.abs(splitClips[1].trimStartSec - 0.75) < 1e-6);
  assert.ok(Math.abs(splitClips[1].durationSec - 1.25) < 1e-6);
  assert.notEqual(splitClips[0].id, splitClips[1].id);

  // Invalid split too close to clip boundary is a no-op
  const pNoSplit = splitClipAtPlayhead(pSplit, vocalsLaneId, splitClips[0].id, 0.51);
  assert.equal(pNoSplit, pSplit);

  // Duplicate & remove clip
  const pDup = duplicateClip(pSplit, vocalsLaneId, splitClips[1].id);
  const dupClips = pDup.lanes.find(l => l.id === vocalsLaneId).clips;
  assert.equal(dupClips.length, 3);
  assert.equal(dupClips[2].startSec, 2.5);
  assert.notEqual(dupClips[2].id, splitClips[1].id);

  const pRemoved = removeClip(pDup, vocalsLaneId, dupClips[2].id);
  assert.equal(pRemoved.lanes.find(l => l.id === vocalsLaneId).clips.length, 2);

  // Undo / Redo history verification
  const history = createUndoHistory(pLoaded, 3);
  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), false);

  history.push(pMoved);
  history.push(pSplit);
  history.push(pDup);
  assert.equal(history.current(), pDup);
  assert.equal(history.canUndo(), true);

  assert.equal(history.undo(), pSplit);
  assert.equal(history.undo(), pMoved);
  assert.equal(history.canRedo(), true);
  assert.equal(history.redo(), pSplit);

  // Pushing a new branch clears future redo stack
  history.push(pRemoved);
  assert.equal(history.canRedo(), false);
  assert.equal(history.current(), pRemoved);

  // Bounded depth (maxDepth = 3)
  history.push(pTrimmed);
  history.push(pTrimmedUpper);
  let stepsBack = 0;
  while (history.canUndo()) {
    history.undo();
    stepsBack++;
  }
  assert.equal(stepsBack, 3);
});

test('renderProjectMixdown enforces Solo-in-Place, Mute logic, and valid RIFF/WAVE header', async () => {
  const sr = 22050;
  const tone440 = makeToneAudio({ sampleRate: sr, seconds: 0.5, freq: 440, amp: 0.4, channels: 2 });
  const tone1200 = makeToneAudio({ sampleRate: sr, seconds: 0.5, freq: 1200, amp: 0.4, channels: 2 });

  const lane1 = createLane({ id: 'lane1', name: 'Lead 440', role: 'custom', pan: 0, volume: 1.0 });
  const lane2 = createLane({ id: 'lane2', name: 'Synth 1200', role: 'custom', pan: 0, volume: 1.0 });

  let proj = {
    ...createDawProject({ title: 'Solo Mute Test', sampleRate: sr }),
    lanes: [lane1, lane2],
  };
  proj = addClipToLane(proj, 'lane1', { audio: tone440, startSec: 0, fadeInSec: 0, fadeOutSec: 0 });
  proj = addClipToLane(proj, 'lane2', { audio: tone1200, startSec: 0, fadeInSec: 0, fadeOutSec: 0 });

  // Case A: Mute Lane 2 -> only Lane 1 (440 Hz) active
  const projMuted2 = updateLane(proj, 'lane2', { mute: true, solo: false });
  const mixMuted2 = renderProjectMixdown(projMuted2, { targetSampleRate: sr });
  assert.equal(mixMuted2.activeLaneCount, 1);
  assert.equal(mixMuted2.clipCount, 1);
  const mutedMag440 = toneMagnitude(mixMuted2.audio.channels[0], sr, 440);
  const mutedMag1200 = toneMagnitude(mixMuted2.audio.channels[0], sr, 1200);
  assert.ok(mutedMag440 > 0.35, `Expected active 440 Hz tone, got ${mutedMag440}`);
  assert.ok(mutedMag1200 < 1e-4, `Expected muted 1200 Hz silenced, got ${mutedMag1200}`);

  // Case B: Solo Lane 2 (while Lane 1 is unmuted & un-soloed) -> only Lane 2 (1200 Hz) active
  const projSolo2 = updateLane(proj, 'lane2', { solo: true, mute: false });
  const mixSolo2 = renderProjectMixdown(projSolo2, { targetSampleRate: sr });
  assert.equal(mixSolo2.activeLaneCount, 1);
  assert.equal(mixSolo2.clipCount, 1);
  const soloMag440 = toneMagnitude(mixSolo2.audio.channels[0], sr, 440);
  const soloMag1200 = toneMagnitude(mixSolo2.audio.channels[0], sr, 1200);
  assert.ok(soloMag1200 > 0.35, `Expected soloed 1200 Hz tone, got ${soloMag1200}`);
  assert.ok(soloMag440 < 1e-4, `Expected non-solo 440 Hz silenced, got ${soloMag440}`);

  // Case C: Solo + Mute on Lane 2 -> mute wins, 0 active lanes
  const projSoloMute2 = updateLane(projSolo2, 'lane2', { mute: true });
  const mixSoloMute2 = renderProjectMixdown(projSoloMute2, { targetSampleRate: sr });
  assert.equal(mixSoloMute2.activeLaneCount, 0);
  assert.equal(maxAbs(mixSoloMute2.audio.channels[0]), 0);

  // Valid RIFF/WAVE header on exported Blob
  const wavBytes = new Uint8Array(await mixSolo2.blob.arrayBuffer());
  assert.equal(String.fromCharCode(...wavBytes.slice(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...wavBytes.slice(8, 12)), 'WAVE');
  assert.equal(mixSolo2.blob.type, 'audio/wav');
});

test('renderProjectMixdown verifies constant-power panning, sample-rate resampling, and C1 tanh brickwall limiter', () => {
  const tone = makeToneAudio({ sampleRate: 22050, seconds: 0.5, freq: 440, amp: 0.4, channels: 2 });

  // 1. Hard-left panning (pan = -1)
  const leftLane = createLane({ id: 'panL', pan: -1, volume: 1.0 });
  let leftProj = {
    ...createDawProject({ title: 'Pan Left', sampleRate: 22050 }),
    lanes: [leftLane],
  };
  leftProj = addClipToLane(leftProj, 'panL', { audio: tone, startSec: 0, fadeInSec: 0, fadeOutSec: 0 });
  const mixLeft = renderProjectMixdown(leftProj, { targetSampleRate: 22050 });
  assert.ok(rms(mixLeft.audio.channels[0]) > 0.3, 'Hard-left pan must drive L channel');
  assert.ok(maxAbs(mixLeft.audio.channels[1]) < 1e-6, 'Hard-left pan must silence R channel');

  // 2. Hard-right panning (pan = +1)
  const rightProj = updateLane(leftProj, 'panL', { pan: 1 });
  const mixRight = renderProjectMixdown(rightProj, { targetSampleRate: 22050 });
  assert.ok(maxAbs(mixRight.audio.channels[0]) < 1e-6, 'Hard-right pan must silence L channel');
  assert.ok(rms(mixRight.audio.channels[1]) > 0.3, 'Hard-right pan must drive R channel');

  // 3. Resampling 22050 Hz clip into 44100 Hz mixdown
  const centerProj = updateLane(leftProj, 'panL', { pan: 0 });
  const resampledMix = renderProjectMixdown(centerProj, { targetSampleRate: 44100 });
  assert.equal(resampledMix.audio.sampleRate, 44100);
  assert.equal(resampledMix.audio.channels[0].length, 22050);
  assert.ok(Math.abs(resampledMix.durationSec - 0.5) < 0.005);
  assert.ok(
    toneMagnitude(resampledMix.audio.channels[0], 44100, 440) > 0.35,
    '440 Hz tone must survive 22050 -> 44100 resampling'
  );

  // 4. Soft Brickwall Limiter on summed 0.95 + 0.95 = 1.90 peak clips
  const loudClip = makeToneAudio({ sampleRate: 22050, seconds: 0.25, freq: 440, amp: 0.95, channels: 2 });
  const laneA = createLane({ id: 'loudA', pan: 0, volume: 1.0 });
  const laneB = createLane({ id: 'loudB', pan: 0, volume: 1.0 });
  let loudProj = {
    ...createDawProject({ title: 'Limiter Test', sampleRate: 22050 }),
    lanes: [laneA, laneB],
  };
  loudProj = addClipToLane(loudProj, 'loudA', { audio: loudClip, startSec: 0, fadeInSec: 0, fadeOutSec: 0 });
  loudProj = addClipToLane(loudProj, 'loudB', { audio: loudClip, startSec: 0, fadeInSec: 0, fadeOutSec: 0 });

  const limitedMix = renderProjectMixdown(loudProj, { targetSampleRate: 22050 });
  assert.equal(limitedMix.clipped, true);

  let peak = 0;
  for (const ch of limitedMix.audio.channels) {
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i];
      assert.ok(Number.isFinite(v), 'Limited PCM sample must be finite (no NaN/Infinity)');
      const av = Math.abs(v);
      if (av > peak) peak = av;
    }
  }
  assert.ok(peak > 0.95 && peak <= 0.996, `Expected C1 tanh limited peak in (0.95, 0.996], got ${peak}`);

  // Sanity check unused helper imports are also cleanly exercised
  const extraLaneProj = addLane(loudProj, { name: 'FX Return' });
  assert.equal(extraLaneProj.lanes.length, 3);
  const customClip = createClip({ name: 'Empty', durationSec: 0.5 });
  assert.equal(customClip.durationSec, 0.5);
});

// ── Adversarial Regression Suite (Pillar 4 Wave B Hardening) ─────────────────

test('P4-C3 & P4-H4: 9-frame ring buffer STFT achieves < -100 dB fidelity, handles mismatched L/R + NaN + silence, and honors AbortSignal', async () => {
  // 1. Exact reconstruction fidelity < -100 dB
  const sr = 22050;
  const stereo = makeToneAudio({ sampleRate: sr, seconds: 1.2, freq: 520, amp: 0.45, channels: 2 });
  const cleanRes = await separateStemsSpectralHpss(stereo);
  assert.ok(
    cleanRes.qualityMetrics.reconstructionErrorDb < -100,
    `Expected ring-buffer reconstruction < -100 dB, got ${cleanRes.qualityMetrics.reconstructionErrorDb} dB`
  );

  // 2. Mismatched L/R channel lengths + injected NaN/Infinity must never produce NaN outputs
  const misL = new Float32Array(4410);
  const misR = new Float32Array(3000);
  for (let i = 0; i < misL.length; i++) misL[i] = Math.sin((2 * Math.PI * 300 * i) / sr) * 0.4;
  for (let i = 0; i < misR.length; i++) misR[i] = Math.sin((2 * Math.PI * 600 * i) / sr) * 0.4;
  misL[100] = Number.NaN;
  misR[250] = Number.POSITIVE_INFINITY;

  const misRes = await separateStemsSpectralHpss({ sampleRate: sr, channels: [misL, misR] });
  for (const id of STEM_IDS) {
    const st = misRes.stems[id];
    assert.equal(st.channels[0].length, 3000, `${id} L must clamp to shortest channel length`);
    assert.equal(st.channels[1].length, 3000, `${id} R must clamp to shortest channel length`);
    for (let i = 0; i < 3000; i++) {
      assert.ok(Number.isFinite(st.channels[0][i]), `${id} L[${i}] must be finite`);
      assert.ok(Number.isFinite(st.channels[1][i]), `${id} R[${i}] must be finite`);
    }
  }
  assert.ok(Number.isFinite(misRes.qualityMetrics.reconstructionErrorDb));

  // 3. Pure silence must report -150 dB (zero residual), NOT 0 dB fake error
  const silent = { sampleRate: sr, channels: [new Float32Array(2205), new Float32Array(2205)] };
  const silentRes = await separateStemsSpectralHpss(silent);
  assert.equal(silentRes.qualityMetrics.reconstructionErrorDb, -150);
  assert.equal(maxAbs(silentRes.stems.vocals.channels[0]), 0);

  // 4. AbortSignal cancels mid-separation with AbortError (and rejects when pre-aborted)
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => separateStemsSpectralHpss(stereo, { signal: preAborted.signal }),
    (err) => err?.name === 'AbortError'
  );

  const midAbort = new AbortController();
  let progressCalls = 0;
  await assert.rejects(
    () =>
      separateStemsSpectralHpss(stereo, {
        signal: midAbort.signal,
        onProgress: () => {
          progressCalls++;
          if (progressCalls >= 1) midAbort.abort();
        },
      }),
    (err) => err?.name === 'AbortError'
  );

  // 5. Invalid sampleRate fails closed
  await assert.rejects(() =>
    separateStemsSpectralHpss({ sampleRate: Number.NaN, channels: [new Float32Array(100)] })
  );
  await assert.rejects(() =>
    separateStemsSpectralHpss({ sampleRate: 0, channels: [new Float32Array(100)] })
  );
});

test('P4-C4: ComfyUI Demucs (Bass, Drums, Other, Vocals) slot mapping never scrambles stems, nodeInfo recovers after offline, and explicit comfy_demucs fails closed', async () => {
  const demucsInfo = { output_name: ['Bass', 'Drums', 'Other', 'Vocals'] };

  // 1. Standard neutral slot_0..3 filenames in Demucs output order
  const neutralOutputs = [
    { kind: 'audio', filename: 'audio/stems/slot_0_00001_.flac', tag: 'REAL_BASS' },
    { kind: 'audio', filename: 'audio/stems/slot_1_00001_.flac', tag: 'REAL_DRUMS' },
    { kind: 'audio', filename: 'audio/stems/slot_2_00001_.flac', tag: 'REAL_OTHER' },
    { kind: 'audio', filename: 'audio/stems/slot_3_00001_.flac', tag: 'REAL_VOCALS' },
  ];
  const mappedNeutral = matchComfyStemOutputs(neutralOutputs, demucsInfo);
  assert.equal(mappedNeutral.bass.tag, 'REAL_BASS');
  assert.equal(mappedNeutral.drums.tag, 'REAL_DRUMS');
  assert.equal(mappedNeutral.other.tag, 'REAL_OTHER');
  assert.equal(mappedNeutral.vocals.tag, 'REAL_VOCALS');

  // 2. Even if ComfyUI returns output array in scrambled node order, slot_N prefix pins exact output_name
  const scrambledOutputs = [neutralOutputs[3], neutralOutputs[0], neutralOutputs[2], neutralOutputs[1]];
  const mappedScrambled = matchComfyStemOutputs(scrambledOutputs, demucsInfo);
  assert.equal(mappedScrambled.bass.tag, 'REAL_BASS');
  assert.equal(mappedScrambled.drums.tag, 'REAL_DRUMS');
  assert.equal(mappedScrambled.other.tag, 'REAL_OTHER');
  assert.equal(mappedScrambled.vocals.tag, 'REAL_VOCALS');

  // 3. nodeInfo does NOT cache null permanently when ComfyUI starts offline then comes online
  const originalFetch = globalThis.fetch;
  let online = false;
  const testNode = `TestStemNode_${Date.now()}`;
  globalThis.fetch = async (url) => {
    if (!online) throw new Error('ECONNREFUSED');
    if (String(url).includes(`/object_info/${testNode}`)) {
      return {
        ok: true,
        json: async () => ({ [testNode]: { output_name: ['Bass', 'Drums', 'Other', 'Vocals'] } }),
      };
    }
    return { ok: false, json: async () => ({}) };
  };
  try {
    const offlineInfo = await nodeInfo(testNode);
    assert.equal(offlineInfo, null, 'Offline ComfyUI should return null');

    online = true;
    const recoveredInfo = await nodeInfo(testNode);
    assert.ok(recoveredInfo, 'Coming online later must NOT be blocked by cached null');
    assert.deepEqual(recoveredInfo.output_name, ['Bass', 'Drums', 'Other', 'Vocals']);

    // 4. Explicit engine='comfy_demucs' must throw clearly when ComfyUI is offline (never silent fallback)
    online = false;
    const tone = makeToneAudio({ sampleRate: 22050, seconds: 0.25, freq: 440, amp: 0.3, channels: 2 });
    await assert.rejects(
      () => separateAudioStems(tone, { engine: 'comfy_demucs' }),
      /unavailable|offline/i
    );

    // 5. Unknown engine fails closed
    await assert.rejects(
      () => separateAudioStems(tone, { engine: 'bogus_engine' }),
      /Unknown stem separation engine/i
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('P4-H1: W3C Stereo Panning folds opposite channel cleanly on hard-pan and prevents +3.01 dB boost on mono center', () => {
  const sr = 22050;
  const n = Math.round(sr * 0.25);

  // 1. Stereo clip with R-only audio (L = 0, R = 0.5 sine) panned hard-left (pan = -1)
  const silentL = new Float32Array(n);
  const activeR = new Float32Array(n);
  for (let i = 0; i < n; i++) activeR[i] = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.5;
  const rOnlyClip = { sampleRate: sr, channels: [silentL, activeR] };

  let projLeft = {
    ...createDawProject({ title: 'W3C Pan R->L', sampleRate: sr }),
    lanes: [createLane({ id: 'l1', pan: -1, volume: 1.0 })],
  };
  projLeft = addClipToLane(projLeft, 'l1', { audio: rOnlyClip, startSec: 0, fadeInSec: 0, fadeOutSec: 0 });
  const mixLeft = renderProjectMixdown(projLeft);
  assert.ok(
    toneMagnitude(mixLeft.audio.channels[0], sr, 440) > 0.45,
    'Hard-left pan on stereo R-only clip must fold R into L (NOT drop to silence)'
  );
  assert.ok(maxAbs(mixLeft.audio.channels[1]) < 1e-6, 'Hard-left pan must silence R output');

  // 2. Stereo clip with L-only audio panned hard-right (pan = +1)
  const lOnlyClip = { sampleRate: sr, channels: [activeR.slice(), silentL.slice()] };
  let projRight = {
    ...createDawProject({ title: 'W3C Pan L->R', sampleRate: sr }),
    lanes: [createLane({ id: 'l2', pan: 1, volume: 1.0 })],
  };
  projRight = addClipToLane(projRight, 'l2', { audio: lOnlyClip, startSec: 0, fadeInSec: 0, fadeOutSec: 0 });
  const mixRight = renderProjectMixdown(projRight);
  assert.ok(maxAbs(mixRight.audio.channels[0]) < 1e-6, 'Hard-right pan must silence L output');
  assert.ok(
    toneMagnitude(mixRight.audio.channels[1], sr, 440) > 0.45,
    'Hard-right pan on stereo L-only clip must fold L into R'
  );

  // 3. Mono clip at center (pan = 0) uses standard -3 dB equal-power (cos(pi/4) = 0.7071), NO +3.01 dB boost
  const monoClip = makeToneAudio({ sampleRate: sr, seconds: 0.25, freq: 440, amp: 0.8, channels: 1 });
  let projMono = {
    ...createDawProject({ title: 'W3C Mono Center', sampleRate: sr }),
    lanes: [createLane({ id: 'm1', pan: 0, volume: 1.0 })],
  };
  projMono = addClipToLane(projMono, 'm1', { audio: monoClip, startSec: 0, fadeInSec: 0, fadeOutSec: 0 });
  const mixMono = renderProjectMixdown(projMono);
  const expectedMonoPeak = 0.8 * Math.SQRT1_2;
  assert.ok(
    Math.abs(maxAbs(mixMono.audio.channels[0]) - expectedMonoPeak) < 0.01,
    `Expected mono center peak ~${expectedMonoPeak.toFixed(4)}, got ${maxAbs(mixMono.audio.channels[0])}`
  );
  assert.equal(mixMono.clipped, false, '0.8 mono at center must NOT clip');
});

test('P4-H2: Master DSP Polish preserves t=0 transient, reports clipped=true accurately, and caps makeup gain on silence/quiet audio', () => {
  const sr = 22050;
  const n = Math.round(sr * 0.5);

  // 1. Opening transient at sample 0 must NOT be chopped to 0 when applyMasterDsp: true
  const transientL = new Float32Array(n).fill(0.5);
  const transientR = new Float32Array(n).fill(0.5);
  let proj = {
    ...createDawProject({ title: 'Transient Preserve', sampleRate: sr }),
    lanes: [createLane({ id: 'tr', pan: 0, volume: 1.0 })],
  };
  proj = addClipToLane(proj, 'tr', {
    audio: { sampleRate: sr, channels: [transientL, transientR] },
    startSec: 0,
    fadeInSec: 0,
    fadeOutSec: 0,
  });
  const polished = renderProjectMixdown(proj, { applyMasterDsp: true });
  assert.ok(
    Math.abs(polished.audio.channels[0][0]) > 0.3,
    `Opening sample at t=0 must be preserved (got ${polished.audio.channels[0][0]})`
  );

  // 2. Clipped raw mix (0.95 + 0.95 = 1.90) with applyMasterDsp: true must still report clipped: true
  const loud = makeToneAudio({ sampleRate: sr, seconds: 0.25, freq: 440, amp: 0.95, channels: 2 });
  let hotProj = {
    ...createDawProject({ title: 'Hot Polish', sampleRate: sr }),
    lanes: [createLane({ id: 'h1' }), createLane({ id: 'h2' })],
  };
  hotProj = addClipToLane(hotProj, 'h1', { audio: loud, startSec: 0, fadeInSec: 0, fadeOutSec: 0 });
  hotProj = addClipToLane(hotProj, 'h2', { audio: loud, startSec: 0, fadeInSec: 0, fadeOutSec: 0 });
  const hotPolished = renderProjectMixdown(hotProj, { applyMasterDsp: true });
  assert.equal(hotPolished.clipped, true, 'clipped must be measured BEFORE applyDspMastering normalization');

  // 3. Near-silence (< 1e-4) must NOT be blasted to -0.54 dB
  const tinyNoise = makeToneAudio({ sampleRate: sr, seconds: 0.2, freq: 440, amp: 2e-5, channels: 2 });
  const tinyMastered = applyDspMastering(tinyNoise, { fadeInSec: 0, fadeOutSec: 0 });
  assert.ok(
    maxAbs(tinyMastered.channels[0]) < 1e-3,
    `Near-silence must not be normalized up (got ${maxAbs(tinyMastered.channels[0])})`
  );

  // 4. Very quiet mix (0.005) capped at max +18 dB makeup gain (~7.943x -> <= 0.045, NOT 0.94)
  const quiet = makeToneAudio({ sampleRate: sr, seconds: 0.2, freq: 440, amp: 0.005, channels: 2 });
  const quietMastered = applyDspMastering(quiet, { fadeInSec: 0, fadeOutSec: 0 });
  assert.ok(
    maxAbs(quietMastered.channels[0]) < 0.06,
    `Quiet mix makeup gain must be capped at +18 dB (got ${maxAbs(quietMastered.channels[0])})`
  );
});

test('P4-H5/H6/H7/H8/M1/M2: Overlapping fades, short <0.05s clips, project.sampleRate=48000, waveformPeaks tail, NaN fallbacks & no-op identity', () => {
  const sr = 48000;

  // 1. Overlapping fades (fadeIn + fadeOut > durationSec) scale proportionally and stay continuous
  const dcLen = Math.round(sr * 0.4);
  const dcAudio = { sampleRate: sr, channels: [new Float32Array(dcLen).fill(0.5), new Float32Array(dcLen).fill(0.5)] };
  let fadeProj = {
    ...createDawProject({ title: '48k Overlapping Fades', sampleRate: sr }),
    lanes: [createLane({ id: 'f1' })],
  };
  fadeProj = addClipToLane(fadeProj, 'f1', {
    audio: dcAudio,
    startSec: 0,
    fadeInSec: 0.6,
    fadeOutSec: 0.6,
  });

  // Also tests M1: targetSampleRate omitted -> respects project.sampleRate = 48000
  const fadeMix = renderProjectMixdown(fadeProj);
  assert.equal(fadeMix.audio.sampleRate, 48000, 'renderProjectMixdown must respect project.sampleRate = 48000');
  const ch = fadeMix.audio.channels[0];
  assert.ok(Math.abs(ch[0]) < 1e-4, 'Fade-in starts at 0');
  assert.ok(Math.abs(ch[ch.length - 1]) < 1e-4, 'Fade-out ends at 0');
  const midSample = ch[Math.floor(ch.length / 2)];
  assert.ok(midSample > 0.45 && midSample <= 0.501, `Midpoint of proportional 50/50 fade must peak near 0.5, got ${midSample}`);

  // 2. Short clip (< 0.05s = 10ms) must NEVER be inflated by createClip or trimClip
  const shortAudio = makeToneAudio({ sampleRate: 22050, seconds: 0.01, freq: 1000, amp: 0.5, channels: 2 });
  let shortProj = createDawProject({ title: 'Short Clip', sampleRate: 22050 });
  const laneId = shortProj.lanes[0].id;
  shortProj = addClipToLane(shortProj, laneId, { audio: shortAudio, startSec: 0 });
  const shortClip = shortProj.lanes[0].clips[0];
  assert.ok(shortClip.durationSec <= 0.011, `createClip must not inflate 10ms clip (got ${shortClip.durationSec})`);
  const trimmedShort = trimClip(shortProj, laneId, shortClip.id, { durationSec: 0.5 });
  assert.ok(
    trimmedShort.lanes[0].clips[0].durationSec <= 0.011,
    `trimClip must not inflate 10ms clip (got ${trimmedShort.lanes[0].clips[0].durationSec})`
  );

  // 3. projectAudioEndSec returns unpadded duration (< 4s) to prevent EOF playback deadlock
  assert.ok(projectAudioEndSec(fadeProj) < 1.0);
  assert.equal(projectDurationSec(fadeProj), 4);

  // 4. moveClip / trimClip / updateLane / updateClip preserve exact project identity on no-ops
  const clipId = fadeProj.lanes[0].clips[0].id;
  assert.equal(
    moveClip(fadeProj, { fromLaneId: 'f1', toLaneId: 'f1', clipId, startSec: 0 }),
    fadeProj,
    'No-op moveClip must return exact same project reference'
  );
  assert.equal(
    trimClip(fadeProj, 'f1', clipId, { startSec: 0, trimStartSec: 0, durationSec: fadeProj.lanes[0].clips[0].durationSec }),
    fadeProj,
    'No-op trimClip must return exact same project reference'
  );
  assert.equal(updateLane(fadeProj, 'f1', { volume: 1.0, pan: 0 }), fadeProj);
  assert.equal(updateClip(fadeProj, 'f1', clipId, { gain: 1.0 }), fadeProj);

  // 5. waveformPeaks covers the full tail (no floor-truncation blind spot)
  const tailArr = new Float32Array(1000);
  tailArr[999] = 0.9;
  const peaks = waveformPeaks({ sampleRate: 22050, channels: [tailArr] }, 600);
  assert.ok(peaks[599] > 0.85, `Last waveform bucket must detect tail sample 999 (got ${peaks[599]})`);

  // 6. NaN fallbacks in createLane / createClip + 2ms micro-fade on split
  const nanLane = createLane({ volume: Number.NaN, pan: Number.NaN });
  assert.equal(nanLane.volume, 1.0);
  assert.equal(nanLane.pan, 0);
  const zeroVolLane = createLane({ volume: 0 });
  assert.equal(zeroVolLane.volume, 0);
  const nanClip = createClip({ gain: Number.NaN, fadeInSec: Number.NaN, durationSec: 1.0 });
  assert.equal(nanClip.gain, 1.0);
  assert.equal(nanClip.fadeInSec, 0.02);

  const splitRes = splitClipAtPlayhead(fadeProj, 'f1', clipId, 0.2);
  assert.equal(splitRes.lanes[0].clips[0].fadeOutSec, 0.002);
  assert.equal(splitRes.lanes[0].clips[1].fadeInSec, 0.002);
});

test('P4-C2 & P4-H6: createDawTransport prunes deleted lanes (zero ghost audio), caches AudioBuffers, and interpolates mid-fade-out seeks', () => {
  const createdBuffers = [];
  const gainNodes = [];
  const sources = [];

  class FakeAudioParam {
    constructor(initial = 1) {
      this.value = initial;
      this.events = [];
    }
    setValueAtTime(v, t) {
      this.value = v;
      this.events.push({ op: 'set', v, t });
    }
    linearRampToValueAtTime(v, t) {
      this.events.push({ op: 'ramp', v, t });
    }
    setTargetAtTime(v, t) {
      this.value = v;
      this.events.push({ op: 'target', v, t });
    }
  }

  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.destination = { kind: 'dest' };
    }
    createGain() {
      const node = {
        gain: new FakeAudioParam(1),
        connected: true,
        connect() { this.connected = true; },
        disconnect() { this.connected = false; },
      };
      gainNodes.push(node);
      return node;
    }
    createStereoPanner() {
      return {
        pan: new FakeAudioParam(0),
        connected: true,
        connect() { this.connected = true; },
        disconnect() { this.connected = false; },
      };
    }
    createBuffer(chCount, len, sr) {
      const channels = Array.from({ length: chCount }, () => new Float32Array(len));
      const buf = {
        numberOfChannels: chCount,
        length: len,
        sampleRate: sr,
        getChannelData: (c) => channels[c],
      };
      createdBuffers.push(buf);
      return buf;
    }
    createBufferSource() {
      const src = {
        buffer: null,
        stopped: false,
        connected: false,
        connect() { this.connected = true; },
        disconnect() { this.connected = false; },
        start() {},
        stop() { this.stopped = true; },
      };
      sources.push(src);
      return src;
    }
    close() {
      this.state = 'closed';
      return Promise.resolve();
    }
  }

  const prevWindow = globalThis.window;
  globalThis.window = { AudioContext: FakeAudioContext };

  try {
    const toneA = makeToneAudio({ sampleRate: 22050, seconds: 2.0, freq: 440, amp: 0.4, channels: 2 });
    const toneB = makeToneAudio({ sampleRate: 22050, seconds: 2.0, freq: 880, amp: 0.4, channels: 2 });

    let proj = {
      ...createDawProject({ title: 'Live Ghost Test', sampleRate: 22050 }),
      lanes: [createLane({ id: 'laneA' }), createLane({ id: 'laneB' })],
    };
    proj = addClipToLane(proj, 'laneA', { audio: toneA, startSec: 0, fadeInSec: 0, fadeOutSec: 1.0, gain: 0.8 });
    proj = addClipToLane(proj, 'laneB', { audio: toneB, startSec: 0, fadeInSec: 0, fadeOutSec: 0 });

    const transport = createDawTransport();

    // 1. Seek inside laneA's fade-out (clip 0..2s, fadeOut = 1.0s, seek at 1.5s -> 50% of 0.8 = 0.4)
    transport.play(proj, 1.5);
    assert.equal(transport.isPlaying(), true);
    assert.equal(createdBuffers.length, 2);

    // Find clipGainNode for laneA (gainNodes order: masterGain, laneA gain, clipA gain, laneB gain, clipB gain)
    const clipAGain = gainNodes[2];
    assert.ok(clipAGain.gain.events.length >= 2);
    assert.equal(clipAGain.gain.events[0].op, 'set');
    assert.ok(
      Math.abs(clipAGain.gain.events[0].v - 0.4) < 1e-6,
      `Mid-fade-out seek at 50% must start at 0.4 gain, got ${clipAGain.gain.events[0].v}`
    );
    assert.equal(clipAGain.gain.events[1].op, 'ramp');
    assert.equal(clipAGain.gain.events[1].v, 0);

    // 2. Delete laneB while playing and call updateMixer -> laneB gainNode disconnected & source stopped (no ghost audio!)
    const laneBGain = gainNodes[3];
    const sourceB = sources[1];
    const projWithoutB = removeLane(proj, 'laneB');
    transport.updateMixer(projWithoutB);
    assert.equal(laneBGain.connected, false, 'Deleted lane gainNode must be disconnected');
    assert.equal(laneBGain.gain.value, 0, 'Deleted lane gain must be muted to 0');
    assert.equal(sourceB.stopped, true, 'Deleted lane active source must be stopped');

    // 3. Replaying same project reuses WeakMap AudioBuffer cache (zero redundant createBuffer calls)
    const bufCountBefore = createdBuffers.length;
    transport.play(projWithoutB, 0);
    assert.equal(createdBuffers.length, bufCountBefore, 'AudioBuffer cache must avoid reallocating unchanged clip audio');

    transport.dispose();
  } finally {
    globalThis.window = prevWindow;
  }
});
