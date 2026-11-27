/**
 * mockup3dEngine.js — Interactive Three.js WebGL 3D Product Mockup Studio Engine.
 *
 * Builds 6 real commercial physical 3D products with PBR materials, studio lighting rigs,
 * orbit camera controls, 2K/4K transparent PNG snapshot export, and 360-degree Turntable WebM recording:
 *   1. `tcg_slab`      — Graded Acrylic Collector TCG Slab (w/ live custom grade plaque & holo sheen)
 *   2. `booster_pack`  — Sculpted Pillow-Pouch Metallic Foil Sealed Booster Pack
 *   3. `apparel_tee`   — Heavyweight Studio Tee / Streetwear Apparel Display
 *   4. `ceramic_mug`   — Glazed 11oz Ceramic Mug w/ Panoramic Wrap & C-Handle
 *   5. `hardcover_book`— Collector Hardcover Art Book / Novel w/ Paper Block & Spine
 *   6. `framed_poster` — Museum Matte Framed Gallery Print w/ Glass Specularity
 */

import * as THREE from 'three';
import { muxWebmVideo } from './webmMuxer.js';

export const MOCKUP_3D_MODELS = [
  { id: 'tcg_slab', label: 'Graded TCG Slab', icon: '💎', aspect: '2.5:3.5', defaultColor: '#0f172a', badge: 'Acrylic + Grade 10' },
  { id: 'booster_pack', label: 'Foil Booster Pack', icon: '⚡', aspect: '2.6:4.1', defaultColor: '#1e293b', badge: 'Metallic Pouch' },
  { id: 'apparel_tee', label: 'Heavyweight Tee', icon: '👕', aspect: '1:1', defaultColor: '#273449', badge: 'Apparel Merch' },
  { id: 'ceramic_mug', label: '11oz Ceramic Mug', icon: '☕', aspect: '2.2:1', defaultColor: '#f8fafc', badge: 'Glazed Wrap' },
  { id: 'hardcover_book', label: 'Hardcover Book', icon: '📘', aspect: '2.5:3.6', defaultColor: '#1e293b', badge: 'Collector Edition' },
  { id: 'framed_poster', label: 'Framed Art Print', icon: '🖼️', aspect: '3:4', defaultColor: '#292524', badge: 'Gallery Frame' },
];

export const MOCKUP_LIGHTING_PRESETS = [
  {
    id: 'cyber_neon',
    label: 'Cyber Neon Studio',
    bg: '#050816',
    ambient: [0xdbeafe, 0.72],
    key: [0xffffff, 2.2, [5, 7, 7]],
    rim1: [0x22d3ee, 2.4, [-6, 4, -4]],
    rim2: [0xe879f9, 1.9, [6, -2, -5]],
    floorColor: '#0b1224',
  },
  {
    id: 'gallery_daylight',
    label: 'Gallery Daylight',
    bg: '#111827',
    ambient: [0xffffff, 1.05],
    key: [0xfffbeb, 2.4, [4, 8, 7]],
    rim1: [0xe0f2fe, 1.4, [-6, 5, 2]],
    rim2: [0xfef3c7, 1.0, [4, -3, -6]],
    floorColor: '#1f2937',
  },
  {
    id: 'luxury_gold',
    label: 'Luxury Obsidian & Gold',
    bg: '#07060a',
    ambient: [0xfef3c7, 0.55],
    key: [0xfff7ed, 2.1, [4, 7, 6]],
    rim1: [0xf59e0b, 2.8, [-6, 4, -3]],
    rim2: [0xfde68a, 1.6, [5, 1, -5]],
    floorColor: '#120f0b',
  },
  {
    id: 'ecommerce_white',
    label: 'Clean E-Commerce White',
    bg: '#f1f5f9',
    ambient: [0xffffff, 1.45],
    key: [0xffffff, 2.0, [4, 8, 8]],
    rim1: [0xe2e8f0, 1.1, [-6, 5, 3]],
    rim2: [0xf8fafc, 1.0, [5, 2, -5]],
    floorColor: '#e2e8f0',
  },
];

/**
 * Generate a crisp default collector showcase Canvas texture when no user image has been uploaded yet.
 */
export function createDefaultShowcaseArtworkCanvas(title = 'NOVAURA SOVEREIGN', subtitle = 'FIRST EDITION • 300 DPI') {
  const c = document.createElement('canvas');
  c.width = 750;
  c.height = 1050;
  const ctx = c.getContext('2d');

  const bg = ctx.createLinearGradient(0, 0, 750, 1050);
  bg.addColorStop(0, '#0f172a');
  bg.addColorStop(0.5, '#1e1b4b');
  bg.addColorStop(1, '#020617');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 750, 1050);

  // Radial plasma halo
  const halo = ctx.createRadialGradient(375, 440, 20, 375, 440, 340);
  halo.addColorStop(0, 'rgba(34,211,238,0.85)');
  halo.addColorStop(0.45, 'rgba(192,132,252,0.38)');
  halo.addColorStop(1, 'rgba(2,6,23,0)');
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, 750, 1050);

  // Outer metallic frame
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 14;
  ctx.strokeRect(24, 24, 702, 1002);
  ctx.strokeStyle = '#f59e0b';
  ctx.lineWidth = 4;
  ctx.strokeRect(42, 42, 666, 966);

  // Geometric faceted diamond emblem
  ctx.save();
  ctx.translate(375, 440);
  for (let r = 210; r >= 90; r -= 40) {
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.strokeStyle = r === 210 ? 'rgba(56,189,248,0.6)' : 'rgba(232,121,249,0.45)';
    ctx.lineWidth = 3;
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(0, -175);
  ctx.lineTo(135, 0);
  ctx.lineTo(0, 175);
  ctx.lineTo(-135, 0);
  ctx.closePath();
  const gemGrad = ctx.createLinearGradient(-135, -175, 135, 175);
  gemGrad.addColorStop(0, '#22d3ee');
  gemGrad.addColorStop(0.5, '#f8fafc');
  gemGrad.addColorStop(1, '#c084fc');
  ctx.fillStyle = gemGrad;
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.restore();

  // Title banner & footer
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.font = '900 44px "Segoe UI", system-ui, sans-serif';
  ctx.fillText(String(title).toUpperCase().slice(0, 22), 375, 760);

  ctx.fillStyle = '#38bdf8';
  ctx.font = 'bold 22px ui-monospace, Consolas, monospace';
  ctx.fillText(String(subtitle).toUpperCase().slice(0, 32), 375, 816);

  ctx.fillStyle = '#fbbf24';
  ctx.font = 'bold 20px Georgia, serif';
  ctx.fillText('MYTHIC CATALYST  •  ATK 48 / DEF 44', 375, 920);
  return c;
}

function createSlabLabelTexture({ grade = 'GEM MT 10', title = 'SOVEREIGN FIRST EDITION', serial = 'CERT #NVA-001098' }) {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 128;
  const ctx = c.getContext('2d');

  // Metallic dark header label with gold trim
  const grad = ctx.createLinearGradient(0, 0, 512, 128);
  grad.addColorStop(0, '#0f172a');
  grad.addColorStop(0.5, '#1e293b');
  grad.addColorStop(1, '#090d1a');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 128);

  ctx.strokeStyle = '#fbbf24';
  ctx.lineWidth = 6;
  ctx.strokeRect(5, 5, 502, 118);

  ctx.fillStyle = '#fbbf24';
  ctx.font = 'bold 16px ui-monospace, Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.fillText('NOVAURA AUTHENTICATION', 22, 34);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 22px "Segoe UI", system-ui, sans-serif';
  ctx.fillText(String(title || 'FIRST EDITION').toUpperCase().slice(0, 24), 22, 70);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '15px ui-monospace, Consolas, monospace';
  ctx.fillText(String(serial || 'CERT #NVA-001'), 22, 102);

  // Right-side big Grade 10 badge box
  ctx.fillStyle = '#fbbf24';
  ctx.fillRect(374, 16, 118, 96);
  ctx.fillStyle = '#090d1a';
  ctx.textAlign = 'center';
  ctx.font = 'bold 15px "Segoe UI", sans-serif';
  ctx.fillText(String(grade || 'GEM MT').replace(/\s*\d+$/, '').trim() || 'GEM MT', 433, 44);
  ctx.font = '900 46px Georgia, serif';
  const numMatch = String(grade || '10').match(/\d+(\.\d+)?$/);
  ctx.fillText(numMatch ? numMatch[0] : '10', 433, 94);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createBookPagesTexture() {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 512;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#f3ead8';
  ctx.fillRect(0, 0, 128, 512);
  ctx.fillStyle = 'rgba(120,100,72,0.22)';
  for (let x = 2; x < 128; x += 4) {
    ctx.fillRect(x, 0, 1.5, 512);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createMugWrapTexture(artSource, ceramicColor = '#f8fafc') {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 512;
  const ctx = c.getContext('2d');
  ctx.fillStyle = ceramicColor || '#f8fafc';
  ctx.fillRect(0, 0, 1024, 512);
  if (artSource) {
    // Place artwork cleanly on the visible front-facing wrap arc of the mug
    const targetH = 420;
    const aspect = (artSource.width || 750) / Math.max(1, artSource.height || 1050);
    const targetW = Math.min(480, Math.round(targetH * aspect));
    const dx = Math.round((1024 - targetW) / 2);
    const dy = Math.round((512 - targetH) / 2);
    ctx.drawImage(artSource, dx, dy, targetW, targetH);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Construct a real 3D Three.js Group for the requested commercial product model.
 */
export function buildMockupProductGroup({
  modelId = 'tcg_slab',
  artTexture,
  artSource = null,
  bodyColor = '#0f172a',
  holoSheen = true,
  slabTitle = 'SOVEREIGN FIRST EDITION',
  slabGrade = 'GEM MT 10',
}) {
  const group = new THREE.Group();
  const baseCol = new THREE.Color(bodyColor || '#0f172a');

  if (modelId === 'tcg_slab') {
    // 1. Recessed inner collector card (exact 2.5 x 3.5 proportions)
    const cardMat = new THREE.MeshPhysicalMaterial({
      map: artTexture,
      roughness: holoSheen ? 0.18 : 0.42,
      metalness: holoSheen ? 0.35 : 0.05,
      clearcoat: holoSheen ? 1.0 : 0.2,
      clearcoatRoughness: 0.12,
      iridescence: holoSheen ? 0.85 : 0,
      iridescenceIOR: 1.4,
    });
    const cardBackMat = new THREE.MeshStandardMaterial({ color: baseCol, roughness: 0.45, metalness: 0.25 });
    const cardSideMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.4 });
    const cardMesh = new THREE.Mesh(
      new THREE.BoxGeometry(2.5, 3.5, 0.05),
      [cardSideMat, cardSideMat, cardSideMat, cardSideMat, cardMat, cardBackMat]
    );
    cardMesh.position.set(0, -0.35, 0);
    group.add(cardMesh);

    // 2. Top Authentication Grade Label Plaque
    const labelTex = createSlabLabelTexture({ title: slabTitle, grade: slabGrade });
    const labelMat = new THREE.MeshStandardMaterial({ map: labelTex, roughness: 0.3, metalness: 0.25 });
    const labelDark = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.5 });
    const labelMesh = new THREE.Mesh(
      new THREE.BoxGeometry(2.48, 0.62, 0.05),
      [labelDark, labelDark, labelDark, labelDark, labelMat, labelDark]
    );
    labelMesh.position.set(0, 1.85, 0);
    group.add(labelMesh);

    // 3. Outer Crystal-Clear Beveled Acrylic Slab Shell
    const acrylicMat = new THREE.MeshPhysicalMaterial({
      color: 0xe0f2fe,
      transparent: true,
      opacity: 0.22,
      roughness: 0.06,
      metalness: 0.05,
      clearcoat: 1.0,
      clearcoatRoughness: 0.04,
      reflectivity: 0.95,
      depthWrite: false,
    });
    const slabOuter = new THREE.Mesh(new THREE.BoxGeometry(2.96, 4.78, 0.28), acrylicMat);
    slabOuter.position.set(0, 0.05, 0);
    group.add(slabOuter);

    // Crisp Frosted Acrylic Rim Frame Bars (adds unmistakable graded slab silhouette)
    const rimMat = new THREE.MeshPhysicalMaterial({
      color: 0xcbd5e1,
      transparent: true,
      opacity: 0.52,
      roughness: 0.18,
      metalness: 0.15,
      clearcoat: 0.9,
    });
    const topBar = new THREE.Mesh(new THREE.BoxGeometry(2.96, 0.14, 0.28), rimMat);
    topBar.position.set(0, 2.38, 0);
    const botBar = new THREE.Mesh(new THREE.BoxGeometry(2.96, 0.14, 0.28), rimMat);
    botBar.position.set(0, -2.28, 0);
    const leftBar = new THREE.Mesh(new THREE.BoxGeometry(0.14, 4.78, 0.28), rimMat);
    leftBar.position.set(-1.41, 0.05, 0);
    const rightBar = new THREE.Mesh(new THREE.BoxGeometry(0.14, 4.78, 0.28), rimMat);
    rightBar.position.set(1.41, 0.05, 0);
    const dividerBar = new THREE.Mesh(new THREE.BoxGeometry(2.74, 0.08, 0.22), rimMat);
    dividerBar.position.set(0, 1.48, 0);
    group.add(topBar, botBar, leftBar, rightBar, dividerBar);
  } else if (modelId === 'booster_pack') {
    // Sculpted bulging pillow-pouch geometry (curved sinusoidal thickness profile!)
    const pouchGeo = new THREE.BoxGeometry(2.55, 3.85, 0.38, 22, 24, 4);
    const pos = pouchGeo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      const nx = (x / 1.275); // -1..1
      const ny = (y / 1.925); // -1..1
      const bulge = Math.cos(nx * Math.PI * 0.48) * Math.cos(ny * Math.PI * 0.46);
      const pinch = Math.max(0.06, bulge);
      pos.setZ(i, z * pinch * 1.45);
    }
    pouchGeo.computeVertexNormals();

    const frontMat = new THREE.MeshPhysicalMaterial({
      map: artTexture,
      roughness: 0.22,
      metalness: 0.5,
      clearcoat: 0.9,
      iridescence: holoSheen ? 0.9 : 0.2,
    });
    const foilBackMat = new THREE.MeshStandardMaterial({
      color: baseCol,
      roughness: 0.24,
      metalness: 0.85,
    });
    const pouchMesh = new THREE.Mesh(pouchGeo, [foilBackMat, foilBackMat, foilBackMat, foilBackMat, frontMat, foilBackMat]);
    group.add(pouchMesh);

    // Metallic crimped top & bottom seals with ribbed ridges
    const crimpMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.2, metalness: 0.92 });
    const topCrimp = new THREE.Mesh(new THREE.BoxGeometry(2.58, 0.34, 0.05), crimpMat);
    topCrimp.position.set(0, 2.08, 0);
    const botCrimp = new THREE.Mesh(new THREE.BoxGeometry(2.58, 0.34, 0.05), crimpMat);
    botCrimp.position.set(0, -2.08, 0);
    group.add(topCrimp, botCrimp);

    // Vertical crimp flutes
    const fluteMat = new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.35, metalness: 0.8 });
    for (let fx = -1.18; fx <= 1.18; fx += 0.14) {
      const fTop = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.32, 0.068), fluteMat);
      fTop.position.set(fx, 2.08, 0);
      const fBot = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.32, 0.068), fluteMat);
      fBot.position.set(fx, -2.08, 0);
      group.add(fTop, fBot);
    }
  } else if (modelId === 'apparel_tee') {
    const fabricMat = new THREE.MeshStandardMaterial({
      color: baseCol,
      roughness: 0.88,
      metalness: 0.03,
    });
    const innerDarkMat = new THREE.MeshStandardMaterial({
      color: 0x090d16,
      roughness: 0.95,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });

    // Sculpted tailored heavyweight crewneck torso: contoured chest, natural shoulder slope,
    // gentle waist drape, bottom hem flare, and scooped front neckline notch.
    const torsoGeo = new THREE.CylinderGeometry(1.0, 1.0, 3.05, 56, 28, true);
    const tPos = torsoGeo.attributes.position;
    for (let i = 0; i < tPos.count; i++) {
      const x = tPos.getX(i);
      const y = tPos.getY(i);
      const z = tPos.getZ(i);
      const ang = Math.atan2(z, x); // 0=+X, pi/2=+Z (front), -pi/2=-Z (back)
      const ny = (y + 1.525) / 3.05; // 0 = hem, 1 = shoulder top

      // Width profile: subtle hem ease -> slight waist taper -> broad chest/shoulders -> shoulder yoke taper
      const widthProfile = ny > 0.84
        ? 1.19 - Math.pow((ny - 0.84) / 0.16, 1.8) * 0.42
        : 1.13 + Math.sin(ny * Math.PI * 0.9) * 0.08 + (ny < 0.12 ? (0.12 - ny) * 0.18 : 0);

      // Depth profile: fuller chest in front (+Z), flatter back (-Z), tapered toward top/hem
      const isFront = Math.sin(ang) > 0;
      const chestContour = isFront ? Math.exp(-Math.pow((ny - 0.68) / 0.24, 2)) * 0.14 : -0.02;
      const depthProfile = (0.43 + chestContour) * (ny > 0.86 ? 1 - ((ny - 0.86) / 0.14) * 0.28 : 1);

      // Soft vertical cloth drape ripples along lower torso
      const drape = (1 - ny) * Math.sin(ang * 5.0 + ny * 2.0) * 0.018;

      // Natural shoulder slope down toward sleeves and front crew-neck scoop
      let nextY = y;
      if (ny > 0.82) {
        const edgeFactor = Math.abs(Math.cos(ang)); // 1 at left/right shoulders, 0 at center neck
        nextY -= ((ny - 0.82) / 0.18) * edgeFactor * 0.14;
      }
      if (ny > 0.88 && isFront) {
        const centerFront = Math.max(0, Math.sin(ang));
        nextY -= Math.pow(centerFront, 3) * ((ny - 0.88) / 0.12) * 0.22;
      }

      tPos.setXYZ(
        i,
        Math.cos(ang) * (widthProfile + drape),
        nextY,
        Math.sin(ang) * (depthProfile + drape * 0.45)
      );
    }
    torsoGeo.computeVertexNormals();
    const torso = new THREE.Mesh(torsoGeo, fabricMat);
    torso.position.set(0, -0.18, 0);
    group.add(torso);

    // Inner torso shadow lining so neck opening & bottom hem have realistic garment depth
    const innerTorso = new THREE.Mesh(torsoGeo.clone(), innerDarkMat);
    innerTorso.scale.set(0.96, 0.99, 0.94);
    innerTorso.position.set(0, -0.19, 0);
    group.add(innerTorso);

    // Contoured shoulder yoke cap closing the top seam cleanly around the collar
    const yokeGeo = new THREE.CylinderGeometry(0.42, 1.14, 0.34, 48, 8, true);
    yokeGeo.scale(1.0, 1.0, 0.42);
    const yoke = new THREE.Mesh(yokeGeo, fabricMat);
    yoke.position.set(0, 1.18, -0.01);
    group.add(yoke);

    // Double-needle stitched bottom hem rib band
    const hemGeo = new THREE.TorusGeometry(1.14, 0.036, 12, 48);
    hemGeo.rotateX(Math.PI / 2);
    hemGeo.scale(1.0, 1.0, 0.41);
    const hem = new THREE.Mesh(hemGeo, fabricMat);
    hem.position.set(0, -1.70, 0);
    group.add(hem);

    // Tailored sculpted sleeves with natural upper-arm curve, tapered cuff, and dark cuff interior
    const buildTailoredSleeve = (side) => {
      const sleeveGroup = new THREE.Group();
      const sGeo = new THREE.CylinderGeometry(0.46, 0.35, 1.24, 32, 12, true);
      const sPos = sGeo.attributes.position;
      for (let i = 0; i < sPos.count; i++) {
        const sx = sPos.getX(i);
        const sy = sPos.getY(i);
        const sz = sPos.getZ(i);
        const t = (sy + 0.62) / 1.24; // 0 = cuff, 1 = shoulder cap
        const bell = 1.0 + Math.sin(t * Math.PI) * 0.08;
        sPos.setXYZ(i, sx * bell, sy, sz * 0.72 * bell);
      }
      sGeo.computeVertexNormals();
      const outer = new THREE.Mesh(sGeo, fabricMat);
      const inner = new THREE.Mesh(sGeo.clone(), innerDarkMat);
      inner.scale.set(0.93, 0.99, 0.92);

      // Stitched sleeve cuff ring
      const cuffRing = new THREE.Mesh(new THREE.TorusGeometry(0.35, 0.025, 10, 28), fabricMat);
      cuffRing.rotation.x = Math.PI / 2;
      cuffRing.scale.set(1.0, 0.72, 1.0);
      cuffRing.position.set(0, -0.62, 0);

      // Smooth shoulder deltoid cap blending sleeve into torso
      const capGeo = new THREE.SphereGeometry(0.46, 24, 16, 0, Math.PI * 2, 0, Math.PI * 0.55);
      capGeo.scale(1.0, 0.78, 0.72);
      const cap = new THREE.Mesh(capGeo, fabricMat);
      cap.position.set(0, 0.52, 0);

      sleeveGroup.add(outer, inner, cuffRing, cap);
      sleeveGroup.position.set(side * 1.44, 0.69, -0.01);
      sleeveGroup.rotation.z = side * 0.54;
      return sleeveGroup;
    };
    group.add(buildTailoredSleeve(-1), buildTailoredSleeve(1));

    // Ribbed crewneck collar band dipped slightly in front
    const collarGeo = new THREE.TorusGeometry(0.44, 0.075, 16, 40);
    collarGeo.rotateX(Math.PI / 2);
    collarGeo.scale(1.06, 1.0, 0.78);
    const cPos = collarGeo.attributes.position;
    for (let i = 0; i < cPos.count; i++) {
      const cz = cPos.getZ(i);
      if (cz > 0) cPos.setY(i, cPos.getY(i) - cz * 0.24);
    }
    collarGeo.computeVertexNormals();
    const collar = new THREE.Mesh(collarGeo, fabricMat);
    collar.position.set(0, 1.34, 0.01);
    group.add(collar);

    // Curved front chest DTG artwork print contoured to the sculpted chest profile
    const printGeo = new THREE.CylinderGeometry(1.175, 1.155, 1.66, 36, 14, true, -0.56, 1.12);
    const pPos = printGeo.attributes.position;
    for (let i = 0; i < pPos.count; i++) {
      const px = pPos.getX(i);
      const py = pPos.getY(i);
      const pz = pPos.getZ(i);
      const ny = (py + 0.83) / 1.66;
      const chestLift = Math.exp(-Math.pow((ny - 0.62) / 0.34, 2)) * 0.095;
      pPos.setXYZ(i, px, py, pz * 0.48 + chestLift);
    }
    printGeo.computeVertexNormals();
    const printMat = new THREE.MeshStandardMaterial({
      map: artTexture,
      roughness: 0.76,
      metalness: 0.04,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    const printMesh = new THREE.Mesh(printGeo, printMat);
    printMesh.position.set(0, 0.14, 0.025);
    group.add(printMesh);
  } else if (modelId === 'ceramic_mug') {
    const glazeMat = new THREE.MeshPhysicalMaterial({
      color: baseCol,
      roughness: 0.1,
      metalness: 0.02,
      clearcoat: 1.0,
      clearcoatRoughness: 0.06,
    });
    const wrapTex = createMugWrapTexture(artSource, bodyColor);
    const outerMat = new THREE.MeshPhysicalMaterial({
      map: wrapTex,
      roughness: 0.1,
      metalness: 0.02,
      clearcoat: 1.0,
      clearcoatRoughness: 0.06,
    });

    const outerCyl = new THREE.Mesh(new THREE.CylinderGeometry(1.18, 1.13, 2.55, 64, 1, true), outerMat);
    outerCyl.rotation.y = Math.PI;
    group.add(outerCyl);

    const innerMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.25, side: THREE.BackSide });
    const innerCyl = new THREE.Mesh(new THREE.CylinderGeometry(1.06, 1.02, 2.42, 48, 1, true), innerMat);
    innerCyl.position.y = 0.05;
    group.add(innerCyl);

    const rim = new THREE.Mesh(new THREE.TorusGeometry(1.12, 0.065, 16, 64), glazeMat);
    rim.rotation.x = Math.PI / 2;
    rim.position.y = 1.27;
    group.add(rim);

    const bottom = new THREE.Mesh(new THREE.CylinderGeometry(1.13, 1.13, 0.12, 48), glazeMat);
    bottom.position.y = -1.22;
    group.add(bottom);

    // Ergonomic curved ceramic C-handle positioned clearly visible on the right profile
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.68, 0.145, 18, 40, Math.PI * 1.18), glazeMat);
    handle.position.set(1.16, 0.04, 0);
    handle.rotation.z = -Math.PI * 0.59;
    group.add(handle);
  } else if (modelId === 'hardcover_book') {
    const coverMat = new THREE.MeshStandardMaterial({ color: baseCol, roughness: 0.58, metalness: 0.12 });
    const frontMat = new THREE.MeshPhysicalMaterial({
      map: artTexture,
      roughness: 0.35,
      metalness: holoSheen ? 0.25 : 0.05,
      clearcoat: holoSheen ? 0.65 : 0.15,
    });
    const pagesTex = createBookPagesTexture();
    const pagesMat = new THREE.MeshStandardMaterial({ map: pagesTex, roughness: 0.85 });

    // Front cover board
    const frontBoard = new THREE.Mesh(
      new THREE.BoxGeometry(2.58, 3.68, 0.08),
      [coverMat, coverMat, coverMat, coverMat, frontMat, coverMat]
    );
    frontBoard.position.set(0.03, 0, 0.31);
    // Back cover board
    const backBoard = new THREE.Mesh(new THREE.BoxGeometry(2.58, 3.68, 0.08), coverMat);
    backBoard.position.set(0.03, 0, -0.31);
    // Spine
    const spine = new THREE.Mesh(new THREE.BoxGeometry(0.11, 3.68, 0.7), coverMat);
    spine.position.set(-1.26, 0, 0);
    // Cream paper page-block
    const pageBlock = new THREE.Mesh(new THREE.BoxGeometry(2.44, 3.52, 0.54), pagesMat);
    pageBlock.position.set(0.04, 0, 0);
    group.add(frontBoard, backBoard, spine, pageBlock);
  } else {
    // `framed_poster` — Gallery Matte Framed Print
    const frameMat = new THREE.MeshStandardMaterial({
      color: baseCol,
      roughness: 0.32,
      metalness: 0.45,
    });
    const matBoardMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.88 });
    const artMat = new THREE.MeshStandardMaterial({ map: artTexture, roughness: 0.42 });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.1,
      roughness: 0.04,
      clearcoat: 1.0,
      depthWrite: false,
    });

    const w = 3.1;
    const h = 4.1;
    const bar = 0.2;
    const depth = 0.24;

    const topRail = new THREE.Mesh(new THREE.BoxGeometry(w, bar, depth), frameMat);
    topRail.position.set(0, h / 2 - bar / 2, 0);
    const botRail = new THREE.Mesh(new THREE.BoxGeometry(w, bar, depth), frameMat);
    botRail.position.set(0, -h / 2 + bar / 2, 0);
    const leftRail = new THREE.Mesh(new THREE.BoxGeometry(bar, h, depth), frameMat);
    leftRail.position.set(-w / 2 + bar / 2, 0, 0);
    const rightRail = new THREE.Mesh(new THREE.BoxGeometry(bar, h, depth), frameMat);
    rightRail.position.set(w / 2 - bar / 2, 0, 0);

    const backing = new THREE.Mesh(new THREE.BoxGeometry(w - bar, h - bar, 0.06), matBoardMat);
    backing.position.set(0, 0, -0.05);

    const artPlane = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 3.08), artMat);
    artPlane.position.set(0, 0, -0.01);

    const glass = new THREE.Mesh(new THREE.PlaneGeometry(w - bar * 1.4, h - bar * 1.4), glassMat);
    glass.position.set(0, 0, 0.09);

    group.add(topRail, botRail, leftRail, rightRail, backing, artPlane, glass);
  }

  return group;
}

function disposeThreeGroup(group) {
  if (!group) return;
  group.traverse((obj) => {
    if (obj.geometry) obj.geometry.dispose();
    if (obj.material) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (m.map && m.map._ownedByMockup) m.map.dispose();
        m.dispose();
      }
    }
  });
}

/**
 * Create a self-contained, interactive Three.js 3D Product Mockup viewport controller.
 * Manages WebGLRenderer, studio lighting rigs, orbit drag/zoom, auto-spin turntable,
 * live texture & product switching, 2K transparent PNG export, and 360° WebM recording.
 */
export function createMockup3DController(canvas, initialOpts = {}) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 100);
  camera.position.set(0, 0.35, 8.8);
  camera.lookAt(0, 0, 0);

  // Studio Lights
  const ambientLight = new THREE.AmbientLight(0xdbeafe, 0.8);
  const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
  const rimLight1 = new THREE.PointLight(0x22d3ee, 2.4, 30);
  const rimLight2 = new THREE.PointLight(0xe879f9, 1.8, 30);
  scene.add(ambientLight, keyLight, rimLight1, rimLight2);

  // Subtle grounded studio pedestal shadow disc
  const floorGeo = new THREE.CircleGeometry(3.4, 48);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x0b1224,
    roughness: 0.72,
    metalness: 0.25,
    transparent: true,
    opacity: 0.55,
  });
  const floorMesh = new THREE.Mesh(floorGeo, floorMat);
  floorMesh.rotation.x = -Math.PI / 2;
  floorMesh.position.y = -2.55;
  scene.add(floorMesh);

  let state = {
    modelId: initialOpts.modelId || 'tcg_slab',
    lightingId: initialOpts.lightingId || 'cyber_neon',
    bodyColor: initialOpts.bodyColor || '#0f172a',
    holoSheen: initialOpts.holoSheen ?? true,
    autoSpin: initialOpts.autoSpin ?? true,
    transparentBg: initialOpts.transparentBg ?? false,
    slabTitle: initialOpts.slabTitle || 'SOVEREIGN FIRST EDITION',
    slabGrade: initialOpts.slabGrade || 'GEM MT 10',
  };

  let yaw = -0.32;
  let pitch = 0.08;
  let zoom = 8.8;
  let productGroup = null;
  let currentArtSource = createDefaultShowcaseArtworkCanvas();
  let currentArtTexture = new THREE.CanvasTexture(currentArtSource);
  currentArtTexture.colorSpace = THREE.SRGBColorSpace;

  const applyLighting = () => {
    const preset = MOCKUP_LIGHTING_PRESETS.find(p => p.id === state.lightingId) || MOCKUP_LIGHTING_PRESETS[0];
    ambientLight.color.setHex(preset.ambient[0]);
    ambientLight.intensity = preset.ambient[1];
    keyLight.color.setHex(preset.key[0]);
    keyLight.intensity = preset.key[1];
    keyLight.position.set(...preset.key[2]);
    rimLight1.color.setHex(preset.rim1[0]);
    rimLight1.intensity = preset.rim1[1];
    rimLight1.position.set(...preset.rim1[2]);
    rimLight2.color.setHex(preset.rim2[0]);
    rimLight2.intensity = preset.rim2[1];
    rimLight2.position.set(...preset.rim2[2]);
    floorMat.color.set(preset.floorColor);
    floorMesh.visible = !state.transparentBg;
    if (state.transparentBg) {
      renderer.setClearColor(0x000000, 0);
    } else {
      renderer.setClearColor(new THREE.Color(preset.bg), 1);
    }
  };

  const rebuildProduct = () => {
    if (productGroup) {
      scene.remove(productGroup);
      disposeThreeGroup(productGroup);
    }
    productGroup = buildMockupProductGroup({
      modelId: state.modelId,
      artTexture: currentArtTexture,
      artSource: currentArtSource,
      bodyColor: state.bodyColor,
      holoSheen: state.holoSheen,
      slabTitle: state.slabTitle,
      slabGrade: state.slabGrade,
    });
    productGroup.rotation.set(pitch, yaw, 0);
    scene.add(productGroup);
  };

  const renderFrame = () => {
    camera.position.z = zoom;
    camera.lookAt(0, 0, 0);
    if (productGroup) {
      productGroup.rotation.x = pitch;
      productGroup.rotation.y = yaw;
    }
    renderer.render(scene, camera);
  };

  const resize = (w, h) => {
    const width = Math.max(160, Math.round(w || canvas.clientWidth || 640));
    const height = Math.max(160, Math.round(h || canvas.clientHeight || 480));
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    renderFrame();
  };

  applyLighting();
  rebuildProduct();
  resize(canvas.clientWidth || 640, canvas.clientHeight || 480);

  let rafId = 0;
  let disposed = false;
  let lastTs = performance.now();
  const loop = (ts) => {
    if (disposed) return;
    const dt = Math.min(0.05, (ts - lastTs) / 1000);
    lastTs = ts;
    if (state.autoSpin && !dragging) {
      yaw += dt * 0.55;
    }
    renderFrame();
    rafId = requestAnimationFrame(loop);
  };

  // Interactive Orbit Pointer & Wheel Controls
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  const onPointerDown = (e) => {
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    yaw += dx * 0.011;
    pitch = Math.max(-1.1, Math.min(1.1, pitch + dy * 0.009));
    renderFrame();
  };
  const onPointerUp = (e) => {
    dragging = false;
    canvas.releasePointerCapture?.(e.pointerId);
  };
  const onWheel = (e) => {
    e.preventDefault();
    zoom = Math.max(4.4, Math.min(12.5, zoom + Math.sign(e.deltaY) * 0.45));
    renderFrame();
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });

  rafId = requestAnimationFrame(loop);

  return {
    resize,
    renderFrame,
    setOptions(patch = {}) {
      const needRebuild =
        (patch.modelId && patch.modelId !== state.modelId) ||
        (patch.bodyColor && patch.bodyColor !== state.bodyColor) ||
        (patch.holoSheen !== undefined && patch.holoSheen !== state.holoSheen) ||
        (patch.slabTitle !== undefined && patch.slabTitle !== state.slabTitle) ||
        (patch.slabGrade !== undefined && patch.slabGrade !== state.slabGrade);
      state = { ...state, ...patch };
      applyLighting();
      if (needRebuild) rebuildProduct();
      renderFrame();
    },
    async setArtworkUrl(url) {
      if (!url) return;
      const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.crossOrigin = 'anonymous';
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error('Could not load artwork texture for 3D mockup.'));
        im.src = url;
      });
      currentArtSource = img;
      const nextTex = new THREE.Texture(img);
      nextTex.colorSpace = THREE.SRGBColorSpace;
      nextTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy?.() || 4);
      nextTex.needsUpdate = true;
      if (currentArtTexture) currentArtTexture.dispose();
      currentArtTexture = nextTex;
      rebuildProduct();
      renderFrame();
    },
    resetCamera() {
      yaw = -0.32;
      pitch = 0.08;
      zoom = 8.8;
      renderFrame();
    },
    /**
     * Export a crisp high-resolution Studio PNG (solid lighting backdrop or transparent alpha PNG).
     */
    exportSnapshotPng({ width = 1600, height = 1600, transparent = false } = {}) {
      const prevW = canvas.width;
      const prevH = canvas.height;
      const prevTrans = state.transparentBg;
      const prevPr = renderer.getPixelRatio();

      renderer.setPixelRatio(1);
      state.transparentBg = transparent;
      applyLighting();
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
      renderFrame();
      const dataUrl = canvas.toDataURL('image/png');

      // Restore live viewport cleanly
      state.transparentBg = prevTrans;
      applyLighting();
      renderer.setPixelRatio(prevPr);
      resize(prevW / prevPr, prevH / prevPr);
      return dataUrl;
    },
    /**
     * Record a smooth, deterministic 360-degree Turntable WebM promotional video.
     * Primary: WebCodecs VideoEncoder (VP9/VP8) + standards-compliant EBML muxer (zero frame drops,
     * finite duration header, faster-than-realtime across GPU, SwiftShader & WebView2).
     * Fallback: MediaRecorder captureStream for non-WebCodecs browsers.
     */
    async recordTurntableWebm({ durationSec = 3.0, fps = 24 } = {}) {
      if (typeof document === 'undefined') {
        throw new Error('Canvas video recording is unavailable in this environment.');
      }
      const prevAutoSpin = state.autoSpin;
      state.autoSpin = false;

      const aspect = (canvas.height || 540) / Math.max(1, canvas.width || 720);
      const capCanvas = document.createElement('canvas');
      capCanvas.width = 720;
      capCanvas.height = Math.max(360, Math.min(720, Math.round(720 * aspect) & ~1));
      const capCtx = capCanvas.getContext('2d', { willReadFrequently: true });

      const preset = MOCKUP_LIGHTING_PRESETS.find(p => p.id === state.lightingId) || MOCKUP_LIGHTING_PRESETS[0];
      const bgFill = state.transparentBg ? '#050816' : (preset?.bg || '#050816');

      const paintFrame = () => {
        renderFrame();
        capCtx.fillStyle = bgFill;
        capCtx.fillRect(0, 0, capCanvas.width, capCanvas.height);
        capCtx.drawImage(canvas, 0, 0, capCanvas.width, capCanvas.height);
      };

      const startYaw = yaw;
      const totalFrames = Math.max(24, Math.round(durationSec * fps));

      try {
        // Path 1: Deterministic WebCodecs VideoEncoder + Pure-JS WebM EBML Muxer
        if (typeof VideoEncoder === 'function' && typeof VideoFrame === 'function') {
          const candidates = [
            { codec: 'vp09.00.10.08', codecId: 'V_VP9', mime: 'video/webm;codecs=vp9' },
            { codec: 'vp8', codecId: 'V_VP8', mime: 'video/webm;codecs=vp8' },
          ];
          let chosen = null;
          for (const cand of candidates) {
            for (const hw of ['no-preference', 'prefer-software']) {
              const cfg = {
                codec: cand.codec,
                width: capCanvas.width,
                height: capCanvas.height,
                bitrate: 2_200_000,
                framerate: fps,
                hardwareAcceleration: hw,
              };
              const res = await VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
              if (res?.supported) {
                chosen = { ...cand, cfg };
                break;
              }
            }
            if (chosen) break;
          }

          if (chosen) {
            const encodedFrames = [];
            let encodeErr = null;
            const encoder = new VideoEncoder({
              output: (chunk) => {
                const buf = new Uint8Array(chunk.byteLength);
                chunk.copyTo(buf);
                encodedFrames.push({
                  data: buf,
                  timestampMs: chunk.timestamp / 1000,
                  isKeyFrame: chunk.type === 'key',
                });
              },
              error: (err) => { encodeErr = err; },
            });
            encoder.configure(chosen.cfg);

            const frameDurUs = Math.round(1_000_000 / fps);
            for (let f = 0; f < totalFrames; f++) {
              if (encodeErr) break;
              yaw = startYaw + (f / totalFrames) * Math.PI * 2;
              paintFrame();
              const vf = new VideoFrame(capCanvas, {
                timestamp: f * frameDurUs,
                duration: frameDurUs,
              });
              encoder.encode(vf, { keyFrame: f % fps === 0 });
              vf.close();
              if (f % 6 === 5) await new Promise(r => setTimeout(r, 0));
            }
            await encoder.flush();
            encoder.close();

            if (!encodeErr && encodedFrames.length >= 12) {
              const webmBytes = muxWebmVideo({
                width: capCanvas.width,
                height: capCanvas.height,
                fps,
                codecId: chosen.codecId,
                frames: encodedFrames,
              });
              return new Blob([webmBytes], { type: chosen.mime });
            }
          }
        }

        // Path 2: Graceful MediaRecorder fallback for environments without WebCodecs
        if (typeof MediaRecorder === 'undefined') {
          throw new Error('Neither WebCodecs nor MediaRecorder is available in this environment.');
        }
        const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
          ? 'video/webm;codecs=vp9'
          : MediaRecorder.isTypeSupported('video/webm')
            ? 'video/webm'
            : '';
        paintFrame();
        const stream = capCanvas.captureStream(0);
        const videoTrack = stream.getVideoTracks?.()[0];
        const recorder = new MediaRecorder(
          stream,
          mimeType ? { mimeType, videoBitsPerSecond: 2_200_000 } : undefined
        );
        const chunks = [];
        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };
        const done = new Promise((resolve) => {
          recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
        });
        const frameMs = Math.max(28, Math.round((durationSec * 1000) / totalFrames));
        try {
          recorder.start();
          for (let f = 0; f <= totalFrames; f++) {
            yaw = startYaw + (f / totalFrames) * Math.PI * 2;
            paintFrame();
            videoTrack?.requestFrame?.();
            await new Promise(r => requestAnimationFrame(r));
            await new Promise(r => setTimeout(r, frameMs));
          }
          recorder.stop();
          return await done;
        } finally {
          stream.getTracks().forEach(t => t.stop());
        }
      } finally {
        state.autoSpin = prevAutoSpin;
      }
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      if (productGroup) disposeThreeGroup(productGroup);
      if (currentArtTexture) currentArtTexture.dispose();
      floorGeo.dispose();
      floorMat.dispose();
      renderer.dispose();
    },
  };
}
