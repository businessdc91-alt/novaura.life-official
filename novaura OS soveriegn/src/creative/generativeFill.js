/**
 * generativeFill.js — Photoshop-Grade Selection-Masked Generative Fill & Content-Aware Inpainting
 * for NovAura Creative Studio.
 *
 * Features:
 *  - Smart context crop around `doc.selection.bounds` (preserves crisp detail on 4K canvases)
 *  - Separable Gaussian edge feathering (`featherMaskData`) baked into a non-destructive Layer Mask
 *  - True Multi-Provider Routing:
 *      1) `content_aware` — Zero-GPU offline pixel-level Harmonic Diffusion + Local Texture Grain Heal
 *                           (or lighting-matched offline procedural concept fill when given a creative prompt)
 *      2) `comfy`         — Local ComfyUI `VAEEncodeForInpaint` GPU workflow (1-3 variations)
 *      3) `gemini` / `vertex` — Google Gemini Multimodal Dual-Image Inpaint (BYOK + Air-Gap guarded)
 *      4) `openai`        — OpenAI `/v1/images/edits` with RGBA transparent-hole mask (BYOK + Air-Gap guarded)
 *  - Inserts a non-destructive masked pixel layer in ONE atomic Ctrl+Z / Ctrl+Y history step.
 */

import { computeSelectionBounds, featherMaskData } from './selection.js';
import { applyGenerativeFillLayer } from './edits.js';
import { generateInpaintCandidates } from '../services/media/pixEngine.js';

export const GENERATIVE_FILL_PROVIDERS = [
  { id: 'content_aware', label: 'Offline Heal / Gradient Concept (No Neural AI)', local: true },
  { id: 'comfy', label: 'Local ComfyUI Inpaint (GPU)', local: true },
  { id: 'gemini', label: 'Gemini Multimodal Inpaint (BYOK)', local: false },
  { id: 'vertex', label: 'Vertex AI Inpaint (BYOK)', local: false },
  { id: 'openai', label: 'OpenAI gpt-image-1 Edit + Mask (BYOK)', local: false },
];

/**
 * Compute a padded context crop around the active selection bounds, clamped to document boundaries.
 */
export function computeInpaintContextBox(bounds, docWidth, docHeight, { paddingRatio = 0.45, minSide = 128 } = {}) {
  if (!bounds || bounds.w <= 0 || bounds.h <= 0) return null;
  const padX = Math.max(24, Math.round(bounds.w * paddingRatio));
  const padY = Math.max(24, Math.round(bounds.h * paddingRatio));

  let x0 = Math.max(0, bounds.x - padX);
  let y0 = Math.max(0, bounds.y - padY);
  let x1 = Math.min(docWidth, bounds.x + bounds.w + padX);
  let y1 = Math.min(docHeight, bounds.y + bounds.h + padY);

  // Expand to minSide if canvas is big enough so AI/diffusion models receive adequate surrounding context
  if (x1 - x0 < minSide && docWidth >= minSide) {
    const need = minSide - (x1 - x0);
    x0 = Math.max(0, x0 - Math.floor(need / 2));
    x1 = Math.min(docWidth, x0 + minSide);
    x0 = Math.max(0, x1 - minSide);
  }
  if (y1 - y0 < minSide && docHeight >= minSide) {
    const need = minSide - (y1 - y0);
    y0 = Math.max(0, y0 - Math.floor(need / 2));
    y1 = Math.min(docHeight, y0 + minSide);
    y0 = Math.max(0, y1 - minSide);
  }

  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function makeRng(seed) {
  let s = (Number(seed) || 42) >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function parsePromptTint(prompt = '') {
  const p = String(prompt || '').toLowerCase();
  if (!p || /\b(remove|erase|heal|clean|delete|patch|clear|blemish|seam|smooth|background)\b/.test(p)) {
    return null; // pure content-aware object removal
  }
  const palettes = [
    [/cyan|neon|cyber|laser|ice|plasma|electric|aqua/, [14, 210, 245], [168, 85, 247]],
    [/gold|sun|amber|crown|brass|warm|royal|honey/, [245, 178, 36], [190, 96, 20]],
    [/fire|flame|lava|red|crimson|ruby|rose|magma/, [244, 63, 94], [251, 146, 60]],
    [/emerald|green|forest|jade|leaf|nature|moss|mint/, [16, 185, 129], [52, 211, 153]],
    [/purple|violet|amethyst|void|magic|arcane|galaxy|cosmic/, [168, 85, 247], [236, 72, 153]],
    [/blue|ocean|sky|sapphire|water|astral|night/, [56, 189, 248], [37, 99, 235]],
    [/silver|chrome|steel|metal|white|cloud|snow|mist/, [226, 232, 240], [148, 163, 184]],
    [/dark|shadow|obsidian|black|smoke|ink/, [30, 41, 59], [71, 85, 105]],
  ];
  for (const [rx, c1, c2] of palettes) {
    if (rx.test(p)) return { primary: c1, secondary: c2, glow: /glow|neon|laser|fire|magic|light|star|sun|plasma/.test(p) };
  }
  // Deterministic lighting-matched palette derived from prompt hash
  const h = hashSeed(p);
  return {
    primary: [80 + (h % 150), 90 + ((h >> 8) % 140), 110 + ((h >> 16) % 130)],
    secondary: [40 + ((h >> 4) % 120), 60 + ((h >> 12) % 120), 90 + ((h >> 20) % 120)],
    glow: false,
  };
}

/**
 * Pure-CPU pixel-level Content-Aware Patch Healing & Lighting-Matched Concept Fill.
 * Works cleanly in both Browser and Node.js tests with zero external dependencies.
 *
 * - When `prompt` is blank or requests removal/healing: runs iterative boundary-constrained
 *   Harmonic Diffusion (Laplace solver) + local variance-matched micro-grain synthesis from
 *   the surrounding unmasked ring so unwanted objects vanish smoothly into their backdrop.
 * - When `prompt` describes a visual concept offline: anchors the fill to surrounding ambient
 *   luminance while synthesizing volumetric lighting/texture gradients across the masked region.
 */
export function runContentAwareInpaint(
  baseRgba,
  maskData,
  width,
  height,
  { prompt = '', variation = 0, iterations = 36 } = {}
) {
  const n = width * height;
  const out = new Uint8ClampedArray(baseRgba);
  const fR = new Float32Array(n);
  const fG = new Float32Array(n);
  const fB = new Float32Array(n);
  const fA = new Float32Array(n);
  const inside = new Uint8Array(n);

  // Sample surrounding unmasked ring color statistics & local variance
  let ringCount = 0;
  let sumR = 0; let sumG = 0; let sumB = 0;
  let sumSqR = 0; let sumSqG = 0; let sumSqB = 0;
  let minMx = width; let minMy = height; let maxMx = -1; let maxMy = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const p = idx * 4;
      fR[idx] = baseRgba[p];
      fG[idx] = baseRgba[p + 1];
      fB[idx] = baseRgba[p + 2];
      fA[idx] = baseRgba[p + 3];
      if (maskData[idx] > 8) {
        inside[idx] = 1;
        if (x < minMx) minMx = x;
        if (x > maxMx) maxMx = x;
        if (y < minMy) minMy = y;
        if (y > maxMy) maxMy = y;
      } else if (baseRgba[p + 3] > 16) {
        ringCount++;
        sumR += baseRgba[p];
        sumG += baseRgba[p + 1];
        sumB += baseRgba[p + 2];
        sumSqR += baseRgba[p] * baseRgba[p];
        sumSqG += baseRgba[p + 1] * baseRgba[p + 1];
        sumSqB += baseRgba[p + 2] * baseRgba[p + 2];
      }
    }
  }

  if (maxMx < minMx) return out;

  const meanR = ringCount > 0 ? sumR / ringCount : 128;
  const meanG = ringCount > 0 ? sumG / ringCount : 128;
  const meanB = ringCount > 0 ? sumB / ringCount : 128;
  const stdR = ringCount > 1 ? Math.sqrt(Math.max(0, sumSqR / ringCount - meanR * meanR)) : 6;
  const stdG = ringCount > 1 ? Math.sqrt(Math.max(0, sumSqG / ringCount - meanG * meanG)) : 6;
  const stdB = ringCount > 1 ? Math.sqrt(Math.max(0, sumSqB / ringCount - meanB * meanB)) : 6;
  const grainScale = Math.min(18, Math.max(2, (stdR + stdG + stdB) / 6));

  // Initialize masked pixels to surrounding ambient mean before harmonic solve
  for (let i = 0; i < n; i++) {
    if (inside[i]) {
      fR[i] = meanR;
      fG[i] = meanG;
      fB[i] = meanB;
      fA[i] = 255;
    }
  }

  // Successive Over-Relaxation (SOR) Laplace harmonic diffusion strictly inside masked bounds
  const omega = 1.45;
  const xStart = Math.max(1, minMx);
  const xEnd = Math.min(width - 2, maxMx);
  const yStart = Math.max(1, minMy);
  const yEnd = Math.min(height - 2, maxMy);

  for (let iter = 0; iter < iterations; iter++) {
    for (let y = yStart; y <= yEnd; y++) {
      const row = y * width;
      for (let x = xStart; x <= xEnd; x++) {
        const idx = row + x;
        if (!inside[idx]) continue;
        const avgR = (fR[idx - 1] + fR[idx + 1] + fR[idx - width] + fR[idx + width]) * 0.25;
        const avgG = (fG[idx - 1] + fG[idx + 1] + fG[idx - width] + fG[idx + width]) * 0.25;
        const avgB = (fB[idx - 1] + fB[idx + 1] + fB[idx - width] + fB[idx + width]) * 0.25;
        fR[idx] += (avgR - fR[idx]) * omega;
        fG[idx] += (avgG - fG[idx]) * omega;
        fB[idx] += (avgB - fB[idx]) * omega;
      }
    }
  }

  const rng = makeRng(hashSeed(`${prompt}|${variation}|${width}x${height}`));
  const tint = parsePromptTint(prompt);
  const cx = (minMx + maxMx) * 0.5;
  const cy = (minMy + maxMy) * 0.5;
  const radX = Math.max(1, (maxMx - minMx) * 0.55);
  const radY = Math.max(1, (maxMy - minMy) * 0.55);
  const angle = (variation * 1.15) + 0.55;
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  for (let y = minMy; y <= maxMy; y++) {
    for (let x = minMx; x <= maxMx; x++) {
      const idx = y * width + x;
      if (!inside[idx]) continue;
      const p = idx * 4;
      let r = fR[idx];
      let g = fG[idx];
      let b = fB[idx];

      if (tint) {
        // Volumetric lighting-matched concept synthesis inside mask
        const nx = (x - cx) / radX;
        const ny = (y - cy) / radY;
        const dist = Math.sqrt(nx * nx + ny * ny);
        const dir = Math.max(0, Math.min(1, 0.5 + (nx * cosA + ny * sinA) * 0.55));
        const wave = 0.5 + 0.5 * Math.sin((nx * 4.5 + ny * 3.2 + variation * 1.7) * Math.PI * 0.5);
        const blend = Math.max(0, Math.min(1, 1 - dist * 0.62));
        const cR = tint.primary[0] * (1 - dir) + tint.secondary[0] * dir;
        const cG = tint.primary[1] * (1 - dir) + tint.secondary[1] * dir;
        const cB = tint.primary[2] * (1 - dir) + tint.secondary[2] * dir;
        const coreBoost = tint.glow ? Math.exp(-dist * dist * 2.4) * 95 : wave * 28;
        // Blend smoothly with diffused boundary light so seams melt organically
        const mix = 0.72 * blend + 0.2;
        r = r * (1 - mix) + (cR + coreBoost) * mix;
        g = g * (1 - mix) + (cG + coreBoost * 0.92) * mix;
        b = b * (1 - mix) + (cB + coreBoost) * mix;
      }

      // Subtle matched organic grain so fill never looks plasticky
      const noise = (rng() - 0.5) * grainScale;
      out[p] = Math.max(0, Math.min(255, Math.round(r + noise)));
      out[p + 1] = Math.max(0, Math.min(255, Math.round(g + noise)));
      out[p + 2] = Math.max(0, Math.min(255, Math.round(b + noise)));
      out[p + 3] = 255;
    }
  }

  return out;
}

/**
 * Read flattened document crop RGBA + prepare ComfyUI/Gemini white-on-black mask,
 * OpenAI transparent-hole mask, and feathered selection matte for non-destructive compositing.
 */
export function extractInpaintPayload(session, { featherPx = 6 } = {}) {
  const doc = session?.doc;
  const sel = doc?.selection;
  if (!doc || !sel) throw new Error('Make a Marquee, Lasso, or Magic Wand selection first.');
  const bounds = computeSelectionBounds(sel.data, sel.width, sel.height);
  if (!bounds) throw new Error('Active selection is empty.');

  const box = computeInpaintContextBox(bounds, doc.width, doc.height);
  const { x, y, w, h } = box;

  // Read flattened composite RGBA from compositor (or active pixel surface in headless Node)
  let cropRgba;
  if (session.compositor?.canvas && typeof document !== 'undefined') {
    const compCanvas = session.compositor.canvas();
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(compCanvas, x, y, w, h, 0, 0, w, h);
    cropRgba = ctx.getImageData(0, 0, w, h).data;
  } else {
    cropRgba = new Uint8ClampedArray(w * h * 4);
    const baseLayer = doc.layers.find(l => l.kind === 'pixel' && l.visible !== false);
    const surf = baseLayer ? doc.buffers.get(baseLayer.bufferId) : null;
    if (surf?.read) {
      const px = surf.read(Math.max(0, x - (baseLayer.x || 0)), Math.max(0, y - (baseLayer.y || 0)), w, h);
      cropRgba.set(px.data.subarray(0, cropRgba.length));
    }
  }

  // Extract raw selection crop + feathered matte
  const rawMaskCrop = new Uint8ClampedArray(w * h);
  for (let row = 0; row < h; row++) {
    const srcOff = (y + row) * sel.width + x;
    rawMaskCrop.set(sel.data.subarray(srcOff, srcOff + w), row * w);
  }
  const featheredMask = featherPx > 0 ? featherMaskData(rawMaskCrop, w, h, featherPx) : rawMaskCrop;

  // Encode PNG data URLs in browser for ComfyUI / Gemini / Vertex / OpenAI
  let baseDataUrl = '';
  let maskDataUrl = '';
  let openaiMaskDataUrl = '';
  if (typeof document !== 'undefined') {
    const baseC = document.createElement('canvas');
    baseC.width = w; baseC.height = h;
    baseC.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(cropRgba), w, h), 0, 0);
    baseDataUrl = baseC.toDataURL('image/png');

    // ComfyUI / Gemini mask: WHITE = inpaint, BLACK = preserve
    const mRgba = new Uint8ClampedArray(w * h * 4);
    // OpenAI mask: ALPHA 0 = inpaint, ALPHA 255 = preserve
    const oRgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const v = featheredMask[i];
      const p = i * 4;
      mRgba[p] = v; mRgba[p + 1] = v; mRgba[p + 2] = v; mRgba[p + 3] = 255;
      oRgba[p] = 0; oRgba[p + 1] = 0; oRgba[p + 2] = 0; oRgba[p + 3] = 255 - v;
    }
    const maskC = document.createElement('canvas');
    maskC.width = w; maskC.height = h;
    maskC.getContext('2d').putImageData(new ImageData(mRgba, w, h), 0, 0);
    maskDataUrl = maskC.toDataURL('image/png');

    const oaC = document.createElement('canvas');
    oaC.width = w; oaC.height = h;
    oaC.getContext('2d').putImageData(new ImageData(oRgba, w, h), 0, 0);
    openaiMaskDataUrl = oaC.toDataURL('image/png');
  }

  return {
    box,
    bounds,
    cropRgba,
    rawMaskCrop,
    featheredMask,
    baseDataUrl,
    maskDataUrl,
    openaiMaskDataUrl,
  };
}

async function decodeDataUrlToRgba(url, targetW, targetH) {
  const img = await new Promise((resolve, reject) => {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('Could not decode generated inpaint image.'));
    im.src = url;
  });
  const c = document.createElement('canvas');
  c.width = targetW;
  c.height = targetH;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0, targetW, targetH);
  return ctx.getImageData(0, 0, targetW, targetH).data;
}

/**
 * Generate 1..3 Generative Fill variations for the active Creative Studio selection.
 */
export async function runGenerativeFill({
  session,
  prompt = '',
  provider = 'content_aware',
  count = 2,
  featherPx = 6,
  denoise = 0.88,
  apiKey = '',
  checkpointName = '',
  model = '',
  vertexProject = '',
  onProgress,
}) {
  const payload = extractInpaintPayload(session, { featherPx });
  const { box, cropRgba, rawMaskCrop, featheredMask, baseDataUrl, maskDataUrl, openaiMaskDataUrl } = payload;
  const n = Math.max(1, Math.min(3, Number(count) || 1));

  if (provider === 'content_aware') {
    onProgress?.(`Running offline Content-Aware Fill (${n} variation${n > 1 ? 's' : ''})…`);
    const variations = [];
    for (let i = 0; i < n; i++) {
      const filledRgba = runContentAwareInpaint(cropRgba, rawMaskCrop, box.w, box.h, {
        prompt,
        variation: i,
      });
      let previewUrl = '';
      if (typeof document !== 'undefined') {
        const c = document.createElement('canvas');
        c.width = box.w;
        c.height = box.h;
        c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(filledRgba), box.w, box.h), 0, 0);
        previewUrl = c.toDataURL('image/png');
      }
      const isConceptTint = Boolean(parsePromptTint(prompt));
      variations.push({
        id: `genfill_ca_${Date.now()}_${i}`,
        label: isConceptTint ? `Offline Gradient Concept #${i + 1} (Non-AI)` : `Content-Aware Heal #${i + 1}`,
        isHeuristicConcept: isConceptTint,
        provider: 'content_aware',
        rgba: filledRgba,
        previewUrl,
        box,
        featheredMask,
      });
    }
    return { variations, payload };
  }

  // Cloud BYOK or Local ComfyUI GPU Inpainting
  const remoteCandidates = await generateInpaintCandidates({
    provider,
    baseImageUrl: baseDataUrl,
    maskImageUrl: maskDataUrl,
    openaiMaskUrl: openaiMaskDataUrl,
    prompt,
    width: box.w,
    height: box.h,
    count: n,
    denoise,
    growMaskBy: Math.max(4, Math.round(featherPx)),
    checkpointName,
    apiKey,
    model,
    vertexProject,
    onProgress,
  });

  const variations = [];
  for (let i = 0; i < remoteCandidates.length; i++) {
    const cand = remoteCandidates[i];
    const rgba = await decodeDataUrlToRgba(cand.url, box.w, box.h);
    variations.push({
      id: cand.id,
      label: `${provider.toUpperCase()} #${i + 1}`,
      provider: cand.provider,
      model: cand.model,
      rgba,
      previewUrl: cand.url,
      box,
      featheredMask,
    });
  }
  return { variations, payload };
}

/**
 * Commit a chosen Generative Fill variation as a non-destructive masked pixel layer
 * in Creative Studio (single atomic Ctrl+Z / Ctrl+Y undo step).
 */
export function commitGenerativeFillVariation(session, variation, { prompt = '', tab = 'photo' } = {}) {
  if (!session || !variation?.rgba || !variation?.box) {
    return { ok: false, reason: 'Invalid generative fill variation.' };
  }
  const cleanPrompt = String(prompt || '').trim();
  const layerName = cleanPrompt
    ? `Gen Fill: ${cleanPrompt.slice(0, 26)}`
    : 'Content-Aware Fill';

  const res = applyGenerativeFillLayer(
    session,
    {
      rgba: variation.rgba,
      width: variation.box.w,
      height: variation.box.h,
      x: variation.box.x,
      y: variation.box.y,
      maskData: variation.featheredMask,
      name: layerName,
    },
    { tab, label: layerName }
  );
  if (res.ok) {
    session.compositor?.invalidate();
  }
  return res;
}
