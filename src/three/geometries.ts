import * as THREE from 'three';

/**
 * Simple non-indexed faceted mesh builder that guarantees:
 * 1. Crisp architectural flat normals on every bevel & roof ridge.
 * 2. Exact per-face vertex colors (multiplied by instanceColor).
 * 3. Mathematically verified outward CCW winding (impossible to emit inside-out triangles).
 */
class FacetedBuilder {
  private readonly positions: number[] = [];
  private readonly normals: number[] = [];
  private readonly colors: number[] = [];

  private readonly _a = new THREE.Vector3();
  private readonly _b = new THREE.Vector3();
  private readonly _c = new THREE.Vector3();
  private readonly _ab = new THREE.Vector3();
  private readonly _ac = new THREE.Vector3();
  private readonly _n = new THREE.Vector3();

  /**
   * Push a triangle whose winding is checked against an expected outward hint direction.
   * If (b-a)x(c-a) faces opposite to `outwardHint`, vertices b & c are swapped automatically.
   */
  tri(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
    r: number,
    g: number,
    bCol: number,
    hintX?: number,
    hintY?: number,
    hintZ?: number
  ): void {
    this._a.set(ax, ay, az);
    this._b.set(bx, by, bz);
    this._c.set(cx, cy, cz);
    this._ab.subVectors(this._b, this._a);
    this._ac.subVectors(this._c, this._a);
    this._n.crossVectors(this._ab, this._ac);
    const lenSq = this._n.lengthSq();
    if (lenSq < 1e-10) return;

    let swap = false;
    if (hintX !== undefined && hintY !== undefined && hintZ !== undefined) {
      const dot = this._n.x * hintX + this._n.y * hintY + this._n.z * hintZ;
      if (dot < 0) swap = true;
    }

    if (swap) {
      this._n.negate();
    }
    this._n.normalize();

    const p1 = this._a;
    const p2 = swap ? this._c : this._b;
    const p3 = swap ? this._b : this._c;

    this.positions.push(p1.x, p1.y, p1.z, p2.x, p2.y, p2.z, p3.x, p3.y, p3.z);
    for (let i = 0; i < 3; i++) {
      this.normals.push(this._n.x, this._n.y, this._n.z);
      this.colors.push(r, g, bCol);
    }
  }

  /**
   * Push a quad (p0, p1, p2, p3) verified against an outward normal hint.
   */
  quad(
    p0: readonly [number, number, number],
    p1: readonly [number, number, number],
    p2: readonly [number, number, number],
    p3: readonly [number, number, number],
    rgb: readonly [number, number, number],
    hint: readonly [number, number, number]
  ): void {
    this.tri(
      p0[0],
      p0[1],
      p0[2],
      p1[0],
      p1[1],
      p1[2],
      p2[0],
      p2[1],
      p2[2],
      rgb[0],
      rgb[1],
      rgb[2],
      hint[0],
      hint[1],
      hint[2]
    );
    this.tri(
      p0[0],
      p0[1],
      p0[2],
      p2[0],
      p2[1],
      p2[2],
      p3[0],
      p3[1],
      p3[2],
      rgb[0],
      rgb[1],
      rgb[2],
      hint[0],
      hint[1],
      hint[2]
    );
  }

  /**
   * Emit a closed horizontal box centered at (cx, cyBottom..cyTop, cz).
   */
  box(
    cx: number,
    y0: number,
    cz: number,
    wx: number,
    hy: number,
    lz: number,
    sideRgb: readonly [number, number, number],
    topRgb: readonly [number, number, number] = sideRgb,
    bottomRgb: readonly [number, number, number] = sideRgb,
    includeBottom = false
  ): void {
    const x0 = cx - wx / 2;
    const x1 = cx + wx / 2;
    const y1 = y0 + hy;
    const z0 = cz - lz / 2;
    const z1 = cz + lz / 2;

    // Top (+Y)
    this.quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], topRgb, [0, 1, 0]);
    // Bottom (-Y)
    if (includeBottom) {
      this.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], bottomRgb, [0, -1, 0]);
    }
    // Front (-Z)
    this.quad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], sideRgb, [0, 0, -1]);
    // Back (+Z)
    this.quad([x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [x0, y0, z1], sideRgb, [0, 0, 1]);
    // Left (-X)
    this.quad([x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0], sideRgb, [-1, 0, 0]);
    // Right (+X)
    this.quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], sideRgb, [1, 0, 0]);
  }

  /**
   * Loft a symmetric cross-section along Z slices from front (-Z) to back (+Z).
   * Each ring is defined as `[halfW, y]` pairs ordered from bottom-right up around the roof.
   * For every slice we specify `[z, scaleX, yOffset, topSlopeOffset?]`.
   */
  loftSymmetric(
    rings: Array<{
      z: number;
      /** Array of [halfWidth, y] ordered from bottom (0) to top center (last entry has halfWidth = 0). */
      profile: Array<[number, number]>;
    }>,
    /** Color per band index (between profile[i] and profile[i+1]). */
    bandColors: Array<readonly [number, number, number]>,
    frontColor: readonly [number, number, number],
    rearColor: readonly [number, number, number],
    frontWindowBandIdx = -1,
    windowColor: readonly [number, number, number] = [0.22, 0.26, 0.31]
  ): void {
    const numPts = rings[0].profile.length;

    // Build full closed loop points for each ring (counter-clockwise looking from -Z toward +Z)
    const loopOf = (r: { z: number; profile: Array<[number, number]> }) => {
      const pts: Array<[number, number, number]> = [];
      // Right side going up (+X)
      for (let i = 0; i < numPts; i++) {
        pts.push([r.profile[i][0], r.profile[i][1], r.z]);
      }
      // Left side going down (-X), skip center top if halfWidth === 0
      for (let i = numPts - 1; i >= 0; i--) {
        if (i === numPts - 1 && r.profile[i][0] === 0) continue;
        pts.push([-r.profile[i][0], r.profile[i][1], r.z]);
      }
      return pts;
    };

    const loops = rings.map(loopOf);
    const loopLen = loops[0].length;
    const totalBands = numPts - 1;

    // Side bands between consecutive rings
    for (let s = 0; s < loops.length - 1; s++) {
      const aLoop = loops[s];
      const bLoop = loops[s + 1];
      const zMid = 0.5 * (rings[s].z + rings[s + 1].z);

      // Compute centroid for outward normal hints
      let cy = 0;
      for (let i = 0; i < loopLen; i++) cy += aLoop[i][1] + bLoop[i][1];
      cy /= loopLen * 2;

      for (let i = 0; i < loopLen; i++) {
        const next = (i + 1) % loopLen;
        const p0 = aLoop[i];
        const p1 = aLoop[next];
        const p2 = bLoop[next];
        const p3 = bLoop[i];

        // Map edge index back to profile band index for color lookup
        let bandIdx: number;
        if (i < totalBands) {
          bandIdx = i;
        } else {
          // Mirror left side
          const mirroredFromEnd = loopLen - 1 - i;
          bandIdx = Math.min(totalBands - 1, mirroredFromEnd);
        }

        const rgb = bandColors[bandIdx] ?? bandColors[0];
        const mx = 0.25 * (p0[0] + p1[0] + p2[0] + p3[0]);
        const my = 0.25 * (p0[1] + p1[1] + p2[1] + p3[1]);
        const mz = 0.25 * (p0[2] + p1[2] + p2[2] + p3[2]);
        this.quad(p0, p1, p2, p3, rgb, [mx, my - cy, mz - zMid]);
      }
    }

    // End caps (front = loops[0] facing -Z, rear = loops[last] facing +Z)
    const emitCap = (
      loop: Array<[number, number, number]>,
      zDir: -1 | 1,
      baseRgb: readonly [number, number, number]
    ) => {
      let cy = 0;
      for (let i = 0; i < loop.length; i++) cy += loop[i][1];
      cy /= loop.length;
      const cz = loop[0][2];
      // Fan from centroid
      for (let i = 0; i < loop.length; i++) {
        const p0 = loop[i];
        const p1 = loop[(i + 1) % loop.length];
        const isFrontWin =
          zDir === -1 &&
          frontWindowBandIdx >= 0 &&
          p0[1] >= rings[0].profile[frontWindowBandIdx][1] - 0.05 &&
          p1[1] >= rings[0].profile[frontWindowBandIdx][1] - 0.05 &&
          p0[1] <= rings[0].profile[frontWindowBandIdx + 1][1] + 0.05 &&
          p1[1] <= rings[0].profile[frontWindowBandIdx + 1][1] + 0.05;
        const rgb = isFrontWin ? windowColor : baseRgb;
        this.tri(
          0,
          cy,
          cz,
          p0[0],
          p0[1],
          p0[2],
          p1[0],
          p1[1],
          p1[2],
          rgb[0],
          rgb[1],
          rgb[2],
          0,
          0,
          zDir
        );
      }
    };

    emitCap(loops[0], -1, frontColor);
    emitCap(loops[loops.length - 1], 1, rearColor);
  }

  build(): THREE.BufferGeometry {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geom.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3));
    geom.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    geom.computeBoundingSphere();
    return geom;
  }
}

/* Color tint helpers (multiplied against instanceColor, so 1.0 preserves exact line/bus hue) */
const C_BODY: readonly [number, number, number] = [1.0, 1.0, 1.0];
const C_ROOF: readonly [number, number, number] = [0.96, 0.96, 0.98];
const C_CROWN: readonly [number, number, number] = [0.89, 0.9, 0.93];
const C_WINDOW: readonly [number, number, number] = [0.22, 0.25, 0.3];
const C_SKIRT: readonly [number, number, number] = [0.46, 0.46, 0.5];
const C_HVAC: readonly [number, number, number] = [0.82, 0.84, 0.88];
const C_NOSE: readonly [number, number, number] = [0.94, 0.94, 0.96];

/**
 * Sleek articulated Hyderabad Metro car: ~13.0m long x 3.0m wide x 3.35m tall.
 * Oriented with FRONT along -Z, base resting cleanly at y = 0.
 */
export function createMetroCarGeometry(): THREE.BufferGeometry {
  const b = new FacetedBuilder();
  const baseProfile: Array<[number, number]> = [
    [1.26, 0.0], // 0: bogie skirt bottom
    [1.46, 0.48], // 1: lower body flare
    [1.5, 1.5], // 2: beltline (window sill)
    [1.44, 1.56], // 3: recessed window bottom
    [1.4, 2.46], // 4: recessed window top
    [1.46, 2.54], // 5: cantrail
    [1.24, 3.06], // 6: roof bevel
    [0.0, 3.3], // 7: roof crown peak
  ];
  const taperProfile: Array<[number, number]> = [
    [1.08, 0.04],
    [1.26, 0.5],
    [1.3, 1.48],
    [1.25, 1.55],
    [1.2, 2.42],
    [1.24, 2.5],
    [1.02, 2.98],
    [0.0, 3.16],
  ];

  b.loftSymmetric(
    [
      { z: -6.5, profile: taperProfile },
      { z: -5.9, profile: baseProfile },
      { z: 5.9, profile: baseProfile },
      { z: 6.5, profile: taperProfile },
    ],
    [C_SKIRT, C_BODY, C_BODY, C_WINDOW, C_BODY, C_ROOF, C_CROWN],
    C_NOSE,
    C_NOSE,
    3,
    C_WINDOW
  );

  // Two sleek low-profile roof HVAC units
  b.box(0, 3.12, -2.5, 1.55, 0.24, 2.6, C_HVAC, C_ROOF);
  b.box(0, 3.12, 2.5, 1.55, 0.24, 2.6, C_HVAC, C_ROOF);

  return b.build();
}

/**
 * Low-floor TGSRTC city bus: ~10.8m long x 2.6m wide x 3.12m tall.
 * Distinct sloped front windshield (-Z) and prominent roof AC pod.
 */
export function createBusGeometry(): THREE.BufferGeometry {
  const b = new FacetedBuilder();

  const bodyProfile: Array<[number, number]> = [
    [1.14, 0.0], // 0: chassis bottom
    [1.3, 0.42], // 1: lower skirt flare
    [1.3, 1.44], // 2: window sill
    [1.25, 1.5], // 3: recessed window bottom
    [1.22, 2.38], // 4: recessed window top
    [1.26, 2.46], // 5: upper rail
    [1.08, 2.8], // 6: roof edge bevel
    [0.0, 2.9], // 7: roof center crown
  ];

  // Gently sloped aerodynamic front nose (-Z)
  const frontProfile: Array<[number, number]> = [
    [1.05, 0.06],
    [1.22, 0.45],
    [1.22, 1.42],
    [1.16, 1.48],
    [1.08, 2.28],
    [1.12, 2.38],
    [0.92, 2.7],
    [0.0, 2.78],
  ];

  // Flat vertical tail (+Z) slightly chamfered at corners
  const rearProfile: Array<[number, number]> = [
    [1.08, 0.04],
    [1.24, 0.42],
    [1.24, 1.44],
    [1.19, 1.5],
    [1.16, 2.38],
    [1.2, 2.46],
    [1.02, 2.78],
    [0.0, 2.86],
  ];

  b.loftSymmetric(
    [
      { z: -5.4, profile: frontProfile },
      { z: -4.75, profile: bodyProfile },
      { z: 4.95, profile: bodyProfile },
      { z: 5.4, profile: rearProfile },
    ],
    [C_SKIRT, C_BODY, C_BODY, C_WINDOW, C_BODY, C_ROOF, C_CROWN],
    C_NOSE,
    C_NOSE,
    3,
    C_WINDOW
  );

  // Prominent roof AC / electric battery pod (signature aerial bus silhouette)
  b.box(0, 2.76, -0.35, 1.62, 0.36, 3.45, C_HVAC, C_ROOF);

  return b.build();
}

/**
 * Classic Indian Railways MMTS suburban coach: ~15.2m long x 3.1m wide x 3.72m tall.
 * Taller, broader, and topped with a ribbed arched roof crown.
 */
export function createMmtsCarGeometry(): THREE.BufferGeometry {
  const b = new FacetedBuilder();

  const coachProfile: Array<[number, number]> = [
    [1.28, 0.0], // 0: heavy bogie underframe
    [1.52, 0.64], // 1: lower skirt flare
    [1.55, 1.72], // 2: beltline
    [1.49, 1.78], // 3: recessed window bottom
    [1.47, 2.68], // 4: recessed window top
    [1.52, 2.76], // 5: eave
    [1.28, 3.26], // 6: high arch shoulder
    [0.72, 3.58], // 7: upper arch rib
    [0.0, 3.7], // 8: roof apex
  ];

  const endProfile: Array<[number, number]> = [
    [1.16, 0.05],
    [1.38, 0.64],
    [1.42, 1.72],
    [1.38, 1.78],
    [1.36, 2.66],
    [1.4, 2.74],
    [1.18, 3.22],
    [0.64, 3.52],
    [0.0, 3.62],
  ];

  b.loftSymmetric(
    [
      { z: -7.6, profile: endProfile },
      { z: -7.05, profile: coachProfile },
      { z: 7.05, profile: coachProfile },
      { z: 7.6, profile: endProfile },
    ],
    [C_SKIRT, C_BODY, C_BODY, C_WINDOW, C_BODY, C_ROOF, C_CROWN, C_HVAC],
    C_NOSE,
    C_NOSE,
    3,
    C_WINDOW
  );

  // Longitudinal corrugated roof spine / ventilator pods
  b.box(0, 3.56, -3.5, 0.9, 0.16, 3.2, C_HVAC, C_ROOF);
  b.box(0, 3.56, 3.5, 0.9, 0.16, 3.2, C_HVAC, C_ROOF);

  return b.build();
}

/**
 * Architectural stepped plinth/disc marker for Metro & MMTS stations.
 * Base sits at y = 0; interchanges feature a wider double-tiered monument plinth.
 */
export function createStationPylonGeometry(isInterchange = false): THREE.BufferGeometry {
  const b = new FacetedBuilder();
  const segs = isInterchange ? 20 : 16;

  const addDisc = (
    y0: number,
    y1: number,
    rBot: number,
    rTop: number,
    sideRgb: readonly [number, number, number],
    topRgb: readonly [number, number, number]
  ) => {
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const c0 = Math.cos(a0);
      const s0 = Math.sin(a0);
      const c1 = Math.cos(a1);
      const s1 = Math.sin(a1);
      const cm = Math.cos((a0 + a1) * 0.5);
      const sm = Math.sin((a0 + a1) * 0.5);

      b.quad(
        [rBot * c0, y0, rBot * s0],
        [rBot * c1, y0, rBot * s1],
        [rTop * c1, y1, rTop * s1],
        [rTop * c0, y1, rTop * s0],
        sideRgb,
        [cm, 0.15, sm]
      );
      b.tri(0, y1, 0, rTop * c0, y1, rTop * s0, rTop * c1, y1, rTop * s1, topRgb[0], topRgb[1], topRgb[2], 0, 1, 0);
    }
  };

  if (isInterchange) {
    // Broad architectural outer rim (neutral alabaster/stone tint) + inner raised colored disc
    addDisc(0.0, 1.3, 19.0, 17.8, [0.58, 0.58, 0.62], [0.92, 0.92, 0.94]);
    addDisc(1.3, 2.7, 14.5, 13.6, [0.76, 0.76, 0.8], [1.0, 1.0, 1.0]);
    addDisc(2.7, 3.8, 9.6, 8.8, [0.9, 0.9, 0.92], [1.0, 1.0, 1.0]);
  } else {
    addDisc(0.0, 1.2, 13.0, 11.8, [0.58, 0.58, 0.62], [0.95, 0.95, 0.97]);
    addDisc(1.2, 2.5, 9.2, 8.2, [0.85, 0.85, 0.88], [1.0, 1.0, 1.0]);
  }

  return b.build();
}

/**
 * Soft forward headlight beam cone lying parallel to ground plane (pointing along -Z).
 * Uses vertex color alpha-like fade with AdditiveBlending (zero texture downloads).
 */
export function createHeadlightGeometry(): THREE.BufferGeometry {
  const positions = new Float32Array([
    // Near edge (left, right) at vehicle nose z = -5.0
    -1.05, 0.28, -5.0,
    1.05, 0.28, -5.0,
    // Far edge (left, right) extending forward to z = -19.5
    -3.3, 0.16, -19.5,
    3.3, 0.16, -19.5,
  ]);

  const colors = new Float32Array([
    // Warm amber-white near headlights fading smoothly to black (invisible under AdditiveBlending)
    1.0, 0.86, 0.52,
    1.0, 0.86, 0.52,
    0.0, 0.0, 0.0,
    0.0, 0.0, 0.0,
  ]);

  // CCW facing +Y
  const indices = [0, 2, 1, 1, 2, 3];

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Crisp unit-radius flat ring lying in the XZ plane (facing +Y) for vehicle/station selection.
 */
export function createSelectionRingGeometry(inner = 0.78, outer = 1.0, segments = 48): THREE.BufferGeometry {
  const geom = new THREE.RingGeometry(inner, outer, segments);
  geom.rotateX(-Math.PI / 2);
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Simple rectangular viaduct pier column (base at y = 0, top at y = 1, unit height).
 * Scaled per-instance to reach exact soffit height cleanly.
 */
export function createViaductPierGeometry(): THREE.BufferGeometry {
  const b = new FacetedBuilder();
  // Main chamfered column
  b.box(0, 0, 0, 2.2, 0.88, 1.8, [0.92, 0.92, 0.94], [1.0, 1.0, 1.0]);
  // Flared pier cap supporting box girder
  b.box(0, 0.88, 0, 4.6, 0.12, 2.1, [0.85, 0.85, 0.88], [1.0, 1.0, 1.0]);
  return b.build();
}

/**
 * Build an extruded flat architectural ribbon along local XZ polyline points `(x, z)`.
 * Optionally includes raised edge parapet walls (for elevated Metro viaducts).
 */
export function createRibbonGeometry(
  polylinesXZ: Array<Array<[number, number]>>,
  width: number,
  yBottom: number,
  yTop: number,
  parapetHeight = 0,
  parapetThickness = 0.45
): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const halfW = width * 0.5;

  const pushQuad = (
    p0: readonly [number, number, number],
    p1: readonly [number, number, number],
    p2: readonly [number, number, number],
    p3: readonly [number, number, number],
    nx: number,
    ny: number,
    nz: number
  ) => {
    // Verify CCW winding matches intended outward normal (nx, ny, nz)
    const abx = p1[0] - p0[0];
    const aby = p1[1] - p0[1];
    const abz = p1[2] - p0[2];
    const acx = p2[0] - p0[0];
    const acy = p2[1] - p0[1];
    const acz = p2[2] - p0[2];
    const cx = aby * acz - abz * acy;
    const cy = abz * acx - abx * acz;
    const cz = abx * acy - aby * acx;
    const flip = cx * nx + cy * ny + cz * nz < 0;

    if (flip) {
      positions.push(
        p0[0], p0[1], p0[2],
        p2[0], p2[1], p2[2],
        p1[0], p1[1], p1[2],
        p0[0], p0[1], p0[2],
        p3[0], p3[1], p3[2],
        p2[0], p2[1], p2[2]
      );
    } else {
      positions.push(
        p0[0], p0[1], p0[2],
        p1[0], p1[1], p1[2],
        p2[0], p2[1], p2[2],
        p0[0], p0[1], p0[2],
        p2[0], p2[1], p2[2],
        p3[0], p3[1], p3[2]
      );
    }
    for (let i = 0; i < 6; i++) normals.push(nx, ny, nz);
  };

  for (const pts of polylinesXZ) {
    const n = pts.length;
    if (n < 2) continue;

    // Precompute mitered right-hand perpendicular normal at each vertex (in XZ plane)
    const rightX = new Float32Array(n);
    const rightZ = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      let tx = 0;
      let tz = 0;
      if (i > 0) {
        const dx = pts[i][0] - pts[i - 1][0];
        const dz = pts[i][1] - pts[i - 1][1];
        const l = Math.hypot(dx, dz) || 1;
        tx += dx / l;
        tz += dz / l;
      }
      if (i < n - 1) {
        const dx = pts[i + 1][0] - pts[i][0];
        const dz = pts[i + 1][1] - pts[i][1];
        const l = Math.hypot(dx, dz) || 1;
        tx += dx / l;
        tz += dz / l;
      }
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl;
      tz /= tl;
      // Right vector of tangent (tx, 0, tz) in Y-up is (-tz, 0, tx)
      let rx = -tz;
      let rz = tx;

      // Mild miter scaling clamped to 1.6x so sharp turns never spike
      if (i > 0 && i < n - 1) {
        const dx = pts[i][0] - pts[i - 1][0];
        const dz = pts[i][1] - pts[i - 1][1];
        const l = Math.hypot(dx, dz) || 1;
        const n0x = -dz / l;
        const n0z = dx / l;
        const dot = Math.max(0.62, rx * n0x + rz * n0z);
        const miter = Math.min(1.6, 1 / dot);
        rx *= miter;
        rz *= miter;
      }
      rightX[i] = rx;
      rightZ[i] = rz;
    }

    for (let i = 0; i < n - 1; i++) {
      const ax = pts[i][0];
      const az = pts[i][1];
      const bx = pts[i + 1][0];
      const bz = pts[i + 1][1];
      if (Math.hypot(bx - ax, bz - az) < 0.05) continue;

      const rax = rightX[i];
      const raz = rightZ[i];
      const rbx = rightX[i + 1];
      const rbz = rightZ[i + 1];

      // Segment outward normals (left & right sides)
      const sdx = bx - ax;
      const sdz = bz - az;
      const sl = Math.hypot(sdx, sdz) || 1;
      const snx = -sdz / sl;
      const snz = sdx / sl;

      const aLx = ax - rax * halfW;
      const aLz = az - raz * halfW;
      const aRx = ax + rax * halfW;
      const aRz = az + raz * halfW;
      const bLx = bx - rbx * halfW;
      const bLz = bz - rbz * halfW;
      const bRx = bx + rbx * halfW;
      const bRz = bz + rbz * halfW;

      // Top deck (+Y): CCW when viewed from above
      pushQuad(
        [aLx, yTop, aLz],
        [bLx, yTop, bLz],
        [bRx, yTop, bRz],
        [aRx, yTop, aRz],
        0,
        1,
        0
      );

      if (yTop > yBottom + 0.01) {
        // Right side (+sn)
        pushQuad(
          [aRx, yBottom, aRz],
          [aRx, yTop, aRz],
          [bRx, yTop, bRz],
          [bRx, yBottom, bRz],
          snx,
          0,
          snz
        );
        // Left side (-sn)
        pushQuad(
          [bLx, yBottom, bLz],
          [bLx, yTop, bLz],
          [aLx, yTop, aLz],
          [aLx, yBottom, aLz],
          -snx,
          0,
          -snz
        );
      }

      if (parapetHeight > 0.01) {
        const py = yTop + parapetHeight;
        const innerOff = halfW - parapetThickness;
        const aLiX = ax - rax * innerOff;
        const aLiZ = az - raz * innerOff;
        const aRiX = ax + rax * innerOff;
        const aRiZ = az + raz * innerOff;
        const bLiX = bx - rbx * innerOff;
        const bLiZ = bz - rbz * innerOff;
        const bRiX = bx + rbx * innerOff;
        const bRiZ = bz + rbz * innerOff;

        // Right parapet (outer, top)
        pushQuad(
          [aRx, yTop, aRz],
          [aRx, py, aRz],
          [bRx, py, bRz],
          [bRx, yTop, bRz],
          snx,
          0,
          snz
        );
        pushQuad(
          [aRiX, py, aRiZ],
          [bRiX, py, bRiZ],
          [bRx, py, bRz],
          [aRx, py, aRz],
          0,
          1,
          0
        );
        // Left parapet (outer, top)
        pushQuad(
          [bLx, yTop, bLz],
          [bLx, py, bLz],
          [aLx, py, aLz],
          [aLx, yTop, aLz],
          -snx,
          0,
          -snz
        );
        pushQuad(
          [aLx, py, aLz],
          [bLx, py, bLz],
          [bLiX, py, bLiZ],
          [aLiX, py, aLiZ],
          0,
          1,
          0
        );
      }
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geom.computeBoundingSphere();
  return geom;
}
