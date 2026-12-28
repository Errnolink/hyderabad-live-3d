import type { BusRoadGraphData } from './types';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const M_PER_DEG_LAT = 110675.0;
const M_PER_DEG_LNG = 111319.49 * Math.cos(17.4 * DEG2RAD);

const CELL_SIZE_DEG = 0.0025; // ~270m
const CELL_SIZE_M = Math.min(CELL_SIZE_DEG * M_PER_DEG_LAT, CELL_SIZE_DEG * M_PER_DEG_LNG);
const MAX_PATH_STRAIGHT_DIST_M = 4000;
const MAX_EXTEND_DIST_M = 220;
const MAX_EXTEND_TURN_DEG = 75;
const MAX_EXTEND_STEPS = 24;

export interface SnapResult {
  edgeIdx: number;
  u: number;
  v: number;
  /** Fraction along edge from u (0) to v (1) */
  t: number;
  lng: number;
  lat: number;
  /** Raw Euclidean distance from query point to snapped point in meters */
  distM: number;
  /** Forward edge bearing u -> v (0..360 deg clockwise from north) */
  edgeBearing: number;
  /** Distance + heading alignment penalty score (lower is better) */
  score: number;
}

function bearingDeg(dxM: number, dyM: number): number {
  return ((Math.atan2(dxM, dyM) * RAD2DEG) % 360 + 360) % 360;
}

function angleDiffAbs(a: number, b: number): number {
  let d = (a - b) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return Math.abs(d);
}

export class BusRoadGraph {
  readonly nodeCount: number;
  readonly edgeCount: number;

  private readonly minLng: number;
  private readonly minLat: number;
  private readonly gridW: number;
  private readonly gridH: number;

  private readonly nodeLng: Float64Array;
  private readonly nodeLat: Float64Array;

  private readonly edgeU: Int32Array;
  private readonly edgeV: Int32Array;
  private readonly edgeLen: Float32Array;
  private readonly edgeFlags: Uint8Array;
  private readonly edgeBearing: Float32Array;

  // CSR spatial grid of road edge indices
  private readonly cellOffsets: Int32Array;
  private readonly cellEdges: Int32Array;

  // CSR adjacency list (outgoing edges per node)
  private readonly adjOffsets: Int32Array;
  private readonly adjTo: Int32Array;
  private readonly adjEdge: Int32Array;
  private readonly adjLen: Float32Array;

  // Zero-allocation reusable search buffers
  private readonly edgeStamp: Int32Array;
  private currentEdgeStamp = 0;

  private readonly gScore: Float32Array;
  private readonly fScore: Float32Array;
  private readonly parentNode: Int32Array;
  private readonly closedStamp: Int32Array;
  private readonly openStamp: Int32Array;
  private readonly isGoal: Uint8Array;
  private readonly goalStamp: Int32Array;
  private currentSearchStamp = 0;

  private readonly heapNodes: Int32Array;
  private readonly heapF: Float32Array;
  private heapSize = 0;

  constructor(data: BusRoadGraphData) {
    const nodes = data.nodes;
    const edges = data.edges;
    this.nodeCount = nodes.length >>> 1;
    this.edgeCount = edges.length >>> 2;

    this.nodeLng = new Float64Array(this.nodeCount);
    this.nodeLat = new Float64Array(this.nodeCount);

    let minLng = data.bbox[0];
    let minLat = data.bbox[1];
    let maxLng = data.bbox[2];
    let maxLat = data.bbox[3];

    for (let i = 0; i < this.nodeCount; i++) {
      const lng = nodes[i * 2];
      const lat = nodes[i * 2 + 1];
      this.nodeLng[i] = lng;
      this.nodeLat[i] = lat;
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }

    this.minLng = minLng;
    this.minLat = minLat;
    this.gridW = Math.max(1, Math.ceil((maxLng - minLng) / CELL_SIZE_DEG) + 1);
    this.gridH = Math.max(1, Math.ceil((maxLat - minLat) / CELL_SIZE_DEG) + 1);
    const cellCount = this.gridW * this.gridH;

    this.edgeU = new Int32Array(this.edgeCount);
    this.edgeV = new Int32Array(this.edgeCount);
    this.edgeLen = new Float32Array(this.edgeCount);
    this.edgeFlags = new Uint8Array(this.edgeCount);
    this.edgeBearing = new Float32Array(this.edgeCount);

    const cellCounts = new Int32Array(cellCount);
    const adjCounts = new Int32Array(this.nodeCount);

    // Pass 1: copy edges and count spatial-grid + adjacency entries
    for (let e = 0; e < this.edgeCount; e++) {
      const base = e * 4;
      const u = edges[base] | 0;
      const v = edges[base + 1] | 0;
      const rawDist = edges[base + 2];
      const flags = edges[base + 3] & 0xff;

      this.edgeU[e] = u;
      this.edgeV[e] = v;
      this.edgeFlags[e] = flags;

      if (u < 0 || u >= this.nodeCount || v < 0 || v >= this.nodeCount || u === v) {
        this.edgeLen[e] = 0;
        continue;
      }

      const dxM = (this.nodeLng[v] - this.nodeLng[u]) * M_PER_DEG_LNG;
      const dyM = (this.nodeLat[v] - this.nodeLat[u]) * M_PER_DEG_LAT;
      const len = rawDist > 0 ? rawDist : Math.hypot(dxM, dyM);
      this.edgeLen[e] = len;
      this.edgeBearing[e] = bearingDeg(dxM, dyM);

      // Adjacency (flags & 1 means directed u -> v; 0 means undirected)
      adjCounts[u]++;
      if ((flags & 1) === 0) adjCounts[v]++;

      // Grid AABB
      const uLng = this.nodeLng[u];
      const vLng = this.nodeLng[v];
      const uLat = this.nodeLat[u];
      const vLat = this.nodeLat[v];
      const x0 = this.clampCellX(Math.floor(((uLng < vLng ? uLng : vLng) - minLng) / CELL_SIZE_DEG));
      const x1 = this.clampCellX(Math.floor(((uLng > vLng ? uLng : vLng) - minLng) / CELL_SIZE_DEG));
      const y0 = this.clampCellY(Math.floor(((uLat < vLat ? uLat : vLat) - minLat) / CELL_SIZE_DEG));
      const y1 = this.clampCellY(Math.floor(((uLat > vLat ? uLat : vLat) - minLat) / CELL_SIZE_DEG));

      for (let cy = y0; cy <= y1; cy++) {
        const row = cy * this.gridW;
        for (let cx = x0; cx <= x1; cx++) {
          cellCounts[row + cx]++;
        }
      }
    }

    // Build CSR offsets
    this.cellOffsets = new Int32Array(cellCount + 1);
    for (let i = 0; i < cellCount; i++) {
      this.cellOffsets[i + 1] = this.cellOffsets[i] + cellCounts[i];
    }
    this.cellEdges = new Int32Array(this.cellOffsets[cellCount]);
    const cellCursor = new Int32Array(this.cellOffsets.subarray(0, cellCount));

    this.adjOffsets = new Int32Array(this.nodeCount + 1);
    for (let i = 0; i < this.nodeCount; i++) {
      this.adjOffsets[i + 1] = this.adjOffsets[i] + adjCounts[i];
    }
    const adjTotal = this.adjOffsets[this.nodeCount];
    this.adjTo = new Int32Array(adjTotal);
    this.adjEdge = new Int32Array(adjTotal);
    this.adjLen = new Float32Array(adjTotal);
    const adjCursor = new Int32Array(this.adjOffsets.subarray(0, this.nodeCount));

    // Pass 2: populate CSR arrays
    for (let e = 0; e < this.edgeCount; e++) {
      const len = this.edgeLen[e];
      if (len <= 0) continue;
      const u = this.edgeU[e];
      const v = this.edgeV[e];
      const flags = this.edgeFlags[e];

      const au = adjCursor[u]++;
      this.adjTo[au] = v;
      this.adjEdge[au] = e;
      this.adjLen[au] = len;

      if ((flags & 1) === 0) {
        const av = adjCursor[v]++;
        this.adjTo[av] = u;
        this.adjEdge[av] = e;
        this.adjLen[av] = len;
      }

      const uLng = this.nodeLng[u];
      const vLng = this.nodeLng[v];
      const uLat = this.nodeLat[u];
      const vLat = this.nodeLat[v];
      const x0 = this.clampCellX(Math.floor(((uLng < vLng ? uLng : vLng) - minLng) / CELL_SIZE_DEG));
      const x1 = this.clampCellX(Math.floor(((uLng > vLng ? uLng : vLng) - minLng) / CELL_SIZE_DEG));
      const y0 = this.clampCellY(Math.floor(((uLat < vLat ? uLat : vLat) - minLat) / CELL_SIZE_DEG));
      const y1 = this.clampCellY(Math.floor(((uLat > vLat ? uLat : vLat) - minLat) / CELL_SIZE_DEG));

      for (let cy = y0; cy <= y1; cy++) {
        const row = cy * this.gridW;
        for (let cx = x0; cx <= x1; cx++) {
          this.cellEdges[cellCursor[row + cx]++] = e;
        }
      }
    }

    // Allocate reusable scratch buffers
    this.edgeStamp = new Int32Array(this.edgeCount);
    this.gScore = new Float32Array(this.nodeCount);
    this.fScore = new Float32Array(this.nodeCount);
    this.parentNode = new Int32Array(this.nodeCount);
    this.closedStamp = new Int32Array(this.nodeCount);
    this.openStamp = new Int32Array(this.nodeCount);
    this.isGoal = new Uint8Array(this.nodeCount);
    this.goalStamp = new Int32Array(this.nodeCount);

    const maxHeap = Math.max(1024, Math.min(8192, this.nodeCount));
    this.heapNodes = new Int32Array(maxHeap);
    this.heapF = new Float32Array(maxHeap);
  }

  private clampCellX(cx: number): number {
    return cx < 0 ? 0 : cx >= this.gridW ? this.gridW - 1 : cx;
  }

  private clampCellY(cy: number): number {
    return cy < 0 ? 0 : cy >= this.gridH ? this.gridH - 1 : cy;
  }

  private nextEdgeStamp(): number {
    this.currentEdgeStamp++;
    if (this.currentEdgeStamp >= 0x7fffffff) {
      this.edgeStamp.fill(0);
      this.currentEdgeStamp = 1;
    }
    return this.currentEdgeStamp;
  }

  private nextSearchStamp(): number {
    this.currentSearchStamp++;
    if (this.currentSearchStamp >= 0x7fffffff) {
      this.closedStamp.fill(0);
      this.openStamp.fill(0);
      this.goalStamp.fill(0);
      this.currentSearchStamp = 1;
    }
    return this.currentSearchStamp;
  }

  private heapPush(node: number, f: number): void {
    let i = this.heapSize;
    if (i >= this.heapNodes.length) return;
    this.heapNodes[i] = node;
    this.heapF[i] = f;
    this.heapSize = i + 1;

    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.heapF[p] <= this.heapF[i]) break;
      const tmpN = this.heapNodes[p];
      const tmpF = this.heapF[p];
      this.heapNodes[p] = this.heapNodes[i];
      this.heapF[p] = this.heapF[i];
      this.heapNodes[i] = tmpN;
      this.heapF[i] = tmpF;
      i = p;
    }
  }

  private heapPop(): number {
    const top = this.heapNodes[0];
    const n = --this.heapSize;
    if (n > 0) {
      this.heapNodes[0] = this.heapNodes[n];
      this.heapF[0] = this.heapF[n];
      let i = 0;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < n && this.heapF[l] < this.heapF[smallest]) smallest = l;
        if (r < n && this.heapF[r] < this.heapF[smallest]) smallest = r;
        if (smallest === i) break;
        const tmpN = this.heapNodes[i];
        const tmpF = this.heapF[i];
        this.heapNodes[i] = this.heapNodes[smallest];
        this.heapF[i] = this.heapF[smallest];
        this.heapNodes[smallest] = tmpN;
        this.heapF[smallest] = tmpF;
        i = smallest;
      }
    }
    return top;
  }

  private distNodeToPoint(node: number, lng: number, lat: number): number {
    const dx = (this.nodeLng[node] - lng) * M_PER_DEG_LNG;
    const dy = (this.nodeLat[node] - lat) * M_PER_DEG_LAT;
    return Math.hypot(dx, dy);
  }

  /**
   * Snap a WGS84 point to the nearest road segment within maxDistM (default 180m),
   * softly preferring segments aligned with headingDeg when supplied.
   */
  snapPoint(
    lng: number,
    lat: number,
    headingDeg?: number,
    maxDistM = 180
  ): SnapResult | null {
    if (this.edgeCount === 0) return null;

    const useHeading = headingDeg !== undefined && Number.isFinite(headingDeg);
    const radiusCells = Math.max(1, Math.ceil(maxDistM / CELL_SIZE_M));
    const cx = Math.floor((lng - this.minLng) / CELL_SIZE_DEG);
    const cy = Math.floor((lat - this.minLat) / CELL_SIZE_DEG);

    const x0 = this.clampCellX(cx - radiusCells);
    const x1 = this.clampCellX(cx + radiusCells);
    const y0 = this.clampCellY(cy - radiusCells);
    const y1 = this.clampCellY(cy + radiusCells);

    const stamp = this.nextEdgeStamp();
    const maxDistSq = maxDistM * maxDistM;

    let bestEdge = -1;
    let bestScore = Infinity;
    let bestDistM = Infinity;
    let bestT = 0;
    let bestLng = lng;
    let bestLat = lat;

    for (let y = y0; y <= y1; y++) {
      const row = y * this.gridW;
      for (let x = x0; x <= x1; x++) {
        const cell = row + x;
        const start = this.cellOffsets[cell];
        const end = this.cellOffsets[cell + 1];
        for (let i = start; i < end; i++) {
          const e = this.cellEdges[i];
          if (this.edgeStamp[e] === stamp) continue;
          this.edgeStamp[e] = stamp;

          const u = this.edgeU[e];
          const v = this.edgeV[e];
          const ux = this.nodeLng[u];
          const uy = this.nodeLat[u];
          const vx = this.nodeLng[v];
          const vy = this.nodeLat[v];

          const dxM = (vx - ux) * M_PER_DEG_LNG;
          const dyM = (vy - uy) * M_PER_DEG_LAT;
          const segLenSq = dxM * dxM + dyM * dyM;
          if (segLenSq < 1e-4) continue;

          const pxM = (lng - ux) * M_PER_DEG_LNG;
          const pyM = (lat - uy) * M_PER_DEG_LAT;
          let t = (pxM * dxM + pyM * dyM) / segLenSq;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;

          const exM = pxM - t * dxM;
          const eyM = pyM - t * dyM;
          const distSq = exM * exM + eyM * eyM;
          if (distSq > maxDistSq) continue;

          const distM = Math.sqrt(distSq);
          let score = distM;

          if (useHeading) {
            const eb = this.edgeBearing[e];
            let angleDiff = angleDiffAbs(headingDeg, eb);
            if ((this.edgeFlags[e] & 1) === 0) {
              const revDiff = angleDiffAbs(headingDeg, eb + 180);
              if (revDiff < angleDiff) angleDiff = revDiff;
              score += (angleDiff / 90) * 18;
            } else {
              score += (angleDiff / 180) * 28;
            }
          }

          if (score < bestScore) {
            bestScore = score;
            bestEdge = e;
            bestDistM = distM;
            bestT = t;
            bestLng = ux + (vx - ux) * t;
            bestLat = uy + (vy - uy) * t;
          }
        }
      }
    }

    if (bestEdge < 0) return null;

    return {
      edgeIdx: bestEdge,
      u: this.edgeU[bestEdge],
      v: this.edgeV[bestEdge],
      t: bestT,
      lng: bestLng,
      lat: bestLat,
      distM: bestDistM,
      edgeBearing: this.edgeBearing[bestEdge],
      score: bestScore,
    };
  }

  /**
   * Bounded A* shortest path along road graph between two snapped positions.
   * Returns null if straight-line > 4km, graph is disconnected, or budget exceeded.
   */
  findPath(
    startSnap: SnapResult,
    endSnap: SnapResult,
    maxExpansions = 180
  ): Array<[number, number]> | null {
    const straightDx = (endSnap.lng - startSnap.lng) * M_PER_DEG_LNG;
    const straightDy = (endSnap.lat - startSnap.lat) * M_PER_DEG_LAT;
    const straightDist = Math.hypot(straightDx, straightDy);
    if (straightDist > MAX_PATH_STRAIGHT_DIST_M) return null;

    if (startSnap.edgeIdx === endSnap.edgeIdx) {
      return [
        [startSnap.lng, startSnap.lat],
        [endSnap.lng, endSnap.lat],
      ];
    }

    const startLen = this.edgeLen[startSnap.edgeIdx];
    const endLen = this.edgeLen[endSnap.edgeIdx];
    const startDirected = (this.edgeFlags[startSnap.edgeIdx] & 1) !== 0;
    const endDirected = (this.edgeFlags[endSnap.edgeIdx] & 1) !== 0;

    // Fast path when edges share a vertex
    const su = startSnap.u;
    const sv = startSnap.v;
    const eu = endSnap.u;
    const ev = endSnap.v;
    const shared =
      sv === eu || sv === ev
        ? sv
        : !startDirected && (su === eu || su === ev)
        ? su
        : -1;
    if (shared >= 0) {
      const canEnter = !endDirected || shared === eu;
      if (canEnter) {
        return [
          [startSnap.lng, startSnap.lat],
          [this.nodeLng[shared], this.nodeLat[shared]],
          [endSnap.lng, endSnap.lat],
        ];
      }
    }

    const stamp = this.nextSearchStamp();
    this.heapSize = 0;

    const targetLng = endSnap.lng;
    const targetLat = endSnap.lat;

    // Mark goal node(s)
    const endCostU = endSnap.t * endLen;
    const endCostV = (1 - endSnap.t) * endLen;
    this.goalStamp[eu] = stamp;
    this.isGoal[eu] = 1;
    if (!endDirected) {
      this.goalStamp[ev] = stamp;
      this.isGoal[ev] = 1;
    }

    // Seed start node(s)
    const seedStart = (node: number, cost: number): void => {
      this.openStamp[node] = stamp;
      this.gScore[node] = cost;
      this.parentNode[node] = -1;
      const f = cost + this.distNodeToPoint(node, targetLng, targetLat);
      this.fScore[node] = f;
      this.heapPush(node, f);
    };

    const startCostV = (1 - startSnap.t) * startLen;
    seedStart(sv, startCostV);
    if (!startDirected) {
      const startCostU = startSnap.t * startLen;
      seedStart(su, startCostU);
    }

    let bestGoalNode = -1;
    let bestTotalCost = Infinity;
    let expansions = 0;

    while (this.heapSize > 0 && expansions < maxExpansions) {
      const curr = this.heapPop();
      if (this.closedStamp[curr] === stamp) continue;

      const currG = this.gScore[curr];
      if (currG >= bestTotalCost) break;

      this.closedStamp[curr] = stamp;
      expansions++;

      if (this.goalStamp[curr] === stamp && this.isGoal[curr] === 1) {
        const extra = curr === eu ? endCostU : endCostV;
        const total = currG + extra;
        if (total < bestTotalCost) {
          bestTotalCost = total;
          bestGoalNode = curr;
        }
        // If both goal nodes checked or this is the only one, done
        if (endDirected || (this.closedStamp[eu] === stamp && this.closedStamp[ev] === stamp)) {
          break;
        }
        continue;
      }

      const adjStart = this.adjOffsets[curr];
      const adjEnd = this.adjOffsets[curr + 1];
      for (let i = adjStart; i < adjEnd; i++) {
        const nb = this.adjTo[i];
        if (this.closedStamp[nb] === stamp) continue;

        const ng = currG + this.adjLen[i];
        if (this.openStamp[nb] !== stamp || ng < this.gScore[nb]) {
          this.openStamp[nb] = stamp;
          this.gScore[nb] = ng;
          this.parentNode[nb] = curr;
          const h = this.distNodeToPoint(nb, targetLng, targetLat);
          const f = ng + h;
          this.fScore[nb] = f;
          this.heapPush(nb, f);
        }
      }
    }

    if (bestGoalNode < 0) return null;

    // Reject implausible wild detours
    if (bestTotalCost > Math.max(400, straightDist * 3.5)) return null;

    const revNodes: number[] = [];
    let cur = bestGoalNode;
    let guard = 0;
    while (cur >= 0 && guard < 512) {
      revNodes.push(cur);
      cur = this.parentNode[cur];
      guard++;
    }

    const path: Array<[number, number]> = [[startSnap.lng, startSnap.lat]];
    for (let i = revNodes.length - 1; i >= 0; i--) {
      const n = revNodes[i];
      const nLng = this.nodeLng[n];
      const nLat = this.nodeLat[n];
      const prev = path[path.length - 1];
      if (Math.abs(nLng - prev[0]) > 1e-6 || Math.abs(nLat - prev[1]) > 1e-6) {
        path.push([nLng, nLat]);
      }
    }
    const lastPt = path[path.length - 1];
    if (Math.abs(endSnap.lng - lastPt[0]) > 1e-6 || Math.abs(endSnap.lat - lastPt[1]) > 1e-6) {
      path.push([endSnap.lng, endSnap.lat]);
    }

    return path.length >= 2 ? path : null;
  }

  /**
   * Dead-reckon forward from a snapped point along the best-aligned connected
   * outgoing edges (smallest turn angle), capped at 220m.
   */
  extendAlongRoad(
    snap: SnapResult,
    distanceM: number,
    headingDeg: number
  ): Array<[number, number]> {
    const maxDist = Math.max(0, Math.min(MAX_EXTEND_DIST_M, distanceM));
    const path: Array<[number, number]> = [[snap.lng, snap.lat]];
    if (maxDist < 1 || this.edgeCount === 0) return path;

    const e = snap.edgeIdx;
    const len = this.edgeLen[e];
    if (len <= 0) return path;

    const directed = (this.edgeFlags[e] & 1) !== 0;
    const fwdBearing = this.edgeBearing[e];
    const revBearing = (fwdBearing + 180) % 360;

    const goForward = directed || angleDiffAbs(headingDeg, fwdBearing) <= angleDiffAbs(headingDeg, revBearing);
    let currNode = goForward ? snap.v : snap.u;
    let currBearing = goForward ? fwdBearing : revBearing;
    let prevEdge = e;

    const remOnStartEdge = goForward ? (1 - snap.t) * len : snap.t * len;
    if (remOnStartEdge >= maxDist) {
      const frac = maxDist / len;
      const targetT = goForward ? snap.t + frac : snap.t - frac;
      const u = snap.u;
      const v = snap.v;
      path.push([
        this.nodeLng[u] + (this.nodeLng[v] - this.nodeLng[u]) * targetT,
        this.nodeLat[u] + (this.nodeLat[v] - this.nodeLat[u]) * targetT,
      ]);
      return path;
    }

    let accum = remOnStartEdge;
    path.push([this.nodeLng[currNode], this.nodeLat[currNode]]);

    for (let step = 0; step < MAX_EXTEND_STEPS && accum < maxDist; step++) {
      const adjStart = this.adjOffsets[currNode];
      const adjEnd = this.adjOffsets[currNode + 1];

      let bestEdge = -1;
      let bestNext = -1;
      let bestLen = 0;
      let bestBearing = currBearing;
      let bestTurn = MAX_EXTEND_TURN_DEG + 1;

      for (let i = adjStart; i < adjEnd; i++) {
        const candEdge = this.adjEdge[i];
        if (candEdge === prevEdge) continue;
        const candNext = this.adjTo[i];
        const candLen = this.adjLen[i];
        if (candLen <= 0.5) continue;

        const eb =
          this.edgeU[candEdge] === currNode
            ? this.edgeBearing[candEdge]
            : (this.edgeBearing[candEdge] + 180) % 360;

        const turn = angleDiffAbs(currBearing, eb);
        if (turn < bestTurn) {
          bestTurn = turn;
          bestEdge = candEdge;
          bestNext = candNext;
          bestLen = candLen;
          bestBearing = eb;
        }
      }

      if (bestEdge < 0) break;

      const remaining = maxDist - accum;
      if (bestLen >= remaining) {
        const frac = remaining / bestLen;
        path.push([
          this.nodeLng[currNode] + (this.nodeLng[bestNext] - this.nodeLng[currNode]) * frac,
          this.nodeLat[currNode] + (this.nodeLat[bestNext] - this.nodeLat[currNode]) * frac,
        ]);
        break;
      }

      accum += bestLen;
      path.push([this.nodeLng[bestNext], this.nodeLat[bestNext]]);
      prevEdge = bestEdge;
      currNode = bestNext;
      currBearing = bestBearing;
    }

    return path;
  }
}
