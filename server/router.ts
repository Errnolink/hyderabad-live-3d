import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  RouteEndpoint,
  RouteLeg,
  RouteMode,
  RouteOption,
  RoutePreference,
  RouteResponse,
  RouteStopRef,
  RoutingDataset,
  RoutingPattern,
} from '../src/sim/routingTypes';
import type { BusRoadGraphData, MetroDataset, MmtsDataset } from '../src/sim/types';

const DEG2RAD = Math.PI / 180;
const EARTH_R_M = 6371000;
const M_PER_DEG_LAT = 110675.0;
const M_PER_DEG_LNG = 111319.49 * Math.cos(17.4 * DEG2RAD);

// Walking speed 1.25 m/s * 1.25 detour factor => 1.0 sec/meter
const WALK_SEC_PER_M = 1.0;
const MAX_ROUNDS = 4; // up to 3 transfers
const SAME_PLACE_DIST_M = 180;
const DIRECT_WALK_MAX_M = 1600;
const MAX_TRIP_HORIZON_SEC = 4 * 3600; // ignore arrivals >4h after requested departure
const NO_SERVICE_WAIT_THRESHOLD_SEC = 90 * 60; // treat >=90 min initial wait as no service at requested hour
const MORNING_START_SEC = 4 * 3600 + 30 * 60; // 04:30 IST

const STOP_GRID_DEG = 0.006; // ~660m cells
const ROAD_GRID_DEG = 0.003; // ~330m cells
const ROAD_ASTAR_MAX_DIST_M = 2500;
const ROAD_ASTAR_MAX_EXPANSIONS = 5000;
const ROAD_PATH_CACHE_LIMIT = 4000;

interface ShapeLine {
  id: string;
  coords: Array<[number, number]>;
}

interface ParentStep {
  isWalk: boolean;
  fromStopIdx: number;
  toStopIdx: number;
  patIdx: number;
  tripIdx: number;
  kBoard: number;
  kAlight: number;
  depSec: number;
  arrSec: number;
  distM: number;
  prevRound: number;
}

interface CandidatePath {
  passName: string;
  roundsUsed: number;
  accessStopIdx: number;
  accessDistM: number;
  accessWalkSec: number;
  egressStopIdx: number;
  egressDistM: number;
  egressWalkSec: number;
  steps: ParentStep[];
  depSec: number;
  arrSec: number;
  totalDurationSec: number;
  walkMeters: number;
  walkDurationSec: number;
  transfers: number;
  signature: string;
  usesMmts2019: boolean;
}

interface PassConfig {
  name: string;
  accessWalkM: number;
  egressWalkM: number;
  transferPenaltySec: number;
  walkPenaltyMult: number;
  busTimeMult?: number;
  busBasePenaltySec?: number;
  allowBus: boolean;
  allowMetro: boolean;
  allowMmts: boolean;
}

interface RouterPaths {
  routingGz?: string;
  metroJson?: string;
  mmtsJson?: string;
  busRoadsJson?: string;
}

function haversineM(lng1: number, lat1: number, lng2: number, lat2: number): number {
  const dLat = (lat2 - lat1) * DEG2RAD;
  const dLng = (lng2 - lng1) * DEG2RAD;
  const a =
    Math.sin(dLat * 0.5) * Math.sin(dLat * 0.5) +
    Math.cos(lat1 * DEG2RAD) * Math.cos(lat2 * DEG2RAD) * Math.sin(dLng * 0.5) * Math.sin(dLng * 0.5);
  return 2 * EARTH_R_M * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function walkSecFromDistM(distM: number): number {
  if (distM <= 1) return 0;
  return Math.max(30, Math.round(distM * WALK_SEC_PER_M));
}

function formatHHMM(secSinceMidnight: number): string {
  const norm = ((Math.round(secSinceMidnight) % 86400) + 86400) % 86400;
  const h = Math.floor(norm / 3600);
  const m = Math.floor((norm % 3600) / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function formatDurationShort(sec: number): string {
  const mins = Math.max(1, Math.round(sec / 60));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
}

function modeCodeToName(code: 0 | 1 | 2): 'bus' | 'metro' | 'mmts' {
  if (code === 1) return 'metro';
  if (code === 2) return 'mmts';
  return 'bus';
}

function sameStopTransferBuffer(fromMode: number, toMode: number): number {
  if (fromMode < 0) return 0; // coming from access walk
  if (fromMode === 1 && toMode === 1) return 240; // Metro interchange platform change (Ameerpet, MGBS, Parade Ground)
  if (fromMode === 2 && toMode === 2) return 180; // MMTS platform transfer
  if (fromMode === 0 && toMode === 0) return 60;  // Bus-to-bus at same stop
  return 150; // Cross-mode transfer at same stop
}

/**
 * Checks if a 7-char "MTWTFSS" service mask runs on `istDayOfWeek` (0=Sun..6=Sat).
 * Index mapping: (d + 6) % 7 -> Mon=0 .. Sun=6.
 */
export function serviceRunsOnDay(mask: string, istDayOfWeek: number): boolean {
  if (!mask || mask.length !== 7) return false;
  const idx = ((istDayOfWeek % 7) + 7 + 6) % 7;
  return mask.charCodeAt(idx) === 49; // '1'
}

function lowerBoundDep(starts: number[], depOffset: number, minDepSec: number): number {
  const target = minDepSec - depOffset;
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid] < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function resolveDataFile(relativePath: string): string {
  const candidates = [
    path.resolve(__dirname, '..', relativePath),
    path.resolve(process.cwd(), relativePath),
    path.resolve(__dirname, '..', '..', relativePath),
  ];
  if (relativePath.startsWith('public/')) {
    const distRel = 'dist/' + relativePath.slice('public/'.length);
    candidates.push(
      path.resolve(__dirname, '..', distRel),
      path.resolve(process.cwd(), distRel),
      path.resolve(__dirname, '..', '..', distRel),
    );
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

/** Lightweight CSR spatial-grid A* for road-snapped Bus leg geometry */
class LightweightRoadAStar {
  private readonly nodeCount: number;
  private readonly nodeLng: Float64Array;
  private readonly nodeLat: Float64Array;

  private readonly minLng: number;
  private readonly minLat: number;
  private readonly gridW: number;
  private readonly gridH: number;
  private readonly cellOffsets: Int32Array;
  private readonly cellNodes: Int32Array;

  private readonly adjOffsets: Int32Array;
  private readonly adjTo: Int32Array;
  private readonly adjLen: Float32Array;

  private readonly gScore: Float32Array;
  private readonly parent: Int32Array;
  private readonly stamp: Int32Array;
  private readonly closed: Int32Array;
  private curStamp = 0;

  private readonly heapNode: Int32Array;
  private readonly heapF: Float32Array;
  private heapSize = 0;

  private readonly cache = new Map<string, Array<[number, number]>>();

  constructor(data: BusRoadGraphData) {
    const nodes = data.nodes;
    const edges = data.edges;
    this.nodeCount = nodes.length >>> 1;
    const edgeCount = edges.length >>> 2;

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
    this.gridW = Math.max(1, Math.ceil((maxLng - minLng) / ROAD_GRID_DEG) + 1);
    this.gridH = Math.max(1, Math.ceil((maxLat - minLat) / ROAD_GRID_DEG) + 1);
    const cellCount = this.gridW * this.gridH;

    // Build CSR spatial grid of nodes
    const cellCounts = new Int32Array(cellCount);
    for (let i = 0; i < this.nodeCount; i++) {
      const cx = this.cellX(this.nodeLng[i]);
      const cy = this.cellY(this.nodeLat[i]);
      cellCounts[cy * this.gridW + cx]++;
    }
    this.cellOffsets = new Int32Array(cellCount + 1);
    for (let c = 0; c < cellCount; c++) {
      this.cellOffsets[c + 1] = this.cellOffsets[c] + cellCounts[c];
    }
    this.cellNodes = new Int32Array(this.nodeCount);
    const cellCursor = new Int32Array(this.cellOffsets.subarray(0, cellCount));
    for (let i = 0; i < this.nodeCount; i++) {
      const c = this.cellY(this.nodeLat[i]) * this.gridW + this.cellX(this.nodeLng[i]);
      this.cellNodes[cellCursor[c]++] = i;
    }

    // Build undirected CSR adjacency (both directions for reliable bus stop snapping/routing)
    const deg = new Int32Array(this.nodeCount);
    for (let e = 0; e < edgeCount; e++) {
      const u = edges[e * 4];
      const v = edges[e * 4 + 1];
      if (u >= 0 && u < this.nodeCount && v >= 0 && v < this.nodeCount && u !== v) {
        deg[u]++;
        deg[v]++;
      }
    }
    this.adjOffsets = new Int32Array(this.nodeCount + 1);
    for (let i = 0; i < this.nodeCount; i++) {
      this.adjOffsets[i + 1] = this.adjOffsets[i] + deg[i];
    }
    const totalAdj = this.adjOffsets[this.nodeCount];
    this.adjTo = new Int32Array(totalAdj);
    this.adjLen = new Float32Array(totalAdj);
    const cursor = new Int32Array(this.adjOffsets.subarray(0, this.nodeCount));
    for (let e = 0; e < edgeCount; e++) {
      const u = edges[e * 4];
      const v = edges[e * 4 + 1];
      const len = edges[e * 4 + 2];
      if (u >= 0 && u < this.nodeCount && v >= 0 && v < this.nodeCount && u !== v) {
        const lenVal = len > 0 ? len : Math.max(1, haversineM(this.nodeLng[u], this.nodeLat[u], this.nodeLng[v], this.nodeLat[v]));
        const iu = cursor[u]++;
        this.adjTo[iu] = v;
        this.adjLen[iu] = lenVal;
        const iv = cursor[v]++;
        this.adjTo[iv] = u;
        this.adjLen[iv] = lenVal;
      }
    }

    this.gScore = new Float32Array(this.nodeCount);
    this.parent = new Int32Array(this.nodeCount);
    this.stamp = new Int32Array(this.nodeCount);
    this.closed = new Int32Array(this.nodeCount);

    this.heapNode = new Int32Array(ROAD_ASTAR_MAX_EXPANSIONS * 6 + 64);
    this.heapF = new Float32Array(ROAD_ASTAR_MAX_EXPANSIONS * 6 + 64);
  }

  private cellX(lng: number): number {
    const cx = Math.floor((lng - this.minLng) / ROAD_GRID_DEG);
    return cx < 0 ? 0 : cx >= this.gridW ? this.gridW - 1 : cx;
  }

  private cellY(lat: number): number {
    const cy = Math.floor((lat - this.minLat) / ROAD_GRID_DEG);
    return cy < 0 ? 0 : cy >= this.gridH ? this.gridH - 1 : cy;
  }

  private findNearestNode(lng: number, lat: number, maxDistM = 450): number {
    const cx0 = this.cellX(lng);
    const cy0 = this.cellY(lat);
    const maxDistSq = maxDistM * maxDistM;
    let bestNode = -1;
    let bestDistSq = maxDistSq;

    for (let dy = -1; dy <= 1; dy++) {
      const cy = cy0 + dy;
      if (cy < 0 || cy >= this.gridH) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const cx = cx0 + dx;
        if (cx < 0 || cx >= this.gridW) continue;
        const cell = cy * this.gridW + cx;
        const start = this.cellOffsets[cell];
        const end = this.cellOffsets[cell + 1];
        for (let i = start; i < end; i++) {
          const n = this.cellNodes[i];
          const mx = (this.nodeLng[n] - lng) * M_PER_DEG_LNG;
          const my = (this.nodeLat[n] - lat) * M_PER_DEG_LAT;
          const dSq = mx * mx + my * my;
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bestNode = n;
          }
        }
      }
    }

    return bestNode;
  }

  private heapPush(node: number, f: number): void {
    if (this.heapSize >= this.heapNode.length) return;
    let i = this.heapSize++;
    while (i > 0) {
      const p = (i - 1) >>> 1;
      if (this.heapF[p] <= f) break;
      this.heapNode[i] = this.heapNode[p];
      this.heapF[i] = this.heapF[p];
      i = p;
    }
    this.heapNode[i] = node;
    this.heapF[i] = f;
  }

  private heapPop(): number {
    const top = this.heapNode[0];
    const last = --this.heapSize;
    if (last > 0) {
      const node = this.heapNode[last];
      const f = this.heapF[last];
      let i = 0;
      const half = last >>> 1;
      while (i < half) {
        let child = (i << 1) + 1;
        const right = child + 1;
        if (right < last && this.heapF[right] < this.heapF[child]) {
          child = right;
        }
        if (f <= this.heapF[child]) break;
        this.heapNode[i] = this.heapNode[child];
        this.heapF[i] = this.heapF[child];
        i = child;
      }
      this.heapNode[i] = node;
      this.heapF[i] = f;
    }
    return top;
  }

  routeSegment(
    lng1: number,
    lat1: number,
    lng2: number,
    lat2: number,
  ): Array<[number, number]> {
    const straightM = haversineM(lng1, lat1, lng2, lat2);
    if (straightM > ROAD_ASTAR_MAX_DIST_M || straightM < 30) {
      return [
        [lng1, lat1],
        [lng2, lat2],
      ];
    }

    const startNode = this.findNearestNode(lng1, lat1, 450);
    const goalNode = this.findNearestNode(lng2, lat2, 450);
    if (startNode < 0 || goalNode < 0 || startNode === goalNode) {
      return [
        [lng1, lat1],
        [lng2, lat2],
      ];
    }

    const cacheKey = `${startNode}:${goalNode}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    this.curStamp++;
    if (this.curStamp >= 0x7ffffff0) {
      this.stamp.fill(0);
      this.closed.fill(0);
      this.curStamp = 1;
    }
    const st = this.curStamp;
    const goalLng = this.nodeLng[goalNode];
    const goalLat = this.nodeLat[goalNode];
    const maxAllowedCost = Math.max(straightM * 2.8, straightM + 700);

    this.heapSize = 0;
    this.stamp[startNode] = st;
    this.gScore[startNode] = 0;
    this.parent[startNode] = -1;
    this.heapPush(startNode, straightM);

    let expansions = 0;
    let found = false;

    while (this.heapSize > 0 && expansions < ROAD_ASTAR_MAX_EXPANSIONS) {
      const u = this.heapPop();
      if (this.closed[u] === st) continue;
      this.closed[u] = st;
      expansions++;

      if (u === goalNode) {
        found = true;
        break;
      }

      const gu = this.gScore[u];
      if (gu > maxAllowedCost) continue;

      const aStart = this.adjOffsets[u];
      const aEnd = this.adjOffsets[u + 1];
      for (let i = aStart; i < aEnd; i++) {
        const v = this.adjTo[i];
        if (this.closed[v] === st) continue;
        const ng = gu + this.adjLen[i];
        if (ng > maxAllowedCost) continue;

        if (this.stamp[v] !== st || ng < this.gScore[v]) {
          this.stamp[v] = st;
          this.gScore[v] = ng;
          this.parent[v] = u;
          const hx = (this.nodeLng[v] - goalLng) * M_PER_DEG_LNG;
          const hy = (this.nodeLat[v] - goalLat) * M_PER_DEG_LAT;
          this.heapPush(v, ng + Math.sqrt(hx * hx + hy * hy));
        }
      }
    }

    let result: Array<[number, number]>;
    if (!found) {
      result = [
        [lng1, lat1],
        [lng2, lat2],
      ];
    } else {
      const rev: Array<[number, number]> = [];
      let cur = goalNode;
      while (cur >= 0) {
        rev.push([this.nodeLng[cur], this.nodeLat[cur]]);
        if (cur === startNode) break;
        cur = this.parent[cur];
      }
      rev.reverse();
      result = [[lng1, lat1], ...rev, [lng2, lat2]];
    }

    if (this.cache.size >= ROAD_PATH_CACHE_LIMIT) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) this.cache.delete(firstKey);
    }
    this.cache.set(cacheKey, result);
    return result;
  }
}

export class TransitRouter {
  private readonly paths: RouterPaths;
  private loaded = false;

  private stopCount = 0;
  private stopId: string[] = [];
  private stopMode!: Uint8Array;
  private stopName: string[] = [];
  private stopNameTe: string[] = [];
  private stopLng!: Float64Array;
  private stopLat!: Float64Array;

  private transfers: number[][] = [];
  private patterns: RoutingPattern[] = [];
  private patModes!: Uint8Array;
  private stopPatterns: number[][] = [];
  private metroFares: Record<string, Record<string, number>> = {};

  // Spatial grid over unified stops
  private gridMinLng = 78.1;
  private gridMinLat = 17.1;
  private gridW = 1;
  private gridH = 1;
  private stopGrid: number[][] = [];

  // Geometry lookup
  private metroShapes = new Map<string, ShapeLine>();
  private metroShapesByRoute = new Map<string, ShapeLine[]>();
  private mmtsShapes = new Map<string, ShapeLine>();
  private roadAStar: LightweightRoadAStar | null = null;

  // Reusable RAPTOR scratch buffers (single-threaded synchronous Node.js)
  private roundArr: Float64Array[] = [];
  private roundScore: Float64Array[] = [];
  private roundWalkPen: Float64Array[] = [];
  private roundModePen: Float64Array[] = [];
  private roundFromMode: Int8Array[] = [];
  private roundParent: Array<Array<ParentStep | null>> = [];
  private roundTransitArr!: Float64Array;
  private roundTransitWalkPen!: Float64Array;
  private roundTransitModePen!: Float64Array;
  private roundTransitImprovedStamp!: Int32Array;
  private bestScore!: Float64Array;
  private marked!: Uint8Array;
  private nextMarked!: Uint8Array;
  private markedList!: Int32Array;
  private patStamp!: Int32Array;
  private patMinK!: Int32Array;
  private curPatStamp = 0;
  private activePatFlags!: Uint8Array;
  private dayActiveFlags!: Uint8Array;
  private lastActiveDay = -1;
  private touchedPatList!: Int32Array;

  constructor(paths: RouterPaths = {}) {
    this.paths = paths;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;

    const routingPath = this.paths.routingGz ?? resolveDataFile('data/routing.json.gz');
    const gz = fs.readFileSync(routingPath);
    const dataset = JSON.parse(zlib.gunzipSync(gz).toString('utf8')) as RoutingDataset;

    this.stopCount = dataset.stops.length;
    this.stopId = new Array(this.stopCount);
    this.stopMode = new Uint8Array(this.stopCount);
    this.stopName = new Array(this.stopCount);
    this.stopNameTe = new Array(this.stopCount);
    this.stopLng = new Float64Array(this.stopCount);
    this.stopLat = new Float64Array(this.stopCount);

    let minLng = Infinity;
    let maxLng = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;

    for (let i = 0; i < this.stopCount; i++) {
      const t = dataset.stops[i];
      this.stopId[i] = t[0];
      this.stopMode[i] = t[1];
      this.stopName[i] = t[2];
      this.stopNameTe[i] = t[3] || '';
      const lng = t[4];
      const lat = t[5];
      this.stopLng[i] = lng;
      this.stopLat[i] = lat;
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }

    this.gridMinLng = Number.isFinite(minLng) ? minLng - STOP_GRID_DEG : 78.1;
    this.gridMinLat = Number.isFinite(minLat) ? minLat - STOP_GRID_DEG : 17.1;
    const gMaxLng = Number.isFinite(maxLng) ? maxLng + STOP_GRID_DEG : 78.8;
    const gMaxLat = Number.isFinite(maxLat) ? maxLat + STOP_GRID_DEG : 17.75;
    this.gridW = Math.max(1, Math.ceil((gMaxLng - this.gridMinLng) / STOP_GRID_DEG) + 1);
    this.gridH = Math.max(1, Math.ceil((gMaxLat - this.gridMinLat) / STOP_GRID_DEG) + 1);
    this.stopGrid = Array.from({ length: this.gridW * this.gridH }, () => []);

    for (let i = 0; i < this.stopCount; i++) {
      const cx = this.stopCellX(this.stopLng[i]);
      const cy = this.stopCellY(this.stopLat[i]);
      this.stopGrid[cy * this.gridW + cx].push(i);
    }

    this.transfers = dataset.transfers;
    this.patterns = dataset.patterns;
    this.metroFares = dataset.metroFares || {};

    const patCount = this.patterns.length;
    this.patModes = new Uint8Array(patCount);
    this.stopPatterns = Array.from({ length: this.stopCount }, () => []);

    for (let p = 0; p < patCount; p++) {
      const pat = this.patterns[p];
      this.patModes[p] = pat.mode;
      const seen = new Set<number>();
      for (let k = 0; k < pat.stopIdxs.length; k++) {
        const s = pat.stopIdxs[k];
        if (s >= 0 && s < this.stopCount && !seen.has(s)) {
          seen.add(s);
          this.stopPatterns[s].push(p);
        }
      }
    }

    // Allocate reusable RAPTOR buffers
    this.roundArr = Array.from({ length: MAX_ROUNDS + 1 }, () => new Float64Array(this.stopCount));
    this.roundScore = Array.from({ length: MAX_ROUNDS + 1 }, () => new Float64Array(this.stopCount));
    this.roundWalkPen = Array.from({ length: MAX_ROUNDS + 1 }, () => new Float64Array(this.stopCount));
    this.roundModePen = Array.from({ length: MAX_ROUNDS + 1 }, () => new Float64Array(this.stopCount));
    this.roundFromMode = Array.from({ length: MAX_ROUNDS + 1 }, () => new Int8Array(this.stopCount));
    this.roundParent = Array.from({ length: MAX_ROUNDS + 1 }, () => new Array<ParentStep | null>(this.stopCount));
    this.roundTransitArr = new Float64Array(this.stopCount);
    this.roundTransitWalkPen = new Float64Array(this.stopCount);
    this.roundTransitModePen = new Float64Array(this.stopCount);
    this.roundTransitImprovedStamp = new Int32Array(this.stopCount);
    this.bestScore = new Float64Array(this.stopCount);
    this.marked = new Uint8Array(this.stopCount);
    this.nextMarked = new Uint8Array(this.stopCount);
    this.markedList = new Int32Array(this.stopCount);
    this.patStamp = new Int32Array(patCount);
    this.patMinK = new Int32Array(patCount);
    this.activePatFlags = new Uint8Array(patCount);
    this.dayActiveFlags = new Uint8Array(patCount);
    this.lastActiveDay = -1;
    this.touchedPatList = new Int32Array(patCount);

    // Load Metro shapes
    const metroPath = this.paths.metroJson ?? resolveDataFile('public/data/metro.json');
    if (fs.existsSync(metroPath)) {
      const metroData = JSON.parse(fs.readFileSync(metroPath, 'utf8')) as MetroDataset;
      for (const sh of metroData.shapes) {
        const line: ShapeLine = { id: sh.id, coords: sh.coords };
        this.metroShapes.set(sh.id, line);
        const list = this.metroShapesByRoute.get(sh.routeId) ?? [];
        list.push(line);
        this.metroShapesByRoute.set(sh.routeId, list);
      }
    }

    // Load MMTS shapes
    const mmtsPath = this.paths.mmtsJson ?? resolveDataFile('public/data/mmts.json');
    if (fs.existsSync(mmtsPath)) {
      const mmtsData = JSON.parse(fs.readFileSync(mmtsPath, 'utf8')) as MmtsDataset;
      for (const sh of mmtsData.shapes) {
        this.mmtsShapes.set(sh.id, { id: sh.id, coords: sh.coords });
      }
    }

    // Load Bus road graph for A* leg snapping
    const busRoadsPath = this.paths.busRoadsJson ?? resolveDataFile('public/data/bus-roads.json');
    if (fs.existsSync(busRoadsPath)) {
      const busRoadsData = JSON.parse(fs.readFileSync(busRoadsPath, 'utf8')) as BusRoadGraphData;
      this.roadAStar = new LightweightRoadAStar(busRoadsData);
    }

    this.loaded = true;
  }

  private stopCellX(lng: number): number {
    const cx = Math.floor((lng - this.gridMinLng) / STOP_GRID_DEG);
    return cx < 0 ? 0 : cx >= this.gridW ? this.gridW - 1 : cx;
  }

  private stopCellY(lat: number): number {
    const cy = Math.floor((lat - this.gridMinLat) / STOP_GRID_DEG);
    return cy < 0 ? 0 : cy >= this.gridH ? this.gridH - 1 : cy;
  }

  private findNearbyStops(
    lng: number,
    lat: number,
    radiusM: number,
    fallbackRadiusM = 2000,
    fallbackCount = 3,
    allowBus = true,
    allowMetro = true,
    allowMmts = true,
  ): Array<{ stopIdx: number; distM: number }> {
    const collect = (radM: number): Array<{ stopIdx: number; distM: number }> => {
      const dLat = radM / M_PER_DEG_LAT;
      const dLng = radM / M_PER_DEG_LNG;
      const cx0 = this.stopCellX(lng - dLng);
      const cx1 = this.stopCellX(lng + dLng);
      const cy0 = this.stopCellY(lat - dLat);
      const cy1 = this.stopCellY(lat + dLat);
      const out: Array<{ stopIdx: number; distM: number }> = [];

      for (let cy = cy0; cy <= cy1; cy++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const bucket = this.stopGrid[cy * this.gridW + cx];
          for (let i = 0; i < bucket.length; i++) {
            const s = bucket[i];
            const m = this.stopMode[s];
            if ((m === 0 && !allowBus) || (m === 1 && !allowMetro) || (m === 2 && !allowMmts)) {
              continue;
            }
            const d = haversineM(lng, lat, this.stopLng[s], this.stopLat[s]);
            if (d <= radM) {
              out.push({ stopIdx: s, distM: d });
            }
          }
        }
      }
      out.sort((a, b) => a.distM - b.distM);
      return out;
    };

    const primary = collect(radiusM);
    if (primary.length > 0) {
      // Cap huge dense clusters for predictable latency while always preserving rail stations
      if (primary.length <= 28) return primary;
      const kept: Array<{ stopIdx: number; distM: number }> = [];
      for (const item of primary) {
        const m = this.stopMode[item.stopIdx];
        if (m === 1 || m === 2 || kept.length < 24) {
          kept.push(item);
        }
        if (kept.length >= 34) break;
      }
      return kept;
    }

    if (fallbackRadiusM > radiusM) {
      return collect(fallbackRadiusM).slice(0, fallbackCount);
    }
    return [];
  }

  private collectEndpointStops(
    ep: RouteEndpoint,
    radiusM: number,
    fallbackRadiusM: number,
    fallbackCount: number,
    allowBus: boolean,
    allowMetro: boolean,
    allowMmts: boolean,
  ): Array<{ stopIdx: number; distM: number }> {
    const merged = new Map<number, number>();
    const mergeStop = (stopIdx: number, distM: number) => {
      const prev = merged.get(stopIdx);
      if (prev === undefined || distM < prev) {
        merged.set(stopIdx, distM);
      }
    };

    const nearMain = this.findNearbyStops(
      ep.lng,
      ep.lat,
      radiusM,
      fallbackRadiusM,
      fallbackCount,
      allowBus,
      allowMetro,
      allowMmts,
    );
    for (const item of nearMain) mergeStop(item.stopIdx, item.distM);

    if (ep.stopIndices && ep.stopIndices.length > 0) {
      for (const sIdx of ep.stopIndices) {
        if (sIdx < 0 || sIdx >= this.stopCount) continue;
        const m = this.stopMode[sIdx];
        if ((m === 0 && allowBus) || (m === 1 && allowMetro) || (m === 2 && allowMmts)) {
          mergeStop(sIdx, 0);
        }
        // Also collect stops around each unified hub member (e.g. both HITEC City Metro and MMTS)
        if (ep.stopIndices.length > 1) {
          const nearHub = this.findNearbyStops(
            this.stopLng[sIdx],
            this.stopLat[sIdx],
            Math.min(radiusM, 650),
            0,
            0,
            allowBus,
            allowMetro,
            allowMmts,
          );
          for (const item of nearHub) mergeStop(item.stopIdx, item.distM);
        }
      }
    }

    const all = Array.from(merged.entries()).map(([stopIdx, distM]) => ({ stopIdx, distM }));
    all.sort((a, b) => a.distM - b.distM);
    if (all.length <= 34) return all;

    const kept: Array<{ stopIdx: number; distM: number }> = [];
    for (const item of all) {
      const m = this.stopMode[item.stopIdx];
      if (item.distM === 0 || m === 1 || m === 2 || kept.length < 26) {
        kept.push(item);
      }
      if (kept.length >= 38) break;
    }
    return kept;
  }

  private runRaptorPass(
    from: RouteEndpoint,
    to: RouteEndpoint,
    departSec: number,
    dayOfWeek: number,
    pass: PassConfig,
  ): CandidatePath[] {
    const seeds = this.collectEndpointStops(
      from,
      pass.accessWalkM,
      pass.name === 'least_walking' ? 1200 : 2000,
      3,
      pass.allowBus,
      pass.allowMetro,
      pass.allowMmts,
    );
    const targets = this.collectEndpointStops(
      to,
      pass.egressWalkM,
      pass.name === 'least_walking' ? 1200 : 2000,
      3,
      pass.allowBus,
      pass.allowMetro,
      pass.allowMmts,
    );

    if (seeds.length === 0 || targets.length === 0) return [];

    const targetMap = new Map<number, number>();
    for (const t of targets) {
      targetMap.set(t.stopIdx, t.distM);
    }

    const seedDistMap = new Map<number, number>();
    for (const s of seeds) {
      seedDistMap.set(s.stopIdx, s.distM);
    }

    // Cache day-of-week service mask flags across passes
    const patCount = this.patterns.length;
    if (this.lastActiveDay !== dayOfWeek) {
      for (let p = 0; p < patCount; p++) {
        this.dayActiveFlags[p] =
          this.patterns[p].starts.length > 0 && serviceRunsOnDay(this.patterns[p].serviceMask, dayOfWeek)
            ? 1
            : 0;
      }
      this.lastActiveDay = dayOfWeek;
    }
    for (let p = 0; p < patCount; p++) {
      if (this.dayActiveFlags[p] === 0) {
        this.activePatFlags[p] = 0;
        continue;
      }
      const m = this.patModes[p];
      this.activePatFlags[p] =
        (m === 0 && pass.allowBus) || (m === 1 && pass.allowMetro) || (m === 2 && pass.allowMmts)
          ? 1
          : 0;
    }

    const INF = 1e15;
    this.bestScore.fill(INF);
    this.marked.fill(0);
    for (let r = 0; r <= MAX_ROUNDS; r++) {
      this.roundArr[r].fill(INF);
      this.roundScore[r].fill(INF);
      this.roundWalkPen[r].fill(0);
      this.roundModePen[r].fill(0);
      this.roundFromMode[r].fill(-1);
      this.roundParent[r].fill(null);
    }

    const maxAllowedArrSec = departSec + MAX_TRIP_HORIZON_SEC;
    let markedCount = 0;

    // Round 0: seed access walks
    for (const seed of seeds) {
      const s = seed.stopIdx;
      const walkSec = walkSecFromDistM(seed.distM);
      const arrSec = departSec + walkSec;
      const walkPen = walkSec * (pass.walkPenaltyMult - 1.0);
      const score = arrSec + walkPen;
      if (score < this.bestScore[s]) {
        this.bestScore[s] = score;
        this.roundArr[0][s] = arrSec;
        this.roundScore[0][s] = score;
        this.roundWalkPen[0][s] = walkPen;
        this.roundModePen[0][s] = 0;
        this.roundFromMode[0][s] = -1;
        this.roundParent[0][s] = null;
        if (this.marked[s] === 0) {
          this.marked[s] = 1;
          this.markedList[markedCount++] = s;
        }
      }
    }

    let bestTargetScore = INF;
    const transitImproved: number[] = [];
    const busTimeMult = pass.busTimeMult ?? 1.0;
    const busBasePen = pass.busBasePenaltySec ?? 0;

    for (let r = 1; r <= MAX_ROUNDS; r++) {
      if (markedCount === 0) break;

      const prevArr = this.roundArr[r - 1];
      const prevWalkPen = this.roundWalkPen[r - 1];
      const prevModePen = this.roundModePen[r - 1];
      const prevFromMode = this.roundFromMode[r - 1];

      const curArr = this.roundArr[r];
      const curScore = this.roundScore[r];
      const curWalkPen = this.roundWalkPen[r];
      const curModePen = this.roundModePen[r];
      const curFromMode = this.roundFromMode[r];
      const curParent = this.roundParent[r];

      // Collect patterns touching any marked stop
      this.curPatStamp++;
      if (this.curPatStamp >= 0x7ffffff0) {
        this.patStamp.fill(0);
        this.curPatStamp = 1;
      }
      const pStamp = this.curPatStamp;
      let touchedCount = 0;

      for (let i = 0; i < markedCount; i++) {
        const s = this.markedList[i];
        const pats = this.stopPatterns[s];
        for (let j = 0; j < pats.length; j++) {
          const p = pats[j];
          if (this.activePatFlags[p] === 0) continue;
          if (this.patStamp[p] !== pStamp) {
            this.patStamp[p] = pStamp;
            this.touchedPatList[touchedCount++] = p;
          }
        }
      }

      // Clear marks for next round
      for (let i = 0; i < markedCount; i++) {
        this.marked[this.markedList[i]] = 0;
      }
      this.nextMarked.fill(0);
      let nextMarkedCount = 0;
      transitImproved.length = 0;
      const tStamp = pStamp;

      // Scan each touched pattern
      for (let i = 0; i < touchedCount; i++) {
        const p = this.touchedPatList[i];
        const pat = this.patterns[p];
        const stopIdxs = pat.stopIdxs;
        const arrOff = pat.arrOff;
        const depOff = pat.depOff;
        const starts = pat.starts;
        const nStops = stopIdxs.length;
        const pMode = pat.mode;

        let curTrip = -1;
        let curBoardK = -1;
        let curBoardStop = -1;
        let curBoardDep = 0;
        let curTripWalkPen = 0;
        let curTripModePen = 0;

        for (let k = 0; k < nStops; k++) {
          const s = stopIdxs[k];

          // 1. If currently on a trip, try improving arrival at stop s
          if (curTrip >= 0 && k > curBoardK) {
            const arr = starts[curTrip] + arrOff[k];
            let mmtsTooFast = false;
            if (pMode === 2) {
              const legDistM = haversineM(
                this.stopLng[curBoardStop],
                this.stopLat[curBoardStop],
                this.stopLng[s],
                this.stopLat[s],
              );
              const legDt = arr - curBoardDep;
              if (legDistM > 500 && (legDt <= 0 || legDistM / legDt > 70 / 3.6)) {
                mmtsTooFast = true;
              }
            }
            if (!mmtsTooFast && arr <= maxAllowedArrSec) {
              const transferPenalty = r > 1 ? (r - 1) * pass.transferPenaltySec : 0;
              const legModePen =
                pMode === 0 && (busTimeMult > 1.0 || busBasePen > 0)
                  ? Math.max(0, arr - curBoardDep) * (busTimeMult - 1.0) + busBasePen
                  : 0;
              const modePen = curTripModePen + legModePen;
              const score = arr + curTripWalkPen + modePen + transferPenalty;
              const targetEgress = targetMap.get(s);
              const pruningLimit =
                targetEgress !== undefined
                  ? bestTargetScore + pass.transferPenaltySec + 600
                  : bestTargetScore + 900;

              if (score < this.bestScore[s] && score < pruningLimit) {
                this.bestScore[s] = score;
                curArr[s] = arr;
                curScore[s] = score;
                curWalkPen[s] = curTripWalkPen;
                curModePen[s] = modePen;
                curFromMode[s] = pMode;
                curParent[s] = {
                  isWalk: false,
                  fromStopIdx: curBoardStop,
                  toStopIdx: s,
                  patIdx: p,
                  tripIdx: curTrip,
                  kBoard: curBoardK,
                  kAlight: k,
                  depSec: curBoardDep,
                  arrSec: arr,
                  distM: 0,
                  prevRound: r - 1,
                };
                if (this.nextMarked[s] === 0) {
                  this.nextMarked[s] = 1;
                  this.markedList[nextMarkedCount++] = s;
                }
                this.roundTransitArr[s] = arr;
                this.roundTransitWalkPen[s] = curTripWalkPen;
                this.roundTransitModePen[s] = modePen;
                if (this.roundTransitImprovedStamp[s] !== tStamp) {
                  this.roundTransitImprovedStamp[s] = tStamp;
                  transitImproved.push(s);
                }

                if (targetEgress !== undefined) {
                  const eWalk = walkSecFromDistM(targetEgress);
                  const totalSc = score + eWalk * pass.walkPenaltyMult;
                  if (totalSc < bestTargetScore) {
                    bestTargetScore = totalSc;
                  }
                }
              }
            }
          }

          // 2. Can we board an earlier trip at stop s from round r-1?
          const pArr = prevArr[s];
          if (pArr < INF && k < nStops - 1) {
            // Avoid re-boarding the same route immediately (including across a short walk transfer)
            let samePrevRoute = false;
            if (r > 1) {
              let prevStep = this.roundParent[r - 1][s];
              if (prevStep && prevStep.isWalk) {
                prevStep = this.roundParent[prevStep.prevRound][prevStep.fromStopIdx];
              }
              if (prevStep && !prevStep.isWalk) {
                const prevPat = this.patterns[prevStep.patIdx];
                if (
                  prevPat.mode === pMode &&
                  (prevPat.routeId === pat.routeId || prevPat.routeName === pat.routeName)
                ) {
                  samePrevRoute = true;
                }
              }
            }
            if (samePrevRoute) continue;
            const fromM = prevFromMode[s];
            const buffer = r === 1 ? 0 : sameStopTransferBuffer(fromM, pMode);
            const minDep = pArr + buffer;
            if (minDep > starts[starts.length - 1] + depOff[k]) continue;
            if (curTrip < 0 || minDep < starts[curTrip] + depOff[k]) {
              const tIdx = lowerBoundDep(starts, depOff[k], minDep);
              if (tIdx < starts.length) {
                const dep = starts[tIdx] + depOff[k];
                if (dep <= maxAllowedArrSec) {
                  const wp = prevWalkPen[s];
                  const mp = prevModePen[s];
                  const shouldBoard =
                    curTrip < 0 ||
                    tIdx < curTrip ||
                    (tIdx === curTrip && wp + mp < curTripWalkPen + curTripModePen);
                  if (shouldBoard) {
                    curTrip = tIdx;
                    curBoardK = k;
                    curBoardStop = s;
                    curBoardDep = dep;
                    curTripWalkPen = wp;
                    curTripModePen = mp;
                  }
                }
              }
            }
          }
        }
      }

      // Relax walking footpaths ONLY from stops improved by transit in this round.
      // Read from roundTransitArr/roundTransitWalkPen snapshot and never overwrite
      // a stop reached by transit in the same round so parent backtracking is cycle-free.
      if (r < MAX_ROUNDS) {
        for (let i = 0; i < transitImproved.length; i++) {
          const u = transitImproved[i];
          const uArr = this.roundTransitArr[u];
          const uWalkPen = this.roundTransitWalkPen[u];
          const uModePen = this.roundTransitModePen[u];
          if (uArr >= INF) continue;
          const adj = this.transfers[u];
          if (!adj || adj.length === 0) continue;

          for (let j = 0; j < adj.length; j += 3) {
            const v = adj[j];
            if (v === u) continue;
            if (this.roundTransitImprovedStamp[v] === tStamp) continue;
            const rawWalkSec = adj[j + 1];
            const walkDistM = adj[j + 2];
            if (pass.name === 'least_walking' && walkDistM > 320) continue;

            const vMode = this.stopMode[v];
            if ((vMode === 0 && !pass.allowBus) || (vMode === 1 && !pass.allowMetro) || (vMode === 2 && !pass.allowMmts)) {
              continue;
            }

            const physWalkSec = walkSecFromDistM(walkDistM);
            const extraBuf = Math.max(0, rawWalkSec - physWalkSec);
            const effectiveArr = uArr + Math.max(rawWalkSec, physWalkSec + Math.min(extraBuf, 150));
            if (effectiveArr > maxAllowedArrSec) continue;

            const newWalkPen = uWalkPen + physWalkSec * (pass.walkPenaltyMult - 1.0);
            const transferPenalty = (r - 1) * pass.transferPenaltySec;
            const score = effectiveArr + newWalkPen + uModePen + transferPenalty;

            if (score < this.bestScore[v] && score < bestTargetScore + pass.transferPenaltySec + 600) {
              this.bestScore[v] = score;
              curArr[v] = effectiveArr;
              curScore[v] = score;
              curWalkPen[v] = newWalkPen;
              curModePen[v] = uModePen;
              curFromMode[v] = -1; // arrival via walk already includes transfer buffer
              curParent[v] = {
                isWalk: true,
                fromStopIdx: u,
                toStopIdx: v,
                patIdx: -1,
                tripIdx: -1,
                kBoard: -1,
                kAlight: -1,
                depSec: uArr,
                arrSec: uArr + physWalkSec,
                distM: walkDistM,
                prevRound: r,
              };
              if (this.nextMarked[v] === 0) {
                this.nextMarked[v] = 1;
                this.markedList[nextMarkedCount++] = v;
              }
            }
          }
        }
      }

      // Copy nextMarked into marked
      for (let i = 0; i < nextMarkedCount; i++) {
        this.marked[this.markedList[i]] = 1;
      }
      markedCount = nextMarkedCount;
    }

    // Reconstruct best candidate per round (naturally surfaces 0-change direct options alongside fastest!)
    const candidates: CandidatePath[] = [];
    for (let r = 1; r <= MAX_ROUNDS; r++) {
      const rArr = this.roundArr[r];
      const rWalkPen = this.roundWalkPen[r];
      let bestT = -1;
      let bestTScore = INF;

      for (const target of targets) {
        const s = target.stopIdx;
        const a = rArr[s];
        if (a >= INF) continue;
        // Skip targets only reached by walk transfer from another stop in the same round
        const parent = this.roundParent[r][s];
        if (!parent || parent.isWalk) continue;
        const eWalkSec = walkSecFromDistM(target.distM);
        const sc = a + eWalkSec * pass.walkPenaltyMult + rWalkPen[s];
        if (sc < bestTScore) {
          bestTScore = sc;
          bestT = s;
        }
      }

      if (bestT < 0) continue;

      const built = this.reconstructCandidate(
        pass.name,
        r,
        bestT,
        seedDistMap,
        targetMap,
      );
      if (built) {
        candidates.push(built);
      }
    }

    return candidates;
  }

  private reconstructCandidate(
    passName: string,
    finalRound: number,
    targetStopIdx: number,
    seedDistMap: Map<number, number>,
    targetMap: Map<number, number>,
  ): CandidatePath | null {
    const stepsRev: ParentStep[] = [];
    let curRound = finalRound;
    let curStop = targetStopIdx;
    let guard = 0;

    while (curRound > 0 && guard < 16) {
      guard++;
      const step = this.roundParent[curRound][curStop];
      if (!step) return null;
      stepsRev.push(step);
      curStop = step.fromStopIdx;
      curRound = step.prevRound;
    }

    if (stepsRev.length === 0) return null;
    stepsRev.reverse();

    const accessStopIdx = stepsRev[0].fromStopIdx;
    const accessDistM = seedDistMap.get(accessStopIdx) ?? 0;
    const accessWalkSec = accessDistM > 25 ? walkSecFromDistM(accessDistM) : 0;

    const egressDistM = targetMap.get(targetStopIdx) ?? 0;
    const egressWalkSec = egressDistM > 25 ? walkSecFromDistM(egressDistM) : 0;

    const firstTransit = stepsRev[0];
    const lastTransit = stepsRev[stepsRev.length - 1];

    // Strict timetable & realism checks
    let prevTransitPat: RoutingPattern | null = null;
    let transitCount = 0;
    for (let i = 0; i < stepsRev.length; i++) {
      const curr = stepsRev[i];
      if (!curr.isWalk) {
        transitCount++;
        const pat = this.patterns[curr.patIdx];
        if (
          prevTransitPat &&
          prevTransitPat.mode === pat.mode &&
          (prevTransitPat.routeId === pat.routeId || prevTransitPat.routeName === pat.routeName)
        ) {
          return null;
        }
        prevTransitPat = pat;
      }
      if (i > 0) {
        const prev = stepsRev[i - 1];
        if (curr.isWalk) {
          if (curr.depSec < prev.arrSec) return null;
        } else if (prev.isWalk) {
          if (curr.depSec < prev.arrSec) return null;
        } else {
          const pm = this.patterns[prev.patIdx].mode;
          const cm = this.patterns[curr.patIdx].mode;
          const buf = sameStopTransferBuffer(pm, cm);
          if (curr.depSec < prev.arrSec + buf) return null;
        }
      }
    }
    if (transitCount >= 2) {
      const minBusHopM = transitCount >= 3 ? 600 : 250;
      for (const curr of stepsRev) {
        if (curr.isWalk) continue;
        const pat = this.patterns[curr.patIdx];
        if (pat.mode === 0) {
          const d = haversineM(
            this.stopLng[curr.fromStopIdx],
            this.stopLat[curr.fromStopIdx],
            this.stopLng[curr.toStopIdx],
            this.stopLat[curr.toStopIdx],
          );
          if (d < minBusHopM) return null;
        }
      }
    }

    const depSec = firstTransit.depSec - accessWalkSec;
    const arrSec = lastTransit.arrSec + egressWalkSec;
    const totalDurationSec = Math.max(60, arrSec - depSec);

    let walkMeters = accessDistM > 25 ? accessDistM : 0;
    let walkDurationSec = accessWalkSec;
    if (egressDistM > 25) {
      walkMeters += egressDistM;
      walkDurationSec += egressWalkSec;
    }

    let transitLegs = 0;
    let usesMmts2019 = false;
    const sigParts: string[] = [];

    for (const s of stepsRev) {
      if (s.isWalk) {
        walkMeters += s.distM;
        walkDurationSec += Math.max(0, s.arrSec - s.depSec);
      } else {
        transitLegs++;
        const pat = this.patterns[s.patIdx];
        if (pat.mode === 2) usesMmts2019 = true;
        sigParts.push(`${modeCodeToName(pat.mode)}:${pat.routeId || pat.routeName}`);
      }
    }

    const transfers = Math.max(0, transitLegs - 1);

    return {
      passName,
      roundsUsed: finalRound,
      accessStopIdx,
      accessDistM: accessDistM > 25 ? accessDistM : 0,
      accessWalkSec,
      egressStopIdx: targetStopIdx,
      egressDistM: egressDistM > 25 ? egressDistM : 0,
      egressWalkSec,
      steps: stepsRev,
      depSec,
      arrSec,
      totalDurationSec,
      walkMeters: Math.round(walkMeters),
      walkDurationSec: Math.round(walkDurationSec),
      transfers,
      signature: sigParts.join('>'),
      usesMmts2019,
    };
  }

  private sliceShapeCoords(
    shape: ShapeLine | undefined,
    fromLng: number,
    fromLat: number,
    toLng: number,
    toLat: number,
  ): Array<[number, number]> {
    if (!shape || shape.coords.length < 2) {
      return [
        [fromLng, fromLat],
        [toLng, toLat],
      ];
    }

    const coords = shape.coords;
    let iFrom = 0;
    let dFrom = Infinity;
    let iTo = 0;
    let dTo = Infinity;

    for (let i = 0; i < coords.length; i++) {
      const c = coords[i];
      const df = (c[0] - fromLng) * (c[0] - fromLng) + (c[1] - fromLat) * (c[1] - fromLat);
      if (df < dFrom) {
        dFrom = df;
        iFrom = i;
      }
      const dt = (c[0] - toLng) * (c[0] - toLng) + (c[1] - toLat) * (c[1] - toLat);
      if (dt < dTo) {
        dTo = dt;
        iTo = i;
      }
    }

    const sliced: Array<[number, number]> = [[fromLng, fromLat]];
    if (iFrom <= iTo) {
      for (let i = iFrom; i <= iTo; i++) {
        sliced.push(coords[i]);
      }
    } else {
      for (let i = iFrom; i >= iTo; i--) {
        sliced.push(coords[i]);
      }
    }
    sliced.push([toLng, toLat]);
    return this.dedupeCoords(sliced);
  }

  private findMetroShape(pat: RoutingPattern, fromLng: number, fromLat: number, toLng: number, toLat: number): ShapeLine | undefined {
    if (pat.shapeId) {
      const exact = this.metroShapes.get(pat.shapeId);
      if (exact) return exact;
    }
    const candidates = this.metroShapesByRoute.get(pat.routeId);
    if (!candidates || candidates.length === 0) return undefined;
    if (candidates.length === 1) return candidates[0];

    // Pick shape where nearest(from) <= nearest(to) and total snap error is smallest
    let bestShape = candidates[0];
    let bestScore = Infinity;
    for (const sh of candidates) {
      let iFrom = 0;
      let dFrom = Infinity;
      let iTo = 0;
      let dTo = Infinity;
      for (let i = 0; i < sh.coords.length; i++) {
        const c = sh.coords[i];
        const df = (c[0] - fromLng) * (c[0] - fromLng) + (c[1] - fromLat) * (c[1] - fromLat);
        if (df < dFrom) {
          dFrom = df;
          iFrom = i;
        }
        const dt = (c[0] - toLng) * (c[0] - toLng) + (c[1] - toLat) * (c[1] - toLat);
        if (dt < dTo) {
          dTo = dt;
          iTo = i;
        }
      }
      const orderPenalty = iFrom <= iTo ? 0 : 1;
      const sc = orderPenalty + dFrom + dTo;
      if (sc < bestScore) {
        bestScore = sc;
        bestShape = sh;
      }
    }
    return bestShape;
  }

  private buildBusCoords(stopIdxs: number[], kBoard: number, kAlight: number): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    for (let k = kBoard; k < kAlight; k++) {
      const s1 = stopIdxs[k];
      const s2 = stopIdxs[k + 1];
      const lng1 = this.stopLng[s1];
      const lat1 = this.stopLat[s1];
      const lng2 = this.stopLng[s2];
      const lat2 = this.stopLat[s2];

      const seg = this.roadAStar
        ? this.roadAStar.routeSegment(lng1, lat1, lng2, lat2)
        : [
            [lng1, lat1] as [number, number],
            [lng2, lat2] as [number, number],
          ];

      for (let i = 0; i < seg.length; i++) {
        out.push(seg[i]);
      }
    }
    return this.dedupeCoords(out);
  }

  private dedupeCoords(coords: Array<[number, number]>): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    for (const c of coords) {
      if (out.length === 0) {
        out.push([c[0], c[1]]);
        continue;
      }
      const prev = out[out.length - 1];
      if (Math.abs(prev[0] - c[0]) > 1e-6 || Math.abs(prev[1] - c[1]) > 1e-6) {
        out.push([c[0], c[1]]);
      }
    }
    if (out.length === 1) {
      out.push([out[0][0], out[0][1]]);
    }
    return out;
  }

  private makeStopRef(stopIdx: number): RouteStopRef {
    return {
      id: this.stopId[stopIdx],
      name: this.stopName[stopIdx],
      nameTe: this.stopNameTe[stopIdx] || undefined,
      lng: this.stopLng[stopIdx],
      lat: this.stopLat[stopIdx],
      mode: modeCodeToName(this.stopMode[stopIdx] as 0 | 1 | 2),
    };
  }

  private lookupMetroFare(fromId: string, toId: string): number | undefined {
    const row = this.metroFares[fromId];
    if (row && typeof row[toId] === 'number' && Number.isFinite(row[toId])) {
      return row[toId];
    }
    const revRow = this.metroFares[toId];
    if (revRow && typeof revRow[fromId] === 'number' && Number.isFinite(revRow[fromId])) {
      return revRow[fromId];
    }
    return undefined;
  }

  private materializeOption(
    cand: CandidatePath,
    from: RouteEndpoint,
    to: RouteEndpoint,
    tag: string,
    id: string,
  ): RouteOption {
    const legs: RouteLeg[] = [];

    // Access walk
    if (cand.accessWalkSec > 0 && cand.accessDistM > 25) {
      const stopRef = this.makeStopRef(cand.accessStopIdx);
      legs.push({
        mode: 'walk',
        lineColor: '#6B7280',
        from: {
          id: 'origin',
          name: from.label,
          nameTe: from.nameTe,
          lng: from.lng,
          lat: from.lat,
          mode: stopRef.mode,
        },
        to: stopRef,
        depSec: cand.depSec,
        arrSec: cand.depSec + cand.accessWalkSec,
        durationSec: cand.accessWalkSec,
        distanceM: Math.round(cand.accessDistM),
        coords: [
          [from.lng, from.lat],
          [stopRef.lng, stopRef.lat],
        ],
        source: 'walk',
        sourceText: `Walk · ${Math.max(1, Math.round(cand.accessWalkSec / 60))} min`,
      });
    }

    // Transit & transfer walk steps
    for (const step of cand.steps) {
      if (step.isWalk) {
        const uRef = this.makeStopRef(step.fromStopIdx);
        const vRef = this.makeStopRef(step.toStopIdx);
        const dur = Math.max(30, step.arrSec - step.depSec);
        legs.push({
          mode: 'walk',
          lineColor: '#6B7280',
          from: uRef,
          to: vRef,
          depSec: step.depSec,
          arrSec: step.arrSec,
          durationSec: dur,
          distanceM: Math.round(step.distM),
          coords: [
            [uRef.lng, uRef.lat],
            [vRef.lng, vRef.lat],
          ],
          source: 'walk',
          sourceText: `Walk · ${Math.max(1, Math.round(dur / 60))} min`,
        });
        continue;
      }

      const pat = this.patterns[step.patIdx];
      const modeName: RouteMode = modeCodeToName(pat.mode);
      const fromRef = this.makeStopRef(step.fromStopIdx);
      const toRef = this.makeStopRef(step.toStopIdx);

      const interStops: Array<{ name: string; lng: number; lat: number }> = [];
      for (let k = step.kBoard; k <= step.kAlight; k++) {
        const s = pat.stopIdxs[k];
        interStops.push({
          name: this.stopName[s],
          lng: this.stopLng[s],
          lat: this.stopLat[s],
        });
      }

      let coords: Array<[number, number]>;
      let source: RouteLeg['source'];
      let sourceText: string;

      if (pat.mode === 1) {
        const shape = this.findMetroShape(pat, fromRef.lng, fromRef.lat, toRef.lng, toRef.lat);
        coords = this.sliceShapeCoords(shape, fromRef.lng, fromRef.lat, toRef.lng, toRef.lat);
        source = 'metro-timetable';
        sourceText = 'Timetable · HMR';
      } else if (pat.mode === 2) {
        const shape = pat.shapeId ? this.mmtsShapes.get(pat.shapeId) : undefined;
        coords = this.sliceShapeCoords(shape, fromRef.lng, fromRef.lat, toRef.lng, toRef.lat);
        source = 'mmts-2019';
        sourceText = '2019 timetable · MMTS';
      } else {
        coords = this.buildBusCoords(pat.stopIdxs, step.kBoard, step.kAlight);
        source = 'bus-timetable';
        sourceText = 'Timetable · Open Data Telangana';
      }

      let distM = 0;
      for (let i = 1; i < coords.length; i++) {
        distM += haversineM(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
      }

      legs.push({
        mode: modeName,
        tripId: pat.tripIds[step.tripIdx] || undefined,
        routeId: pat.routeId,
        routeName: pat.routeName,
        lineColor: pat.lineColor,
        headsign: pat.headsign || undefined,
        from: fromRef,
        to: toRef,
        depSec: step.depSec,
        arrSec: step.arrSec,
        durationSec: Math.max(30, step.arrSec - step.depSec),
        distanceM: Math.round(distM),
        stopCount: Math.max(1, step.kAlight - step.kBoard),
        coords,
        stops: interStops,
        source,
        sourceText,
      });
    }

    // Egress walk
    if (cand.egressWalkSec > 0 && cand.egressDistM > 25) {
      const stopRef = this.makeStopRef(cand.egressStopIdx);
      const lastArr = legs.length > 0 ? legs[legs.length - 1].arrSec : cand.arrSec - cand.egressWalkSec;
      legs.push({
        mode: 'walk',
        lineColor: '#6B7280',
        from: stopRef,
        to: {
          id: 'dest',
          name: to.label,
          nameTe: to.nameTe,
          lng: to.lng,
          lat: to.lat,
          mode: stopRef.mode,
        },
        depSec: lastArr,
        arrSec: lastArr + cand.egressWalkSec,
        durationSec: cand.egressWalkSec,
        distanceM: Math.round(cand.egressDistM),
        coords: [
          [stopRef.lng, stopRef.lat],
          [to.lng, to.lat],
        ],
        source: 'walk',
        sourceText: `Walk · ${Math.max(1, Math.round(cand.egressWalkSec / 60))} min`,
      });
    }

    // Official Metro INR fares: group contiguous Metro legs (paid-zone origin->destination fare)
    const transitLegs = legs.filter((l) => l.mode !== 'walk');
    const allMetro = transitLegs.length > 0 && transitLegs.every((l) => l.mode === 'metro');
    let metroFareTotal = 0;
    let hasAllMetroFares = true;
    let anyMetro = false;

    for (let i = 0; i < transitLegs.length; i++) {
      if (transitLegs[i].mode !== 'metro') continue;
      anyMetro = true;
      let j = i;
      while (j + 1 < transitLegs.length && transitLegs[j + 1].mode === 'metro') {
        j++;
      }
      const f = this.lookupMetroFare(transitLegs[i].from.id, transitLegs[j].to.id);
      if (typeof f === 'number') {
        metroFareTotal += f;
        transitLegs[j].fareInr = f;
      } else {
        hasAllMetroFares = false;
      }
      i = j;
    }

    const fareInr = allMetro && hasAllMetroFares && metroFareTotal > 0 ? metroFareTotal : undefined;
    const metroFareInr = !allMetro && anyMetro && metroFareTotal > 0 ? metroFareTotal : undefined;

    const depText = formatHHMM(cand.depSec);
    const arrText = formatHHMM(cand.arrSec);
    const routeChain = transitLegs
      .map((l) => (l.mode === 'bus' ? `Bus ${l.routeName}` : l.routeName || l.mode.toUpperCase()))
      .join(' → ');
    const farePart = fareInr !== undefined ? ` · ₹${fareInr}` : metroFareInr !== undefined ? ` · Metro ₹${metroFareInr}` : '';
    const changePart = cand.transfers === 0 ? 'direct' : cand.transfers === 1 ? '1 change' : `${cand.transfers} changes`;
    const summary = `${routeChain} (${changePart}) · ${formatDurationShort(cand.totalDurationSec)}${farePart}`;

    return {
      id,
      tag,
      depSec: cand.depSec,
      arrSec: cand.arrSec,
      depText,
      arrText,
      totalDurationSec: cand.totalDurationSec,
      walkMeters: cand.walkMeters,
      walkDurationSec: cand.walkDurationSec,
      transfers: cand.transfers,
      fareInr,
      metroFareInr,
      usesMmts2019: cand.usesMmts2019,
      legs,
      summary,
    };
  }

  private buildDirectWalkOption(
    from: RouteEndpoint,
    to: RouteEndpoint,
    distM: number,
    departSec: number,
  ): RouteOption {
    const durSec = Math.max(60, walkSecFromDistM(distM));
    const arrSec = departSec + durSec;
    return {
      id: 'walk-direct',
      tag: 'Walk',
      depSec: departSec,
      arrSec,
      depText: formatHHMM(departSec),
      arrText: formatHHMM(arrSec),
      totalDurationSec: durSec,
      walkMeters: Math.round(distM),
      walkDurationSec: durSec,
      transfers: 0,
      usesMmts2019: false,
      legs: [
        {
          mode: 'walk',
          lineColor: '#6B7280',
          from: { id: 'origin', name: from.label, nameTe: from.nameTe, lng: from.lng, lat: from.lat, mode: 'bus' },
          to: { id: 'dest', name: to.label, nameTe: to.nameTe, lng: to.lng, lat: to.lat, mode: 'bus' },
          depSec: departSec,
          arrSec,
          durationSec: durSec,
          distanceM: Math.round(distM),
          coords: [
            [from.lng, from.lat],
            [to.lng, to.lat],
          ],
          source: 'walk',
          sourceText: `Walk · ${Math.max(1, Math.round(durSec / 60))} min`,
        },
      ],
      summary: `Walk direct · ${formatDurationShort(durSec)} (${Math.round(distM)} m)`,
    };
  }

  private hasModeNear(ep: RouteEndpoint, radiusM: number, modeCode: 0 | 1 | 2): boolean {
    if (ep.stopIndices) {
      for (const sIdx of ep.stopIndices) {
        if (sIdx >= 0 && sIdx < this.stopCount && this.stopMode[sIdx] === modeCode) {
          return true;
        }
      }
    }
    const allowBus = modeCode === 0;
    const allowMetro = modeCode === 1;
    const allowMmts = modeCode === 2;
    const hits = this.findNearbyStops(ep.lng, ep.lat, radiusM, 0, 0, allowBus, allowMetro, allowMmts);
    return hits.length > 0;
  }

  private collectCandidatesForDepartAt(
    from: RouteEndpoint,
    to: RouteEndpoint,
    departSec: number,
    dayOfWeek: number,
  ): CandidatePath[] {
    const all: CandidatePath[] = [];

    // 1. Run unrestricted fastest pass first; early-exit if disconnected
    const fastestPass: PassConfig = {
      name: 'fastest',
      accessWalkM: 900,
      egressWalkM: 900,
      transferPenaltySec: 0,
      walkPenaltyMult: 1.0,
      allowBus: true,
      allowMetro: true,
      allowMmts: true,
    };
    const fastRes = this.runRaptorPass(from, to, departSec, dayOfWeek, fastestPass);
    if (fastRes.length === 0) return all;
    for (const c of fastRes) all.push(c);

    // 2. Diversity passes (only run rail passes when rail is actually reachable)
    const passes: PassConfig[] = [
      {
        name: 'fewest_changes',
        accessWalkM: 900,
        egressWalkM: 900,
        transferPenaltySec: 540,
        walkPenaltyMult: 1.0,
        allowBus: true,
        allowMetro: true,
        allowMmts: true,
      },
      {
        name: 'least_walking',
        accessWalkM: 420,
        egressWalkM: 420,
        transferPenaltySec: 300,
        walkPenaltyMult: 2.8,
        allowBus: true,
        allowMetro: true,
        allowMmts: true,
      },
    ];

    const fromHasRail = this.hasModeNear(from, 1200, 1) || this.hasModeNear(from, 1200, 2);
    const toHasRail = this.hasModeNear(to, 1200, 1) || this.hasModeNear(to, 1200, 2);
    if (fromHasRail && toHasRail) {
      passes.push({
        name: 'rail_only',
        accessWalkM: 1100,
        egressWalkM: 1100,
        transferPenaltySec: 120,
        walkPenaltyMult: 1.0,
        allowBus: false,
        allowMetro: true,
        allowMmts: true,
      });
    }

    const metroMajority = (c: CandidatePath) => {
      let metroSec = 0;
      let transitSec = 0;
      for (const s of c.steps) {
        if (s.isWalk) continue;
        const dur = Math.max(0, s.arrSec - s.depSec);
        transitSec += dur;
        if (this.patterns[s.patIdx].mode === 1) metroSec += dur;
      }
      return transitSec > 0 && metroSec >= transitSec * 0.4;
    };
    const nearMetro = this.hasModeNear(from, 1400, 1) || this.hasModeNear(to, 1400, 1);
    if (nearMetro && !fastRes.some(metroMajority)) {
      passes.push({
        name: 'metro_feeder',
        accessWalkM: 1000,
        egressWalkM: 1000,
        transferPenaltySec: 45,
        walkPenaltyMult: 1.0,
        busTimeMult: 2.35,
        busBasePenaltySec: 600,
        allowBus: true,
        allowMetro: true,
        allowMmts: true,
      });
    }

    for (const p of passes) {
      const res = this.runRaptorPass(from, to, departSec, dayOfWeek, p);
      for (const c of res) all.push(c);
    }

    // Add a bus-only diversity pass only when no bus-only option surfaced yet
    const hasBusOnly = all.some((c) => c.steps.every((s) => s.isWalk || this.patterns[s.patIdx].mode === 0));
    if (!hasBusOnly) {
      const busPass: PassConfig = {
        name: 'bus_only',
        accessWalkM: 850,
        egressWalkM: 850,
        transferPenaltySec: 180,
        walkPenaltyMult: 1.0,
        allowBus: true,
        allowMetro: false,
        allowMmts: false,
      };
      const busRes = this.runRaptorPass(from, to, departSec, dayOfWeek, busPass);
      for (const c of busRes) all.push(c);
    }

    return all;
  }

  private pruneAndTagCandidates(
    candidates: CandidatePath[],
    preference: RoutePreference,
    isArriveBy: boolean,
    from: RouteEndpoint,
    to: RouteEndpoint,
  ): RouteOption[] {
    if (candidates.length === 0) return [];

    // 1. Deduplicate by mode+route signature keeping best per signature
    const bySig = new Map<string, CandidatePath>();
    for (const c of candidates) {
      const existing = bySig.get(c.signature);
      if (!existing) {
        bySig.set(c.signature, c);
        continue;
      }
      const better = isArriveBy
        ? c.depSec > existing.depSec || (c.depSec === existing.depSec && c.totalDurationSec < existing.totalDurationSec)
        : c.arrSec < existing.arrSec || (c.arrSec === existing.arrSec && c.totalDurationSec < existing.totalDurationSec);
      if (better) {
        bySig.set(c.signature, c);
      }
    }

    const deduped = Array.from(bySig.values());

    // 2. Strict Pareto dominance pruning
    const pareto: CandidatePath[] = [];
    for (let i = 0; i < deduped.length; i++) {
      const b = deduped[i];
      let dominated = false;
      for (let j = 0; j < deduped.length; j++) {
        if (i === j) continue;
        const a = deduped[j];
        if (isArriveBy) {
          const notWorse =
            a.depSec >= b.depSec &&
            a.totalDurationSec <= b.totalDurationSec &&
            a.transfers <= b.transfers &&
            a.walkMeters <= b.walkMeters + 40;
          const strictlyBetter =
            a.depSec > b.depSec ||
            a.totalDurationSec < b.totalDurationSec ||
            a.transfers < b.transfers ||
            a.walkMeters + 40 < b.walkMeters;
          if (notWorse && strictlyBetter) {
            dominated = true;
            break;
          }
        } else {
          const notWorse =
            a.arrSec <= b.arrSec &&
            a.totalDurationSec <= b.totalDurationSec &&
            a.transfers <= b.transfers &&
            a.walkMeters <= b.walkMeters + 40;
          const strictlyBetter =
            a.arrSec < b.arrSec ||
            a.totalDurationSec < b.totalDurationSec ||
            a.transfers < b.transfers ||
            a.walkMeters + 40 < b.walkMeters;
          if (notWorse && strictlyBetter) {
            dominated = true;
            break;
          }
        }
      }
      if (!dominated) pareto.push(b);
    }

    // 3. Prune extreme duration outliers compared to fastest option
    const fastestDur = Math.min(...pareto.map((c) => c.totalDurationSec));
    const maxSaneDur = fastestDur * 1.9 + 900;
    const sane = pareto.filter((c) => c.totalDurationSec <= maxSaneDur);
    const pool = sane.length > 0 ? sane : pareto;

    // 4. Sort according to preference
    const comparePref = (a: CandidatePath, b: CandidatePath): number => {
      if (preference === 'fewest_changes') {
        if (a.transfers !== b.transfers) return a.transfers - b.transfers;
        if (a.totalDurationSec !== b.totalDurationSec) return a.totalDurationSec - b.totalDurationSec;
        return a.walkMeters - b.walkMeters;
      }
      if (preference === 'least_walking') {
        if (a.walkMeters !== b.walkMeters) return a.walkMeters - b.walkMeters;
        if (a.totalDurationSec !== b.totalDurationSec) return a.totalDurationSec - b.totalDurationSec;
        return a.transfers - b.transfers;
      }
      if (preference === 'fastest') {
        return isArriveBy
          ? b.depSec - a.depSec || a.totalDurationSec - b.totalDurationSec
          : a.arrSec - b.arrSec || a.totalDurationSec - b.totalDurationSec;
      }
      // balanced
      const scoreA = a.totalDurationSec + a.transfers * 220 + a.walkMeters * 0.4;
      const scoreB = b.totalDurationSec + b.transfers * 220 + b.walkMeters * 0.4;
      return scoreA - scoreB;
    };
    pool.sort(comparePref);

    // Pick up to 4 truly distinct options
    const picked: CandidatePath[] = pool.slice(0, 4);

    // Keep at least one reasonable Metro-majority (or Metro) option and rail option if available
    const usesMetro = (c: CandidatePath) =>
      c.steps.some((s) => !s.isWalk && this.patterns[s.patIdx].mode === 1);
    const isMetroMajority = (c: CandidatePath) => {
      let metroSec = 0;
      let transitSec = 0;
      for (const s of c.steps) {
        if (s.isWalk) continue;
        const dur = Math.max(0, s.arrSec - s.depSec);
        transitSec += dur;
        if (this.patterns[s.patIdx].mode === 1) metroSec += dur;
      }
      return transitSec > 0 && metroSec >= transitSec * 0.4;
    };
    const usesRail = (c: CandidatePath) =>
      c.steps.some((s) => !s.isWalk && (this.patterns[s.patIdx].mode === 1 || this.patterns[s.patIdx].mode === 2));
    const maxMetroDur = Math.min(fastestDur * 1.45 + 900, fastestDur + 1500);
    const maxRailDur = Math.min(fastestDur * 1.5 + 900, fastestDur + 1800);
    if (!picked.some(isMetroMajority)) {
      const bestMetroCand =
        deduped.filter((c) => isMetroMajority(c) && c.totalDurationSec <= maxMetroDur).sort(comparePref)[0] ??
        (picked.some(usesMetro)
          ? undefined
          : deduped.filter((c) => usesMetro(c) && c.totalDurationSec <= maxRailDur).sort(comparePref)[0]);
      if (bestMetroCand && !picked.some((x) => x.signature === bestMetroCand.signature)) {
        if (picked.length < 4) {
          picked.push(bestMetroCand);
        } else if (picked.length > 1) {
          // Prefer replacing the last bus-only option (keep option 0 and any MMTS option if possible)
          let replaceIdx = picked.length - 1;
          for (let idx = picked.length - 1; idx >= 1; idx--) {
            if (!usesRail(picked[idx])) {
              replaceIdx = idx;
              break;
            }
          }
          picked[replaceIdx] = bestMetroCand;
        }
      }
    }
    if (!picked.some(usesRail)) {
      const railCand =
        pool.filter((c) => usesRail(c) && c.totalDurationSec <= maxRailDur).sort(comparePref)[0] ??
        deduped.filter((c) => usesRail(c) && c.totalDurationSec <= maxRailDur).sort(comparePref)[0];
      if (railCand) {
        if (picked.length < 4) {
          picked.push(railCand);
        } else if (picked.length > 1) {
          picked[picked.length - 1] = railCand;
        }
      }
    }

    // Compute honest tags (never emit generic "Option N")
    const minArr = Math.min(...picked.map((c) => c.arrSec));
    const minDur = Math.min(...picked.map((c) => c.totalDurationSec));
    const minTransfers = Math.min(...picked.map((c) => c.transfers));
    const minWalk = Math.min(...picked.map((c) => c.walkMeters));
    const usedTags = new Set<string>();
    const first = picked[0];

    const describeDiff = (c: CandidatePath): string => {
      const hasMetro = c.steps.some((s) => !s.isWalk && this.patterns[s.patIdx].mode === 1);
      const hasBus = c.steps.some((s) => !s.isWalk && this.patterns[s.patIdx].mode === 0);
      const hasMmts = c.usesMmts2019;
      const modeCandidates: string[] = [];
      if (hasMetro && !hasBus && !hasMmts) modeCandidates.push('Metro only');
      if (hasMetro && hasMmts && hasBus) modeCandidates.push('Metro + MMTS + bus');
      if (hasMetro && hasMmts) modeCandidates.push('Metro + MMTS');
      if (hasMetro && hasBus) modeCandidates.push('Metro + bus');
      if (hasMmts && hasBus) modeCandidates.push('MMTS + bus');
      if (hasMmts) modeCandidates.push('Via MMTS');
      if (hasMetro) modeCandidates.push('Via Metro');
      if (!hasMetro && !hasMmts && hasBus) modeCandidates.push('Bus only');
      if (c.totalDurationSec < first.totalDurationSec) modeCandidates.push('Shorter trip');
      if (c.walkMeters < first.walkMeters) modeCandidates.push('Less walking');
      if (c.transfers < first.transfers) modeCandidates.push('Fewer changes');
      if (c.depSec > first.depSec) modeCandidates.push('Later departure');
      if (c.depSec < first.depSec) modeCandidates.push('Earlier departure');
      modeCandidates.push('Alternative bus', 'Other route', 'Backup route');
      for (const label of modeCandidates) {
        if (!usedTags.has(label)) return label;
      }
      return 'Other route';
    };

    const options: RouteOption[] = [];
    for (let i = 0; i < picked.length; i++) {
      const c = picked[i];
      let tag = '';

      // When arriving by a deadline, Fastest must be the shortest trip shown.
      // When departing at a time, Fastest must be the earliest arrival shown.
      const isFastest = isArriveBy ? c.totalDurationSec === minDur : c.arrSec === minArr;

      if (i === 0 && preference === 'least_walking' && c.walkMeters === minWalk) {
        tag = 'Least walking';
      } else if (i === 0 && preference === 'fewest_changes' && c.transfers === minTransfers) {
        tag = c.transfers === 0 ? 'Direct' : 'Fewest changes';
      } else if (i === 0 && preference === 'fastest' && isFastest) {
        tag = 'Fastest';
      } else if (
        c.transfers === 0 &&
        !usedTags.has('Direct') &&
        (picked.length === 1 || !isFastest || picked.some((x) => x.transfers > 0))
      ) {
        tag = isFastest && preference === 'fastest' && !usedTags.has('Fastest') ? 'Fastest' : 'Direct';
      } else if (isFastest && !usedTags.has('Fastest')) {
        tag = 'Fastest';
      } else if (c.transfers === minTransfers && c.transfers === 0 && !usedTags.has('Direct')) {
        tag = 'Direct';
      } else if (c.transfers === minTransfers && !usedTags.has('Fewest changes')) {
        tag = 'Fewest changes';
      } else if (c.walkMeters === minWalk && !usedTags.has('Least walking')) {
        tag = 'Least walking';
      } else {
        tag = describeDiff(c);
      }

      usedTags.add(tag);
      options.push(this.materializeOption(c, from, to, tag, `opt-${i + 1}-${c.passName}`));
    }

    return options;
  }

  private findArriveByCandidates(
    from: RouteEndpoint,
    to: RouteEndpoint,
    arriveBySec: number,
    dayOfWeek: number,
    _preference: RoutePreference,
  ): CandidatePath[] {
    // Run fast probes backwards from requested arrival time
    const fastPass: PassConfig = {
      name: 'arrive_probe',
      accessWalkM: 900,
      egressWalkM: 900,
      transferPenaltySec: 120,
      walkPenaltyMult: 1.15,
      allowBus: true,
      allowMetro: true,
      allowMmts: true,
    };
    const offsets = [2400, 3900, 5400, 7200, 9600];
    const allValid: CandidatePath[] = [];
    let bestDepSec = -1;

    for (const off of offsets) {
      const departGuess = arriveBySec - off;
      if (departGuess < 0) continue;
      const cands = this.runRaptorPass(from, to, departGuess, dayOfWeek, fastPass);
      for (const c of cands) {
        if (c.arrSec <= arriveBySec) {
          allValid.push(c);
          if (c.depSec > bestDepSec) bestDepSec = c.depSec;
        }
      }
      if (bestDepSec > 0) break;
    }

    if (bestDepSec < 0) return [];

    // Refine with full multi-criteria passes near the latest valid departure
    const fullAnchor = Math.max(0, bestDepSec - 120);
    const refined = this.collectCandidatesForDepartAt(from, to, fullAnchor, dayOfWeek);
    for (const c of refined) {
      if (c.arrSec <= arriveBySec) {
        allValid.push(c);
      }
    }

    // Also probe slightly earlier departures for rail+feeder / low-walking / fewest-changes options
    const extraPasses: PassConfig[] = [
      {
        name: 'least_walking',
        accessWalkM: 420,
        egressWalkM: 420,
        transferPenaltySec: 300,
        walkPenaltyMult: 2.8,
        allowBus: true,
        allowMetro: true,
        allowMmts: true,
      },
      {
        name: 'metro_feeder',
        accessWalkM: 1000,
        egressWalkM: 1000,
        transferPenaltySec: 45,
        walkPenaltyMult: 1.0,
        busTimeMult: 2.35,
        busBasePenaltySec: 600,
        allowBus: true,
        allowMetro: true,
        allowMmts: true,
      },
    ];
    for (const backSec of [1200, 2400]) {
      const earlierAnchor = Math.max(0, bestDepSec - backSec);
      if (earlierAnchor === fullAnchor) continue;
      for (const p of extraPasses) {
        const res = this.runRaptorPass(from, to, earlierAnchor, dayOfWeek, p);
        for (const c of res) {
          if (c.arrSec <= arriveBySec) {
            allValid.push(c);
          }
        }
      }
    }

    return allValid;
  }

  findRoutes(params: {
    from: RouteEndpoint;
    to: RouteEndpoint;
    timeMode?: 'departAt' | 'arriveBy';
    requestedSec: number;
    dayOfWeek: number;
    preference?: RoutePreference;
  }): RouteResponse {
    const t0 = performance.now();
    this.ensureLoaded();

    const from = params.from;
    const to = params.to;
    const timeMode = params.timeMode ?? 'departAt';
    const requestedSec = Math.max(0, Math.min(86399, Math.round(params.requestedSec)));
    const dayOfWeek = ((params.dayOfWeek % 7) + 7) % 7;
    const preference: RoutePreference = params.preference ?? 'balanced';

    const directDistM = haversineM(from.lng, from.lat, to.lng, to.lat);
    if (directDistM <= SAME_PLACE_DIST_M) {
      return {
        ok: true,
        samePlace: true,
        message: 'Origin and destination are the same place.',
        from,
        to,
        timeMode,
        requestedSec,
        dayOfWeek,
        searchMs: Math.round((performance.now() - t0) * 10) / 10,
        options: [],
      };
    }

    let options: RouteOption[];
    if (timeMode === 'arriveBy') {
      const cands = this.findArriveByCandidates(from, to, requestedSec, dayOfWeek, preference);
      options = this.pruneAndTagCandidates(cands, preference, true, from, to);
    } else {
      const cands = this.collectCandidatesForDepartAt(from, to, requestedSec, dayOfWeek);
      options = this.pruneAndTagCandidates(cands, preference, false, from, to);
    }

    // Add direct walk option if short distance
    if (directDistM <= DIRECT_WALK_MAX_M) {
      const walkOpt = this.buildDirectWalkOption(from, to, directDistM, requestedSec);
      if (options.length === 0) {
        options = [walkOpt];
      } else if (options.length < 4 && directDistM <= 1100) {
        options.push(walkOpt);
      }
    }

    // Handle no-service-at-this-hour (e.g. 01:30 after last train/bus)
    if (options.length === 0) {
      const isNightHour = requestedSec < 6 * 3600 || requestedSec >= 21 * 3600;
      const searchTimes: Array<{ day: number; sec: number }> = [];
      if (isNightHour) {
        const probeDay = requestedSec < MORNING_START_SEC ? dayOfWeek : (dayOfWeek + 1) % 7;
        searchTimes.push({ day: probeDay, sec: MORNING_START_SEC });
        searchTimes.push({ day: probeDay, sec: MORNING_START_SEC + 1800 });
        searchTimes.push({ day: probeDay, sec: MORNING_START_SEC + 3600 });
      } else {
        // Daytime disconnected pair: run one lightweight fastest probe at 09:00 before returning no route
        const probePass: PassConfig = {
          name: 'day_probe',
          accessWalkM: 900,
          egressWalkM: 900,
          transferPenaltySec: 0,
          walkPenaltyMult: 1.0,
          allowBus: true,
          allowMetro: true,
          allowMmts: true,
        };
        const probeRes = this.runRaptorPass(from, to, 9 * 3600, dayOfWeek, probePass);
        if (probeRes.length > 0) {
          searchTimes.push({ day: dayOfWeek, sec: 9 * 3600 });
        }
      }

      let nextOptions: RouteOption[] = [];
      for (const st of searchTimes) {
        const nextCands = this.collectCandidatesForDepartAt(from, to, st.sec, st.day);
        nextOptions = this.pruneAndTagCandidates(nextCands, preference, false, from, to);
        if (nextOptions.length > 0) break;
      }

      if (nextOptions.length > 0) {
        const nextDep = Math.min(...nextOptions.map((o) => o.depSec));
        const nextDepText = formatHHMM(nextDep);
        return {
          ok: true,
          from,
          to,
          timeMode,
          requestedSec,
          dayOfWeek,
          searchMs: Math.round((performance.now() - t0) * 10) / 10,
          noServiceAtRequestedTime: true,
          nextDepartureSec: nextDep,
          nextDepartureText: nextDepText,
          message: `No services run at this hour. Next option leaves at ${nextDepText}.`,
          options: nextOptions,
        };
      }

      return {
        ok: true,
        from,
        to,
        timeMode,
        requestedSec,
        dayOfWeek,
        searchMs: Math.round((performance.now() - t0) * 10) / 10,
        message: 'No transit route found between these points.',
        options: [],
      };
    }

    // If the earliest option departs >= 90 min after requested departure (e.g. 01:30 -> 03:xx/04:xx),
    // honestly report no service at the requested hour alongside the next available options.
    if (timeMode === 'departAt' && options.length > 0) {
      const hasNonWalk = options.some((o) => o.legs.some((l) => l.mode !== 'walk'));
      const earliestDep = Math.min(...options.map((o) => o.depSec));
      if (hasNonWalk && earliestDep - requestedSec >= NO_SERVICE_WAIT_THRESHOLD_SEC) {
        const nextDepText = formatHHMM(earliestDep);
        return {
          ok: true,
          from,
          to,
          timeMode,
          requestedSec,
          dayOfWeek,
          searchMs: Math.round((performance.now() - t0) * 10) / 10,
          noServiceAtRequestedTime: true,
          nextDepartureSec: earliestDep,
          nextDepartureText: nextDepText,
          message: `No services run at this hour. Next option leaves at ${nextDepText}.`,
          options,
        };
      }
    }

    return {
      ok: true,
      from,
      to,
      timeMode,
      requestedSec,
      dayOfWeek,
      searchMs: Math.round((performance.now() - t0) * 10) / 10,
      options,
    };
  }
}
