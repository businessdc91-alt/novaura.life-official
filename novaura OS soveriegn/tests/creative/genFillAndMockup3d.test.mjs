import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
  buildComfyInpaintWorkflow,
  generateInpaintCandidates,
} from '../../src/services/media/pixEngine.js';
import {
  computeInpaintContextBox,
  runContentAwareInpaint,
  runGenerativeFill,
  commitGenerativeFillVariation,
} from '../../src/creative/generativeFill.js';
import { createStudioStore } from '../../src/creative/studioStore.js';
import { createSelection, rectSelectionData } from '../../src/creative/selection.js';
import { updateSecurityPolicy, getSecurityPolicy } from '../../src/services/security/complianceService.js';
import {
  MOCKUP_3D_MODELS,
  MOCKUP_LIGHTING_PRESETS,
  buildMockupProductGroup,
} from '../../src/services/media/mockup3dEngine.js';
import { muxWebmVideo } from '../../src/services/media/webmMuxer.js';

test('1. buildComfyInpaintWorkflow wires LoadImage base + mask -> ImageToMask -> VAEEncodeForInpaint -> RepeatLatentBatch', () => {
  const wf = buildComfyInpaintWorkflow({
    prompt: 'cyberpunk plasma blade',
    imageFilename: 'base.png',
    maskFilename: 'mask.png',
    growMaskBy: 8,
    denoise: 0.9,
    batchSize: 3,
    checkpointName: 'sdxl_inpaint.safetensors',
  });

  assert.equal(wf['10'].class_type, 'LoadImage');
  assert.equal(wf['10'].inputs.image, 'base.png');
  assert.equal(wf['11'].class_type, 'LoadImage');
  assert.equal(wf['11'].inputs.image, 'mask.png');
  assert.equal(wf['12'].class_type, 'ImageToMask');
  assert.equal(wf['13'].class_type, 'VAEEncodeForInpaint');
  assert.equal(wf['13'].inputs.grow_mask_by, 8);
  assert.equal(wf['14'].class_type, 'RepeatLatentBatch');
  assert.equal(wf['14'].inputs.amount, 3);
  assert.deepEqual(wf['3'].inputs.latent_image, ['14', 0]);
});

test('2. computeInpaintContextBox pads selection bounds cleanly and clamps to canvas edges', () => {
  const centerBox = computeInpaintContextBox({ x: 400, y: 300, w: 100, h: 100 }, 1920, 1080);
  assert.ok(centerBox.x < 400 && centerBox.y < 300);
  assert.ok(centerBox.w >= 128 && centerBox.h >= 128);
  assert.ok(centerBox.x + centerBox.w <= 1920);

  const cornerBox = computeInpaintContextBox({ x: 0, y: 0, w: 40, h: 40 }, 100, 100, { minSide: 64 });
  assert.equal(cornerBox.x, 0);
  assert.equal(cornerBox.y, 0);
  assert.ok(cornerBox.w >= 64 && cornerBox.w <= 100);
});

test('3. Pure-CPU Content-Aware Heal erases a bright red defect seamlessly into its sky-blue backdrop while keeping exterior untouched', () => {
  const w = 64;
  const h = 64;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const mask = new Uint8ClampedArray(w * h);

  // Fill entire 64x64 with sky-blue (40, 160, 240), and paint an unwanted bright red square in center [22..41]
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const p = idx * 4;
      const inDefect = x >= 22 && x < 42 && y >= 22 && y < 42;
      if (inDefect) {
        rgba[p] = 250; rgba[p + 1] = 20; rgba[p + 2] = 20; rgba[p + 3] = 255;
        mask[idx] = 255;
      } else {
        rgba[p] = 40; rgba[p + 1] = 160; rgba[p + 2] = 240; rgba[p + 3] = 255;
      }
    }
  }

  const healed = runContentAwareInpaint(rgba, mask, w, h, { prompt: '', variation: 0, iterations: 48 });

  // Center pixel (32, 32) should converge from red (250,20,20) straight into sky-blue (~40,160,240)
  const cp = (32 * w + 32) * 4;
  assert.ok(healed[cp] < 85, `Expected healed red channel < 85, got ${healed[cp]}`);
  assert.ok(healed[cp + 1] > 125, `Expected healed green channel > 125, got ${healed[cp + 1]}`);
  assert.ok(healed[cp + 2] > 205, `Expected healed blue channel > 205, got ${healed[cp + 2]}`);

  // Exterior pixel (4, 4) MUST remain 100% untouched byte-for-byte
  const ep = (4 * w + 4) * 4;
  assert.equal(healed[ep], 40);
  assert.equal(healed[ep + 1], 160);
  assert.equal(healed[ep + 2], 240);
});

test('4. Prompt-guided Concept Fill synthesizes distinct themed variations without leaking outside the mask', () => {
  const w = 48;
  const h = 48;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const mask = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 20; rgba[i * 4 + 1] = 24; rgba[i * 4 + 2] = 36; rgba[i * 4 + 3] = 255;
  }
  for (let y = 12; y < 36; y++) {
    for (let x = 12; x < 36; x++) mask[y * w + x] = 255;
  }

  const v0 = runContentAwareInpaint(rgba, mask, w, h, { prompt: 'glowing golden sun crown', variation: 0 });
  const v1 = runContentAwareInpaint(rgba, mask, w, h, { prompt: 'glowing golden sun crown', variation: 1 });

  const cp = (24 * w + 24) * 4;
  assert.ok(v0[cp] > 150, `Expected warm golden red channel > 150, got ${v0[cp]}`);
  assert.ok(v0[cp] > v0[cp + 2], 'Golden fill should be warmer than blue channel');

  let diffs = 0;
  for (let i = 0; i < v0.length; i++) if (v0[i] !== v1[i]) diffs++;
  assert.ok(diffs > 200, 'Variation 0 and Variation 1 should produce distinct pixel details');
});

test('5. Generative Fill commits a non-destructive feathered masked layer in Creative Studio with atomic Ctrl+Z / Ctrl+Y undo', async () => {
  const store = createStudioStore();
  store.newDocument({ name: 'GenFillTest', width: 256, height: 256, background: 'white' });
  const session = store.active();
  const initialLayerCount = session.doc.layers.length;

  // Apply rectangular marquee selection
  const selData = rectSelectionData(256, 256, { x: 64, y: 64, w: 96, h: 96 });
  session.doc.selection = createSelection(256, 256, selData);

  const res = await runGenerativeFill({
    session,
    prompt: 'glowing cyan plasma crystal',
    provider: 'content_aware',
    count: 2,
    featherPx: 6,
  });
  assert.equal(res.variations.length, 2);
  assert.ok(res.variations[0].featheredMask.length === res.variations[0].box.w * res.variations[0].box.h);

  const commit = commitGenerativeFillVariation(session, res.variations[0], { prompt: 'glowing cyan plasma crystal', tab: 'photo' });
  assert.equal(commit.ok, true);
  assert.equal(session.doc.layers.length, initialLayerCount + 1);
  assert.ok(commit.layer.mask, 'Committed Generative Fill layer must have an attached feathered Layer Mask');
  assert.ok(session.doc.buffers.has(commit.layer.bufferId));
  assert.ok(session.doc.buffers.has(commit.layer.mask.bufferId));

  // Single atomic Undo must remove both the layer AND its mask buffer
  session.history.undo();
  assert.equal(session.doc.layers.length, initialLayerCount);
  assert.equal(session.doc.buffers.has(commit.layer.mask.bufferId), false);

  // Redo restores both cleanly
  session.history.redo();
  assert.equal(session.doc.layers.length, initialLayerCount + 1);
  assert.equal(session.doc.buffers.has(commit.layer.mask.bufferId), true);
});

test('6. Cloud Generative Fill respects Sovereign Air-Gap Lock', async () => {
  const prev = getSecurityPolicy();
  updateSecurityPolicy({ airGappedAiOnly: true });
  try {
    await assert.rejects(
      () => generateInpaintCandidates({
        provider: 'gemini',
        baseImageUrl: 'data:image/png;base64,iVBORw0KGgo=',
        maskImageUrl: 'data:image/png;base64,iVBORw0KGgo=',
        prompt: 'test',
        apiKey: 'AIzaTestKey',
      }),
      /Air-Gapped/i
    );
  } finally {
    updateSecurityPolicy({ airGappedAiOnly: prev.airGappedAiOnly });
  }
});

test('7. Three.js 3D Product Mockup catalog & pure procedural geometries build cleanly', () => {
  assert.equal(MOCKUP_3D_MODELS.length, 6);
  assert.equal(MOCKUP_LIGHTING_PRESETS.length, 4);

  const dummyTex = new THREE.DataTexture(new Uint8Array([0, 220, 255, 255]), 1, 1);
  dummyTex.needsUpdate = true;

  for (const id of ['booster_pack', 'apparel_tee', 'framed_poster']) {
    const grp = buildMockupProductGroup({ modelId: id, artTexture: dummyTex, bodyColor: '#0f172a', holoSheen: true });
    assert.ok(grp instanceof THREE.Group, `${id} should return a THREE.Group`);
    assert.ok(grp.children.length >= 3, `${id} should assemble multi-part 3D meshes`);
  }
});

test('8. muxWebmVideo encodes standards-compliant EBML WebM header, Tracks, finite Duration & SimpleBlocks', () => {
  const bytes = muxWebmVideo({
    width: 720,
    height: 540,
    fps: 24,
    codecId: 'V_VP9',
    frames: [
      { data: new Uint8Array([0x82, 0x49, 0x83, 0x42, 0x00, 0x01]), timestampMs: 0, isKeyFrame: true },
      { data: new Uint8Array([0x86, 0x01, 0x02, 0x03]), timestampMs: 42, isKeyFrame: false },
      { data: new Uint8Array([0x82, 0x49, 0x83, 0x42, 0x00, 0x02]), timestampMs: 1000, isKeyFrame: true },
    ],
  });
  // EBML magic bytes: 0x1A 0x45 0xDF 0xA3
  assert.deepEqual([...bytes.slice(0, 4)], [0x1a, 0x45, 0xdf, 0xa3]);
  const ascii = Buffer.from(bytes).toString('latin1');
  assert.ok(ascii.includes('webm'), 'WebM DocType must be present');
  assert.ok(ascii.includes('V_VP9'), 'V_VP9 CodecID must be present');
  assert.ok(ascii.includes('NovAura Sovereign WebM Muxer'), 'MuxingApp header must be present');
  assert.ok(bytes.byteLength > 140, 'Muxed WebM must contain Segment, Info, Tracks & Clusters');
});

test('9. Unknown Generative Fill provider fails closed (never falls through to OpenAI) & MAX_SIDE clamp refuses sheared buffers', async () => {
  const { applyGenerativeFillLayer } = await import('../../src/creative/edits.js');
  const { MAX_SIDE } = await import('../../src/creative/surface.js');
  const prev = getSecurityPolicy();
  updateSecurityPolicy({ airGappedAiOnly: false });
  try {
    await assert.rejects(
      () => generateInpaintCandidates({
        provider: 'unknown_bogus_provider',
        baseImageUrl: 'data:image/png;base64,iVBORw0KGgo=',
        maskImageUrl: 'data:image/png;base64,iVBORw0KGgo=',
        prompt: 'test',
      }),
      /Unsupported Generative Fill provider/i
    );
  } finally {
    updateSecurityPolicy({ airGappedAiOnly: prev.airGappedAiOnly });
  }

  // Oversized width > MAX_SIDE must refuse cleanly instead of clamping width & shearing rows
  const store = createStudioStore();
  store.newDocument({ name: 'Shear Guard', width: 64, height: 64 });
  const session = store.active();
  const refused = applyGenerativeFillLayer(session, {
    rgba: new Uint8ClampedArray(64 * 4),
    width: MAX_SIDE + 20,
    height: 4,
    x: 0,
    y: 0,
  });
  assert.equal(refused.ok, false, 'Oversized width > MAX_SIDE must be refused without row shear');
});

test('10. Offline creative prompt flags non-AI heuristic concept honestly & sculpted 3D tee builds multi-part garment', async () => {
  const store = createStudioStore();
  store.newDocument({ name: 'Honesty Check', width: 96, height: 96 });
  const session = store.active();
  session.doc.selection = createSelection(96, 96, rectSelectionData(96, 96, { x: 20, y: 20, w: 32, h: 32 }));
  const { variations } = await runGenerativeFill({
    session,
    prompt: 'glowing cyan crystal',
    provider: 'content_aware',
    count: 1,
  });
  assert.equal(variations.length, 1);
  assert.equal(variations[0].isHeuristicConcept, true);
  assert.match(variations[0].label, /Offline Gradient Concept|Non-AI/i);

  const dummyTex = new THREE.DataTexture(new Uint8Array([0, 220, 255, 255]), 1, 1);
  dummyTex.needsUpdate = true;
  const tee = buildMockupProductGroup({ modelId: 'apparel_tee', artTexture: dummyTex, bodyColor: '#111827' });
  // Sculpted torso, inner lining, shoulder yoke, hem rib, 2 sleeve groups, curved collar, chest print = 8 parts
  assert.ok(tee.children.length >= 7, `Expected sculpted multi-part tee (>=7 children), got ${tee.children.length}`);
});
