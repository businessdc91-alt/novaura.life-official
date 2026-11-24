// webmMuxer.js — Zero-dependency standards-compliant EBML / WebM video muxer for WebCodecs VideoEncoder.
// Encodes VP9 ("V_VP9") or VP8 ("V_VP8") EncodedVideoChunk streams into finite-duration,
// universally playable WebM blobs (Chrome, Edge, WebView2, Firefox, VLC, Discord, Shopify).

const textEncoder = new TextEncoder();

function encodeVintSize(size) {
  if (size < 0) throw new RangeError(`Invalid EBML size: ${size}`);
  if (size < 0x7f) {
    return new Uint8Array([0x80 | size]);
  }
  if (size < 0x3fff) {
    return new Uint8Array([0x40 | (size >>> 8), size & 0xff]);
  }
  if (size < 0x1fffff) {
    return new Uint8Array([0x20 | (size >>> 16), (size >>> 8) & 0xff, size & 0xff]);
  }
  if (size < 0x0fffffff) {
    return new Uint8Array([
      0x10 | (size >>> 24),
      (size >>> 16) & 0xff,
      (size >>> 8) & 0xff,
      size & 0xff,
    ]);
  }
  // 5-byte VINT supports up to ~34 GB
  const hi = Math.floor(size / 0x100000000);
  const lo = size >>> 0;
  return new Uint8Array([
    0x08 | (hi & 0x07),
    (lo >>> 24) & 0xff,
    (lo >>> 16) & 0xff,
    (lo >>> 8) & 0xff,
    lo & 0xff,
  ]);
}

function encodeUint(value) {
  let n = Math.max(0, Math.floor(value));
  if (n === 0) return new Uint8Array([0]);
  const bytes = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return new Uint8Array(bytes);
}

function encodeFloat64(value) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, Number(value) || 0, false);
  return new Uint8Array(buf);
}

function encodeString(str) {
  return textEncoder.encode(String(str));
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function ebmlElement(idBytes, payloadBytes) {
  const id = idBytes instanceof Uint8Array ? idBytes : new Uint8Array(idBytes);
  const data = payloadBytes instanceof Uint8Array ? payloadBytes : concatBytes(payloadBytes);
  return concatBytes([id, encodeVintSize(data.byteLength), data]);
}

/**
 * Mux an array of encoded video frames into a complete, finite-duration WebM container.
 *
 * @param {object} opts
 * @param {number} opts.width - Pixel width (even integer)
 * @param {number} opts.height - Pixel height (even integer)
 * @param {number} [opts.fps=24] - Nominal frame rate
 * @param {'V_VP9'|'V_VP8'} [opts.codecId='V_VP9'] - Matroska Video CodecID
 * @param {Array<{ data: Uint8Array, timestampMs: number, isKeyFrame: boolean }>} opts.frames
 * @returns {Uint8Array}
 */
export function muxWebmVideo({
  width,
  height,
  fps = 24,
  codecId = 'V_VP9',
  frames = [],
} = {}) {
  const safeW = Math.max(2, Math.round(width) & ~1);
  const safeH = Math.max(2, Math.round(height) & ~1);
  const safeFps = Math.max(1, Number(fps) || 24);
  const frameDurationMs = 1000 / safeFps;

  const sorted = [...frames].sort((a, b) => a.timestampMs - b.timestampMs);
  const lastTs = sorted.length > 0 ? sorted[sorted.length - 1].timestampMs : 0;
  const durationMs = Math.max(frameDurationMs, lastTs + frameDurationMs);

  // 1. EBML Header
  const ebmlHeader = ebmlElement([0x1a, 0x45, 0xdf, 0xa3], [
    ebmlElement([0x42, 0x86], encodeUint(1)), // EBMLVersion
    ebmlElement([0x42, 0xf7], encodeUint(1)), // EBMLReadVersion
    ebmlElement([0x42, 0xf2], encodeUint(4)), // EBMLMaxIDLength
    ebmlElement([0x42, 0xf3], encodeUint(8)), // EBMLMaxSizeLength
    ebmlElement([0x42, 0x82], encodeString('webm')), // DocType
    ebmlElement([0x42, 0x87], encodeUint(codecId === 'V_VP9' ? 4 : 2)), // DocTypeVersion
    ebmlElement([0x42, 0x85], encodeUint(2)), // DocTypeReadVersion
  ]);

  // 2. Segment Info (TimestampScale = 1,000,000 ns = 1 ms)
  const info = ebmlElement([0x15, 0x49, 0xa9, 0x66], [
    ebmlElement([0x2a, 0xd7, 0xb1], encodeUint(1_000_000)),
    ebmlElement([0x4d, 0x80], encodeString('NovAura Sovereign WebM Muxer')),
    ebmlElement([0x57, 0x41], encodeString('NovAura Sovereign 3D Studio')),
    ebmlElement([0x44, 0x89], encodeFloat64(durationMs)),
  ]);

  // 3. Tracks (Single video track #1)
  const videoEntry = ebmlElement([0xe0], [
    ebmlElement([0xb0], encodeUint(safeW)), // PixelWidth
    ebmlElement([0xba], encodeUint(safeH)), // PixelHeight
  ]);
  const trackEntry = ebmlElement([0xae], [
    ebmlElement([0xd7], encodeUint(1)), // TrackNumber
    ebmlElement([0x73, 0xc5], encodeUint(1)), // TrackUID
    ebmlElement([0x83], encodeUint(1)), // TrackType: 1 = video
    ebmlElement([0x86], encodeString(codecId)), // CodecID
    ebmlElement([0x23, 0xe3, 0x83], encodeUint(Math.round(1_000_000_000 / safeFps))), // DefaultDuration (ns)
    videoEntry,
  ]);
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], [trackEntry]);

  // 4. Clusters & SimpleBlocks (new Cluster on keyframe or >= 30s span to keep int16 relative time in range)
  const clusters = [];
  let clusterStartMs = 0;
  let clusterBlocks = [];

  const flushCluster = () => {
    if (clusterBlocks.length === 0) return;
    clusters.push(
      ebmlElement([0x1f, 0x43, 0xb6, 0x75], [
        ebmlElement([0xe7], encodeUint(clusterStartMs)),
        ...clusterBlocks,
      ])
    );
    clusterBlocks = [];
  };

  for (let i = 0; i < sorted.length; i++) {
    const f = sorted[i];
    const tsMs = Math.max(0, Math.round(f.timestampMs));
    const needNewCluster =
      clusterBlocks.length === 0 ||
      (f.isKeyFrame && tsMs - clusterStartMs >= 1000) ||
      tsMs - clusterStartMs > 30000;

    if (needNewCluster) {
      flushCluster();
      clusterStartMs = tsMs;
    }

    const relMs = Math.max(-32768, Math.min(32767, tsMs - clusterStartMs));
    const header = new Uint8Array(4);
    header[0] = 0x81; // Track #1 VINT
    header[1] = (relMs >> 8) & 0xff;
    header[2] = relMs & 0xff;
    header[3] = f.isKeyFrame ? 0x80 : 0x00;

    const payload = f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data);
    clusterBlocks.push(ebmlElement([0xa3], [header, payload]));
  }
  flushCluster();

  // 5. Segment wrapping Info + Tracks + Clusters
  const segment = ebmlElement([0x18, 0x53, 0x80, 0x67], [info, tracks, ...clusters]);

  return concatBytes([ebmlHeader, segment]);
}
