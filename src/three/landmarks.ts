import * as THREE from 'three';
import { latToLocalZ, lngToLocalX } from './mercator';

/**
 * Simple, recognisable low-poly architectural landmarks in Hyderabad local-meter space:
 * - Charminar (17.36156 N, 78.47466 E)
 * - Buddha Statue, Gibraltar Rock, Hussain Sagar (17.41555 N, 78.47499 E)
 * - Telangana State Secretariat (17.41065 N, 78.46940 E)
 *
 * Uses one shared Lambert material (zero per-frame JS work, 3 draw calls total).
 */

function addBox(
  group: THREE.Group,
  mat: THREE.Material,
  w: number,
  h: number,
  d: number,
  x: number,
  yBase: number,
  z: number,
  ry = 0
): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, yBase + h * 0.5, z);
  if (ry !== 0) m.rotation.y = ry;
  group.add(m);
  return m;
}

function addCyl(
  group: THREE.Group,
  mat: THREE.Material,
  rTop: number,
  rBot: number,
  h: number,
  segs: number,
  x: number,
  yBase: number,
  z: number
): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBot, h, segs), mat);
  m.position.set(x, yBase + h * 0.5, z);
  group.add(m);
  return m;
}

function addDome(
  group: THREE.Group,
  mat: THREE.Material,
  r: number,
  x: number,
  yBase: number,
  z: number,
  scaleY = 1.0
): THREE.Mesh {
  const g = new THREE.SphereGeometry(r, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.55);
  const m = new THREE.Mesh(g, mat);
  m.position.set(x, yBase, z);
  m.scale.set(1, scaleY, 1);
  group.add(m);
  return m;
}

function createUplightTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255, 224, 150, 0.92)');
  grad.addColorStop(0.35, 'rgba(255, 190, 95, 0.35)');
  grad.addColorStop(1, 'rgba(255, 175, 65, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

export interface LandmarkRig {
  group: THREE.Group;
  updateLighting: (nightFactor: number) => void;
  dispose: () => void;
}

export function createHyderabadLandmarks(): LandmarkRig {
  const root = new THREE.Group();
  root.name = 'hyd-landmarks';

  const stoneMat = new THREE.MeshLambertMaterial({ color: 0xe6dac5 });
  const accentMat = new THREE.MeshLambertMaterial({ color: 0xd9c29c });
  const glowTex = createUplightTexture();
  const uplightMat = new THREE.MeshBasicMaterial({
    map: glowTex,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    opacity: 0.72,
  });

  const makeGlowPad = (x: number, y: number, z: number, size: number) => {
    const geom = new THREE.PlaneGeometry(size, size);
    geom.rotateX(-Math.PI / 2);
    const pad = new THREE.Mesh(geom, uplightMat);
    pad.position.set(x, y, z);
    pad.renderOrder = 3;
    root.add(pad);
  };

  // --- 1. Charminar (OSM way 238186115: 17.36160 N, 78.47464 E) ---
  {
    const cx = lngToLocalX(78.47464);
    const cz = latToLocalZ(17.36160);
    const g = new THREE.Group();
    g.position.set(cx, 0, cz);
    // 4-arch plinth walls (slightly scaled up ~1.35x so silhouette reads crisply from overview)
    const span = 28;
    const h = 28;
    addBox(g, stoneMat, span, 7, span, 0, h - 7, 0); // upper gallery slab
    addBox(g, accentMat, span + 2, 2.2, span + 2, 0, h, 0); // cornice
    const leg = 8.2;
    const off = (span - leg) * 0.5;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        // Corner pier
        addBox(g, stoneMat, leg, h, leg, sx * off, 0, sz * off);
        // Minaret shaft
        const mx = sx * (span * 0.5 - 1.4);
        const mz = sz * (span * 0.5 - 1.4);
        addCyl(g, stoneMat, 3.2, 4.0, 36, 12, mx, h, mz);
        // Balcony rings
        addCyl(g, accentMat, 4.6, 4.2, 2.0, 12, mx, h + 14, mz);
        addCyl(g, accentMat, 4.2, 3.8, 1.8, 12, mx, h + 28, mz);
        // Bulbous minaret dome
        addDome(g, accentMat, 3.6, mx, h + 35, mz, 1.3);
      }
    }
    // Small roof mosque parapet domes
    addDome(g, accentMat, 5.2, 0, h + 2, 0, 1.05);
    root.add(g);
    makeGlowPad(cx, 0.9, cz, 120);
  }

  // --- 2. Buddha Statue, Hussain Sagar (17.41555 N, 78.47499 E) ---
  {
    const bx = lngToLocalX(78.47499);
    const bz = latToLocalZ(17.41555);
    const g = new THREE.Group();
    g.position.set(bx, 0, bz);
    // Gibraltar Rock island plinth
    addCyl(g, accentMat, 22, 29, 7, 12, 0, 0, 0);
    // Stepped lotus pedestal
    addCyl(g, stoneMat, 11, 14, 7, 14, 0, 7, 0);
    // Standing Buddha silhouette (scaled modestly so visible across the lake)
    addCyl(g, stoneMat, 4.6, 5.6, 22, 12, 0, 14, 0); // robe/torso
    addBox(g, stoneMat, 12, 4.5, 4.8, 0, 29, 0); // shoulders
    const head = new THREE.Mesh(new THREE.SphereGeometry(3.8, 12, 10), stoneMat);
    head.position.set(0, 39, 0);
    g.add(head);
    addDome(g, stoneMat, 1.6, 0, 42.2, 0, 1.1); // ushnisha
    root.add(g);
    makeGlowPad(bx, 0.8, bz, 145);
  }

  // --- 3. Dr. B. R. Ambedkar Telangana State Secretariat (17.41060 N, 78.46890 E) ---
  {
    const sx = lngToLocalX(78.46890);
    const sz = latToLocalZ(17.41060);
    const g = new THREE.Group();
    g.position.set(sx, 0, sz);
    g.rotation.y = 0.08; // aligned parallel to Hussain Sagar west bank / Tank Bund
    // Wide symmetrical palatial base
    addBox(g, stoneMat, 120, 22, 48, 0, 0, 0);
    addBox(g, accentMat, 124, 2.6, 52, 0, 22, 0);
    // Upper central tier
    addBox(g, stoneMat, 46, 14, 38, 0, 24.6, 0);
    // Grand central Deccan dome
    addCyl(g, accentMat, 15.5, 16.5, 8, 18, 0, 38.6, 0);
    addDome(g, accentMat, 16.2, 0, 45.8, 0, 1.25);
    addCyl(g, accentMat, 0.8, 1.6, 9, 8, 0, 65, 0); // finial spire
    // Two flanking wing domes
    for (const side of [-1, 1]) {
      addBox(g, stoneMat, 22, 8, 22, side * 44, 24.6, 0);
      addDome(g, accentMat, 9.2, side * 44, 32.6, 0, 1.15);
    }
    root.add(g);
    makeGlowPad(sx, 0.9, sz, 210);
  }

  const updateLighting = (nightFactor: number) => {
    const n = Math.max(0, Math.min(1, nightFactor));
    // Warm sandstone/ivory by day; softly uplit burnished brass by night
    stoneMat.color.setHex(0xe8dcc7).lerp(new THREE.Color(0xcfa86f), n * 0.65);
    stoneMat.emissive.setRGB(n * 0.24, n * 0.16, n * 0.06);
    accentMat.color.setHex(0xd4bc95).lerp(new THREE.Color(0xe6b566), n * 0.7);
    accentMat.emissive.setRGB(n * 0.28, n * 0.19, n * 0.07);
    uplightMat.opacity = n * 0.68;
  };

  const dispose = () => {
    root.traverse((obj) => {
      if ((obj as THREE.Mesh).geometry) {
        (obj as THREE.Mesh).geometry.dispose();
      }
    });
    stoneMat.dispose();
    accentMat.dispose();
    uplightMat.dispose();
    glowTex.dispose();
  };

  return { group: root, updateLighting, dispose };
}
