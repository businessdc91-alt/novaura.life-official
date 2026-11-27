import test from 'node:test';
import assert from 'node:assert/strict';

import {
  renderTcgSpotUvFoilMask,
  SPOT_UV_MODES,
  PRINT_SPECS,
} from '../../src/services/print/printEngine.js';
import {
  synthesizeBrandThemePcm,
  pickGenreProfile,
} from '../../src/services/venture/brandAudioSynth.js';
import {
  buildDeterministicVentureBlueprint,
  architectVentureBlueprint,
  runAutonomousVenturePipeline,
  cascadeVentureBlueprintEdit,
  buildMasterLaunchKitZip,
} from '../../src/services/venture/ventureOrchestrator.js';

function createRecordingCanvas() {
  const ops = [];
  const puts = [];
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    scale() {},
    clip() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    arcTo() {},
    arc() {},
    fillRect(x, y, w, h) { ops.push({ op: 'fillRect', fillStyle: this.fillStyle, x, y, w, h }); },
    strokeRect(x, y, w, h) { ops.push({ op: 'strokeRect', strokeStyle: this.strokeStyle, x, y, w, h }); },
    fill() { ops.push({ op: 'fill', fillStyle: this.fillStyle }); },
    stroke() { ops.push({ op: 'stroke', strokeStyle: this.strokeStyle }); },
    fillText(text) { ops.push({ op: 'fillText', fillStyle: this.fillStyle, text }); },
    measureText(text) { return { width: String(text || '').length * 14 }; },
    drawImage() {},
    // Hands back what a real canvas does after drawing: anti-aliased gray and
    // translucent edge pixels between the black and white areas.
    getImageData(x, y, w, h) {
      const edge = [[0, 0, 0, 255], [255, 255, 255, 255], [128, 128, 128, 255], [40, 40, 40, 255], [230, 230, 230, 255], [255, 255, 255, 90]];
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i++) data.set(edge[i % edge.length], i * 4);
      return { width: w, height: h, data };
    },
    putImageData(img, x, y) { puts.push({ img, x, y }); },
  };
  return {
    width: 0,
    height: 0,
    ops,
    puts,
    getContext: () => ctx,
  };
}

function createInMemoryDb() {
  const tables = {};
  const names = [
    'documents', 'memories', 'media_library', 'card_decks', 'music_tracks', 'media_blobs',
    'commerce_stores', 'commerce_products', 'commerce_domains', 'commerce_campaigns',
    'venture_pipelines', 'venture_artifacts',
  ];
  for (const name of names) {
    const store = new Map();
    let seq = 1;
    tables[name] = {
      _map: store,
      async put(rec) {
        const k = rec.id ?? rec.key ?? `${name}_${seq++}`;
        store.set(k, rec);
        return k;
      },
      async add(rec) {
        const k = rec.id ?? seq++;
        store.set(k, { ...rec, id: k });
        return k;
      },
      async get(k) { return store.get(k); },
      async toArray() { return Array.from(store.values()); },
      async delete(k) { store.delete(k); },
    };
  }
  return tables;
}

test('1. Blueprint architecting extracts prompt intent, runs AI JSON path, and enforces 5% net-profit split', async () => {
  const det = buildDeterministicVentureBlueprint({
    prompt: 'Launch a 90s retro cyber-anime trading card brand called "Neon Genesis Aether" with 4 mythic cards and Cash App checkout.',
    archetypeId: 'tcg_franchise',
    targetMarginPct: 54,
  });

  assert.equal(det.blueprintSource, 'deterministic_scaffold');
  assert.equal(det.brandName, 'Neon Genesis Aether');
  assert.equal(det.slug, 'neon-genesis-aether');
  assert.equal(det.items.length, 4);
  assert.equal(det.primaryRail, 'square');
  assert.equal(det.borderStyle, 'quantum_cyber');
  assert.ok(det.loreMarkdown.includes('Neon Genesis Aether'));
  for (const item of det.items) {
    assert.ok(item.pricing.retailCents > item.pricing.wholesaleCents + item.pricing.shippingCents);
    assert.ok(item.pricing.merchantNetProfitCents > 0);
    assert.ok(item.pricing.platformProfitFeeCents > 0);
  }

  // Test AI-architected JSON response parsing (including <think> & markdown fence stripping)
  const fakeAi = {
    async chat() {
      return '<think>planning</think>\n```json\n' + JSON.stringify({
        brandName: 'Eclipse Dominion',
        tagline: 'Forged in Starlight',
        accentColor: '#f59e0b',
        element: 'Astral',
        loreMarkdown: '# Eclipse Dominion\nAncient celestial warriors awakened.',
        soundtrack: { title: 'Eclipse Overture', genre: 'dark_fantasy', bpm: 98, lyrics: '[Chorus]\nRise' },
        items: [
          { name: 'Astraea Prime', rarity: 'mythic', cost: 8, attack: 48, defense: 42, ability: 'Draw 2', reaction: 'Reflect 6', flavor: 'First dawn.', wholesaleUsd: 10, shippingUsd: 4 },
          { name: 'Vesper Knight', rarity: 'legendary', cost: 6, attack: 35, defense: 38, ability: 'Shield +10', reaction: 'Parry', flavor: 'Last watch.', wholesaleUsd: 9, shippingUsd: 4 },
        ],
      }) + '\n```';
    },
  };

  const aiBp = await architectVentureBlueprint({
    ai: fakeAi,
    prompt: 'Launch a dark astral card brand',
    archetypeId: 'tcg_franchise',
    itemCount: 2,
  });
  assert.equal(aiBp.blueprintSource, 'ai_architected');
  assert.equal(aiBp.brandName, 'Eclipse Dominion');
  assert.equal(aiBp.slug, 'eclipse-dominion');
  assert.equal(aiBp.items.length, 2);
  assert.equal(aiBp.items[0].name, 'Astraea Prime');
});

test('2. Commercial 300 DPI Spot-UV Foil Mask renders strict #000000/#ffffff binary contrast at exact print specs', () => {
  assert.equal(SPOT_UV_MODES.length, 3);

  for (const mode of SPOT_UV_MODES) {
    const stdCanvas = createRecordingCanvas();
    renderTcgSpotUvFoilMask(stdCanvas, {
      name: 'Neon Aether Prime',
      cost: 8,
      attack: 45,
      defense: 40,
      rarity: 'mythic',
      borderId: 'quantum_cyber',
    }, { bleed: false, cropMarks: false, foilMode: mode.id });

    assert.equal(stdCanvas.width, PRINT_SPECS.TCG_STANDARD.width);
    assert.equal(stdCanvas.height, PRINT_SPECS.TCG_STANDARD.height);
    assert.ok(stdCanvas.ops.length > 10, `expected draw ops for ${mode.id}`);

    // Every single fill/stroke on a commercial Spot-UV mask MUST be pure #000000 or pure #ffffff
    for (const op of stdCanvas.ops) {
      const col = op.fillStyle || op.strokeStyle;
      assert.ok(
        col === '#000000' || col === '#ffffff',
        `Spot-UV mask mode "${mode.id}" used non-binary color "${col}" on ${op.op}`
      );
    }
  }

  // With +3mm bleed & crop marks
  const bleedCanvas = createRecordingCanvas();
  renderTcgSpotUvFoilMask(bleedCanvas, { name: 'Bleed Check', borderId: 'celestial_gold' }, { bleed: true, cropMarks: true });
  assert.equal(bleedCanvas.width, PRINT_SPECS.TCG_BLEED.width);
  assert.equal(bleedCanvas.height, PRINT_SPECS.TCG_BLEED.height);
});

test('3. Brand soundtrack synthesizer produces valid mastered stereo WAV PCM with real FFT/BPM/Key analysis', () => {
  assert.equal(pickGenreProfile('retro synthwave').id, 'synthwave');
  assert.equal(pickGenreProfile('orchestral dark fantasy').id, 'dark_fantasy');
  assert.equal(pickGenreProfile('boutique lofi chill').id, 'lofi_chill');

  const synth = synthesizeBrandThemePcm({
    brandName: 'Neon Genesis Aether',
    genre: 'synthwave',
    bpm: 118,
    durationSec: 6,
    sampleRate: 22050,
  });

  assert.equal(synth.audio.channels.length, 2);
  assert.ok(synth.durationSec >= 5.9 && synth.durationSec <= 6.1);
  assert.equal(synth.peaks.length, 96);

  // Verify valid RIFF / WAVE header
  const riff = String.fromCharCode(...synth.wavBytes.slice(0, 4));
  const wave = String.fromCharCode(...synth.wavBytes.slice(8, 12));
  assert.equal(riff, 'RIFF');
  assert.equal(wave, 'WAVE');

  // Verify non-silent mastered audio within ceiling
  let maxPeak = 0;
  let sumSq = 0;
  const ch0 = synth.audio.channels[0];
  for (let i = 0; i < ch0.length; i++) {
    const a = Math.abs(ch0[i]);
    if (a > maxPeak) maxPeak = a;
    sumSq += ch0[i] * ch0[i];
  }
  const rms = Math.sqrt(sumSq / ch0.length);
  assert.ok(rms > 0.04, `expected audible mastered RMS > 0.04, got ${rms}`);
  assert.ok(maxPeak <= 0.99, `expected brickwall peak <= 0.99, got ${maxPeak}`);

  // Verify real acoustic analysis output from songAnalyzer.js
  assert.ok(Number.isFinite(synth.analysis.estimatedBpm) && synth.analysis.estimatedBpm > 50);
  assert.ok(typeof synth.analysis.estimatedKey === 'string' && synth.analysis.estimatedKey.length > 0);
  assert.ok(Number.isFinite(synth.analysis.loudnessDb));
});

test('4. Full 6-Stage Autonomous Venture pipeline persists linked records across all Sovereign subsystems', async () => {
  const db = createInMemoryDb();
  const seenSnapshots = [];

  const result = await runAutonomousVenturePipeline({
    prompt: 'Launch a cyber-anime trading card brand called "Neon Genesis Aether" with 3 mythic cards and Cash App checkout.',
    archetypeId: 'tcg_franchise',
    imageProvider: 'procedural',
    audioEngine: 'dsp_synth',
    videoProvider: 'canvas_motion',
    primaryRail: 'square',
    targetMarginPct: 52,
    itemCount: 3,
    recordWebm: false,
    dbInstance: db,
    onUpdate: (snap) => seenSnapshots.push(snap.status),
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.stages.length, 6);
  for (const st of result.stages) {
    assert.equal(st.status, 'done', `stage ${st.id} should be done`);
  }
  assert.ok(seenSnapshots.length >= 6);

  // Verify ALL cross-subsystem tables were populated cleanly
  assert.equal((await db.documents.toArray()).length, 1);
  assert.equal((await db.memories.toArray()).length, 1);
  assert.equal((await db.media_library.toArray()).length, 3);
  assert.equal((await db.card_decks.toArray()).length, 1);
  assert.equal((await db.music_tracks.toArray()).length, 1);
  assert.equal((await db.commerce_stores.toArray()).length, 1);
  assert.equal((await db.commerce_products.toArray()).length, 3);
  assert.equal((await db.commerce_domains.toArray()).length, 1);
  assert.equal((await db.commerce_campaigns.toArray()).length, 4);
  assert.equal((await db.venture_pipelines.toArray()).length, 1);

  // Verify Storefront HTML contains brand name & products cleanly
  assert.ok(result.commerceAssets.storefrontHtml.includes('Neon Genesis Aether'));
  assert.ok(result.commerceAssets.storefrontHtml.includes('<!DOCTYPE html>'));
});

test('5. Cascading blueprint edit propagates live changes across Print House, Commerce Storefront & Ads, and AbortSignal stops cleanly', async () => {
  const db = createInMemoryDb();
  const initial = await runAutonomousVenturePipeline({
    prompt: 'Launch a collector card brand called "Obsidian Forge" with 2 cards.',
    itemCount: 2,
    audioEngine: 'dsp_synth',
    recordWebm: false,
    dbInstance: db,
  });

  const initialRetail = initial.commerceAssets.products[0].retailCents;

  const cascaded = await cascadeVentureBlueprintEdit(
    initial,
    {
      brandName: 'Solaris Vanguard',
      tagline: 'Golden Horizon Edition',
      primaryRail: 'paypal',
      targetMarginPct: 68,
    },
    { dbInstance: db }
  );

  assert.equal(cascaded.blueprint.brandName, 'Solaris Vanguard');
  assert.equal(cascaded.blueprint.slug, 'solaris-vanguard');
  assert.equal(cascaded.commerceAssets.store.name, 'Solaris Vanguard');
  assert.equal(cascaded.commerceAssets.store.primaryRail, 'paypal');
  assert.ok(cascaded.commerceAssets.products[0].retailCents > initialRetail, 'Higher margin should raise retail price');
  assert.ok(cascaded.commerceAssets.storefrontHtml.includes('Solaris Vanguard'));
  assert.ok(cascaded.blueprint.businessCard.website.includes('solaris-vanguard'));
  assert.ok(cascaded.marketingAssets.campaigns[0].cta.includes('solaris-vanguard'));

  // Test clean abort via AbortController
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => runAutonomousVenturePipeline({
      prompt: 'Aborted Brand',
      signal: controller.signal,
      dbInstance: db,
    }),
    (err) => err?.name === 'AbortError'
  );
});

test('6. Master Launch Kit ZIP bundles Lore Bible, Blueprint, Mastered WAV, Storefront HTML & Ads into a valid PK archive', async () => {
  const db = createInMemoryDb();
  const venture = await runAutonomousVenturePipeline({
    prompt: 'Launch a cyber TCG called "Hyperion Flux" with 2 cards.',
    itemCount: 2,
    audioEngine: 'dsp_synth',
    recordWebm: false,
    dbInstance: db,
  });

  const kit = await buildMasterLaunchKitZip(venture);
  assert.equal(kit.filename, 'hyperion-flux_sovereign_launch_kit.zip');
  // Check ZIP magic header PK\x03\x04
  assert.equal(kit.bytes[0], 0x50);
  assert.equal(kit.bytes[1], 0x4b);
  assert.equal(kit.bytes[2], 0x03);
  assert.equal(kit.bytes[3], 0x04);
  assert.ok(kit.bytes.length > 50_000, `expected substantial WAV+assets ZIP, got ${kit.bytes.length} bytes`);
  assert.ok(kit.fileNames.includes('README.md'));
  assert.ok(kit.fileNames.includes('brand/lore_bible.md'));
  assert.ok(kit.fileNames.includes('brand/blueprint.json'));
  assert.ok(kit.fileNames.includes('audio/hyperion-flux_brand_theme.wav'));
  assert.ok(kit.fileNames.includes('storefront/index.html'));
  assert.ok(kit.fileNames.includes('marketing/ad_campaigns.json'));
});

// A rename (or an edit that drops items) replaces the venture's records instead
// of adding a second set: one store, domain and deck, and only the current
// products and campaigns. A clip recorded under the old name isn't reused.
const ids = async (table) => (await table.toArray()).map(r => r.id).sort();

test('7. Renaming a venture replaces its records instead of duplicating them', async () => {
  const db = createInMemoryDb();
  const initial = await runAutonomousVenturePipeline({
    prompt: 'Launch a collector card brand called "Ember Tide" with 2 cards.',
    itemCount: 2,
    audioEngine: 'dsp_synth',
    recordWebm: false,
    dbInstance: db,
  });
  const oldSlug = initial.blueprint.slug;
  initial.marketingAssets.promoVideo = { ...initial.marketingAssets.promoVideo, videoUrl: 'blob:old-clip', videoBlob: { size: 1, old: true } };

  const renamed = await cascadeVentureBlueprintEdit(initial, { brandName: 'Solar Crown' }, { dbInstance: db });
  const slug = renamed.blueprint.slug;
  assert.notEqual(slug, oldSlug);

  assert.deepEqual(await ids(db.commerce_stores), [`store_venture_${slug}`]);
  assert.deepEqual(await ids(db.commerce_domains), [`dom_venture_${slug}`]);
  assert.deepEqual(await ids(db.card_decks), [`deck_venture_${slug}`]);
  assert.deepEqual(await ids(db.commerce_products), renamed.commerceAssets.products.map(p => p.id).sort());
  assert.deepEqual(await ids(db.commerce_campaigns), renamed.marketingAssets.campaigns.map(c => c.id).sort());
  for (const p of await db.commerce_products.toArray()) assert.ok(!p.id.includes(oldSlug), `${p.id} is from the old name`);

  assert.notEqual(renamed.marketingAssets.promoVideo.videoUrl, 'blob:old-clip', 'the old clip is not reused');
  assert.ok(!renamed.marketingAssets.promoVideo.videoBlob?.old, 'the old clip is not reused');
});

test('8. An edit that drops an item removes that item\'s product', async () => {
  const db = createInMemoryDb();
  const initial = await runAutonomousVenturePipeline({
    prompt: 'Launch a collector card brand called "Tide Glass" with 3 cards.',
    itemCount: 3,
    audioEngine: 'dsp_synth',
    recordWebm: false,
    dbInstance: db,
  });
  assert.equal((await db.commerce_products.toArray()).length, initial.commerceAssets.products.length);

  const trimmed = await cascadeVentureBlueprintEdit(initial, { items: initial.blueprint.items.slice(0, 1) }, { dbInstance: db });
  assert.deepEqual(await ids(db.commerce_products), trimmed.commerceAssets.products.map(p => p.id).sort());
  assert.deepEqual(await ids(db.commerce_campaigns), trimmed.marketingAssets.campaigns.map(c => c.id).sort());
  assert.equal((await db.commerce_stores.toArray()).length, 1);
});

// A Spot-UV / foil plate is 1-bit: canvas anti-aliasing leaves gray edge pixels,
// which a foil printer reads as partial foil. The renderers snap the finished
// mask to pure black or white, fully opaque.
function assertOneBit(canvas, label) {
  const put = canvas.puts.at(-1);
  assert.ok(put, `${label}: the finished mask is written back`);
  assert.equal(put.img.width, canvas.width, `${label}: the whole width`);
  assert.equal(put.img.height, canvas.height, `${label}: the whole height`);
  const d = put.img.data;
  let bad = -1;
  for (let i = 0; i < d.length && bad < 0; i += 4) {
    const v = d[i];
    if ((v !== 0 && v !== 255) || d[i + 1] !== v || d[i + 2] !== v || d[i + 3] !== 255) bad = i;
  }
  assert.equal(bad, -1, `${label}: pixel ${bad / 4} is ${[...d.slice(bad, bad + 4)].join(',')}`);
}

test('9. Spot-UV masks come out pure black or white, with no anti-aliased gray', async () => {
  for (const mode of SPOT_UV_MODES) {
    const c = createRecordingCanvas();
    renderTcgSpotUvFoilMask(c, { name: 'Edge Check', rarity: 'mythic', borderId: 'quantum_cyber' }, { bleed: true, cropMarks: true, foilMode: mode.id });
    assertOneBit(c, mode.id);
  }
  const { renderTcgSpotUvNineUpSheet } = await import('../../src/services/print/printEngine.js');
  const prevDocument = globalThis.document;
  globalThis.document = { createElement: () => createRecordingCanvas() };
  try {
    const sheet = createRecordingCanvas();
    renderTcgSpotUvNineUpSheet(sheet, [{ name: 'Sheet Check', borderId: 'celestial_gold' }]);
    assertOneBit(sheet, '9-up sheet');
  } finally {
    globalThis.document = prevDocument;
  }
});

test('10. The 1-bit snap keeps clear foil and clear matte, and splits edges at the midpoint', async () => {
  const { binarizeSpotUvPixels } = await import('../../src/services/print/printEngine.js');
  const d = new Uint8ClampedArray([
    255, 255, 255, 255, // foil
    0, 0, 0, 255, // matte
    200, 200, 200, 255, // mostly foil
    60, 60, 60, 255, // mostly matte
    255, 255, 255, 64, // faint foil over the black base: matte
  ]);
  binarizeSpotUvPixels(d);
  assert.deepEqual([...d], [
    255, 255, 255, 255,
    0, 0, 0, 255,
    255, 255, 255, 255,
    0, 0, 0, 255,
    0, 0, 0, 255,
  ]);
});

test('11. Brand rename cascades cleanly to Lore Bible documents & memories without leaving stale slugs, and broker scope omits memories', async () => {
  const db = createInMemoryDb();
  const initial = await runAutonomousVenturePipeline({
    prompt: 'Launch a collector card brand called "Obsidian Echo" with 2 cards.',
    itemCount: 2,
    audioEngine: 'dsp_synth',
    recordWebm: false,
    dbInstance: db,
  });
  const oldSlug = initial.blueprint.slug;
  assert.deepEqual(await ids(db.documents), [`doc_lore_${oldSlug}`]);
  assert.equal((await db.memories.toArray()).length, 1);

  const renamed = await cascadeVentureBlueprintEdit(
    initial,
    { brandName: 'Aether Bastion', tagline: 'Forged in Starlight' },
    { dbInstance: db }
  );
  const newSlug = renamed.blueprint.slug;
  assert.deepEqual(await ids(db.documents), [`doc_lore_${newSlug}`], 'Old lore doc deleted and replaced by renamed lore doc');
  const docs = await db.documents.toArray();
  assert.ok(docs[0].name.includes('Aether Bastion'));
  assert.ok(docs[0].content.includes('Aether Bastion'));
  assert.ok(!docs[0].content.includes('Obsidian Echo'), 'Old brand name replaced inside cascaded lore bible');

  const mems = await db.memories.toArray();
  assert.equal(mems.length, 1, 'Memory record updated in place without duplicating');
  assert.ok(mems[0].title.includes('Aether Bastion'));
  assert.ok(mems[0].content.includes('Aether Bastion'));

  const { APP_CAPABILITY_PROFILES } = await import('../../src/kernel/InterAppSecurityBroker.js');
  assert.ok(!APP_CAPABILITY_PROFILES.venture_studio.dataScope.includes('memories'), 'venture_studio least-privilege scope omits broad memories');
  assert.ok(!APP_CAPABILITY_PROFILES.venture_studio.allowedPublish.includes('rag:*'), 'venture_studio omits broad rag:* publish scope');
});
