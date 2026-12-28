import type { BusRoadGraph, SnapResult } from './busRoadGraph';
import type {
  BusFeedRecord,
  BusFeedResponse,
  BusMetaDataset,
  VehicleDetails,
  VehiclePose,
} from './types';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const M_PER_DEG_LAT = 110675.0;
const M_PER_DEG_LNG = 111319.49 * Math.cos(17.4 * DEG2RAD);

const COLOR_MOVING = '#FF5E14'; // vivid saffron-vermilion
const COLOR_STOPPED = '#C48155'; // warm sandstone-ochre

const SNAP_MAX_DIST_M = 180;
const JUMP_RESET_DIST_M = 2500;
const TINY_MOVE_DIST_M = 8;
const MICRO_STRAIGHT_DIST_M = 35;
const FALLBACK_STRAIGHT_DIST_M = 120;
const DEAD_RECKON_SEC = 22;
const MAX_DEAD_RECKON_SPEED_MPS = 16;
const MAX_DEAD_RECKON_DIST_M = 220;
const GLIDE_MIN_MS = 4000;
const GLIDE_MAX_MS = 18000;
const STALE_REPORT_AGE_SEC = 600;
const BUS_EVICT_AFTER_MS = 120_000;
const ASTAR_MAX_EXPANSIONS = 180;
const ASTAR_BUDGET_ON_FEED = 260;
const ASTAR_BUDGET_PER_FRAME = 60;

const STOP_CELL_DEG = 0.005; // ~550m spatial index for nearest city stop lookup
const NEAREST_STOP_MAX_M = 850;

const CARDINALS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const CARDINAL_BOUND = [
  'Northbound',
  'Northeast-bound',
  'Eastbound',
  'Southeast-bound',
  'Southbound',
  'Southwest-bound',
  'Westbound',
  'Northwest-bound',
];

interface BusState {
  id: string;
  record: BusFeedRecord;
  lastSnap: SnapResult | null;
  displayLng: number;
  displayLat: number;
  displayBearing: number;
  moving: boolean;
  color: string;

  // Current road polyline for smooth interpolation (flat [lng, lat, lng, lat, ...])
  pathCoords: number[];
  pathCumDist: number[];
  pathTotalLen: number;
  pathStartMs: number;
  pathDurationMs: number;

  // Timestamps
  lastReceivedMs: number;
  lastSeenFeedMs: number;

  // Queued road-snapped transition (drained incrementally for smooth 60 FPS)
  pendingTargetSnap: SnapResult | null;
  pendingTargetRecord: BusFeedRecord | null;
  pendingQueued: boolean;
}

export interface BusFeedStatus {
  ok: boolean;
  error: string | null;
  stale: boolean;
  feedTimestamp: number;
  lastFetchedAt: number;
  medianAgeSec: number;
  totalCount: number;
  movingCount: number;
}

function approxDistM(lng1: number, lat1: number, lng2: number, lat2: number): number {
  const dx = (lng2 - lng1) * M_PER_DEG_LNG;
  const dy = (lat2 - lat1) * M_PER_DEG_LAT;
  return Math.hypot(dx, dy);
}

function computeBearingDeg(lng1: number, lat1: number, lng2: number, lat2: number): number {
  const dx = (lng2 - lng1) * M_PER_DEG_LNG;
  const dy = (lat2 - lat1) * M_PER_DEG_LAT;
  if (Math.hypot(dx, dy) < 0.05) return NaN;
  return ((Math.atan2(dx, dy) * RAD2DEG) % 360 + 360) % 360;
}

function formatDirection(bearing: number, longName?: string): string {
  const norm = ((bearing % 360) + 360) % 360;
  const idx = Math.round(norm / 45) % 8;
  const cardinal = CARDINALS[idx];
  const roundedDeg = Math.round(norm);
  let dest = '';
  if (longName) {
    const parts = longName.split(/\s*(?:→|->|–|—|\s-\s|\sto\s)\s*/i);
    if (parts.length >= 2) {
      const candidate = parts[parts.length - 1].trim();
      if (candidate.length > 0 && candidate.length <= 42) {
        dest = candidate;
      }
    }
  }
  if (dest) {
    return `To ${dest} · ${cardinal} ${roundedDeg}°`;
  }
  return `${CARDINAL_BOUND[idx]} · Toward ${cardinal} ${roundedDeg}°`;
}

function buildCumDist(coords: number[], outCum: number[]): number {
  const n = coords.length >>> 1;
  outCum.length = n;
  if (n === 0) return 0;
  outCum[0] = 0;
  let total = 0;
  for (let i = 1; i < n; i++) {
    const dx = (coords[i * 2] - coords[(i - 1) * 2]) * M_PER_DEG_LNG;
    const dy = (coords[i * 2 + 1] - coords[(i - 1) * 2 + 1]) * M_PER_DEG_LAT;
    total += Math.hypot(dx, dy);
    outCum[i] = total;
  }
  return total;
}

function sampleStateAt(state: BusState, nowMs: number): void {
  const n = state.pathCoords.length >>> 1;
  if (n === 0) return;
  if (n === 1 || state.pathTotalLen < 0.1 || state.pathDurationMs <= 0) {
    state.displayLng = state.pathCoords[0];
    state.displayLat = state.pathCoords[1];
    return;
  }

  const elapsed = nowMs - state.pathStartMs;
  if (elapsed <= 0) {
    state.displayLng = state.pathCoords[0];
    state.displayLat = state.pathCoords[1];
    return;
  }

  const frac = elapsed >= state.pathDurationMs ? 1 : elapsed / state.pathDurationMs;
  const targetDist = frac * state.pathTotalLen;

  const cum = state.pathCumDist;
  let lo = 0;
  let hi = n - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid] <= targetDist) lo = mid;
    else hi = mid - 1;
  }

  const d0 = cum[lo];
  const d1 = cum[lo + 1];
  const segLen = d1 - d0;
  const t = segLen > 1e-4 ? (targetDist - d0) / segLen : 0;

  const lng0 = state.pathCoords[lo * 2];
  const lat0 = state.pathCoords[lo * 2 + 1];
  const lng1 = state.pathCoords[(lo + 1) * 2];
  const lat1 = state.pathCoords[(lo + 1) * 2 + 1];

  state.displayLng = lng0 + (lng1 - lng0) * t;
  state.displayLat = lat0 + (lat1 - lat0) * t;

  if (segLen > 0.2) {
    const b = computeBearingDeg(lng0, lat0, lng1, lat1);
    if (Number.isFinite(b)) {
      state.displayBearing = b;
    }
  }
}

export class BusSim {
  private graph: BusRoadGraph | null;
  private meta: BusMetaDataset | null;
  private readonly buses = new Map<string, BusState>();
  private readonly pendingQueue: BusState[] = [];
  private pendingHead = 0;

  // Feed status
  private feedOk = true;
  private feedError: string | null = null;
  private feedStale = false;
  private feedRecorded = false;
  private recordedAt: string | undefined;
  private feedTimestamp = 0;
  private lastFetchedAt = 0;
  private medianAgeSec = 0;
  private movingCount = 0;

  // Spatial grid for O(1) nearest city stop lookup
  private stopGrid = new Map<number, number[]>();

  // Pre-allocated pose pool for zero-GC 60 FPS updates
  private readonly posePool: VehiclePose[] = [];
  private readonly activePoses: VehiclePose[] = [];

  constructor(graph: BusRoadGraph | null = null, meta: BusMetaDataset | null = null) {
    this.graph = graph;
    this.meta = meta;
    if (meta) this.indexCityStops(meta);
  }

  setGraph(graph: BusRoadGraph | null): void {
    this.graph = graph;
  }

  setMeta(meta: BusMetaDataset | null): void {
    this.meta = meta;
    this.indexCityStops(meta);
  }

  private indexCityStops(meta: BusMetaDataset | null): void {
    this.stopGrid = new Map();
    if (!meta || !meta.cityStops) return;

    const stops = meta.cityStops;
    for (let i = 0; i < stops.length; i++) {
      const lat = stops[i][1];
      const lng = stops[i][2];
      const cx = Math.floor(lng / STOP_CELL_DEG);
      const cy = Math.floor(lat / STOP_CELL_DEG);
      const key = (cy + 100000) * 1000000 + (cx + 100000);
      let bucket = this.stopGrid.get(key);
      if (!bucket) {
        bucket = [];
        this.stopGrid.set(key, bucket);
      }
      bucket.push(i);
    }
  }

  private findNearestCityStop(lng: number, lat: number): string | undefined {
    const stops = this.meta?.cityStops;
    if (!stops || stops.length === 0) return undefined;

    const cx = Math.floor(lng / STOP_CELL_DEG);
    const cy = Math.floor(lat / STOP_CELL_DEG);
    const r = Math.ceil(NEAREST_STOP_MAX_M / 520);

    let bestDist = NEAREST_STOP_MAX_M;
    let bestName: string | undefined;

    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const key = (cy + dy + 100000) * 1000000 + (cx + dx + 100000);
        const bucket = this.stopGrid.get(key);
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const st = stops[bucket[i]];
          const d = approxDistM(lng, lat, st[2], st[1]);
          if (d < bestDist) {
            bestDist = d;
            bestName = st[0];
          }
        }
      }
    }

    return bestName ? `Near ${bestName}` : undefined;
  }

  private acquirePose(index: number): VehiclePose {
    if (index < this.posePool.length) {
      return this.posePool[index];
    }
    const pose: VehiclePose = {
      id: '',
      kind: 'bus',
      lng: 0,
      lat: 0,
      bearing: 0,
      altitudeM: 0,
      color: COLOR_STOPPED,
      moving: false,
    };
    this.posePool.push(pose);
    return pose;
  }

  private setStaticAt(
    state: BusState,
    lng: number,
    lat: number,
    bearing: number,
    snap: SnapResult | null,
    nowMs: number
  ): void {
    state.displayLng = lng;
    state.displayLat = lat;
    if (Number.isFinite(bearing)) state.displayBearing = bearing;
    state.lastSnap = snap;
    state.pathCoords.length = 2;
    state.pathCoords[0] = lng;
    state.pathCoords[1] = lat;
    state.pathCumDist.length = 1;
    state.pathCumDist[0] = 0;
    state.pathTotalLen = 0;
    state.pathStartMs = nowMs;
    state.pathDurationMs = 0;
  }

  private setPathFromPoints(
    state: BusState,
    pts: Array<[number, number]>,
    nowMs: number,
    durationMs: number
  ): void {
    const out = state.pathCoords;
    out.length = pts.length * 2;
    for (let i = 0; i < pts.length; i++) {
      out[i * 2] = pts[i][0];
      out[i * 2 + 1] = pts[i][1];
    }
    state.pathTotalLen = buildCumDist(out, state.pathCumDist);
    state.pathStartMs = nowMs;
    state.pathDurationMs = durationMs;
  }

  private startDeadReckon(
    state: BusState,
    snap: SnapResult | null,
    rec: BusFeedRecord,
    nowMs: number
  ): void {
    if (!rec.moving || rec.speed <= 0.5 || !this.graph || !snap) return;

    const clampedSpeed = Math.min(MAX_DEAD_RECKON_SPEED_MPS, Math.max(1.5, rec.speed));
    const distM = Math.min(MAX_DEAD_RECKON_DIST_M, clampedSpeed * DEAD_RECKON_SEC);
    if (distM < 4) return;

    const ext = this.graph.extendAlongRoad(snap, distM, rec.bearing);
    if (ext.length >= 2) {
      this.setPathFromPoints(state, ext, nowMs, (distM / clampedSpeed) * 1000);
    }
  }

  private resolvePendingPath(state: BusState, nowMs: number): void {
    state.pendingQueued = false;
    const endSnap = state.pendingTargetSnap;
    const rec = state.pendingTargetRecord;
    state.pendingTargetSnap = null;
    state.pendingTargetRecord = null;
    if (!endSnap || !rec) return;

    // Sample current position before starting new transition
    sampleStateAt(state, nowMs);

    const startSnap = state.lastSnap;
    const straightDist = approxDistM(state.displayLng, state.displayLat, endSnap.lng, endSnap.lat);

    if (this.graph && startSnap && straightDist <= 4000) {
      const roadPath = this.graph.findPath(startSnap, endSnap, ASTAR_MAX_EXPANSIONS);
      if (roadPath && roadPath.length >= 2) {
        // Compute path length for smooth realistic glide speed
        const clampedSpeed = rec.moving
          ? Math.min(MAX_DEAD_RECKON_SPEED_MPS, Math.max(1.5, rec.speed))
          : Math.max(2.5, straightDist / 12);
        let pathLen = 0;
        for (let i = 1; i < roadPath.length; i++) {
          pathLen += approxDistM(
            roadPath[i - 1][0],
            roadPath[i - 1][1],
            roadPath[i][0],
            roadPath[i][1]
          );
        }

        // Append short forward road extension for moving buses so they don't pause if next poll is slightly late
        if (rec.moving && rec.speed > 0.5) {
          const tailDist = Math.min(110, clampedSpeed * 9);
          const ext = this.graph.extendAlongRoad(endSnap, tailDist, rec.bearing);
          for (let i = 1; i < ext.length; i++) {
            const prev = roadPath[roadPath.length - 1];
            const seg = approxDistM(prev[0], prev[1], ext[i][0], ext[i][1]);
            if (seg > 0.2) {
              roadPath.push(ext[i]);
              pathLen += seg;
            }
          }
        }

        const durationMs = Math.min(
          GLIDE_MAX_MS,
          Math.max(GLIDE_MIN_MS, (pathLen / clampedSpeed) * 1000)
        );
        this.setPathFromPoints(state, roadPath, nowMs, durationMs);
        state.lastSnap = endSnap;
        return;
      }
    }

    // Disconnected or A* budget exceeded:
    // never draw a straight line across buildings > 120m!
    if (straightDist <= FALLBACK_STRAIGHT_DIST_M) {
      const durationMs = Math.min(
        GLIDE_MAX_MS,
        Math.max(GLIDE_MIN_MS, (straightDist / Math.max(1.5, rec.speed || 5)) * 1000)
      );
      this.setPathFromPoints(
        state,
        [
          [state.displayLng, state.displayLat],
          [endSnap.lng, endSnap.lat],
        ],
        nowMs,
        durationMs
      );
      state.lastSnap = endSnap;
    } else {
      this.setStaticAt(state, endSnap.lng, endSnap.lat, rec.bearing, endSnap, nowMs);
      this.startDeadReckon(state, endSnap, rec, nowMs);
    }
  }

  applyFeed(response: BusFeedResponse, nowMs: number): void {
    this.feedOk = response.ok;
    this.feedError = response.error ?? null;
    this.feedStale = !!response.stale;
    this.feedRecorded = !!response.recorded;
    this.recordedAt = response.recordedAt;
    if (response.feedTimestamp > 0) this.feedTimestamp = response.feedTimestamp;
    this.lastFetchedAt = response.fetchedAt || nowMs;

    const vehicles = response.vehicles;
    if (!vehicles || vehicles.length === 0) {
      return;
    }

    // Compute median report age across live vehicles
    const ages = new Float32Array(vehicles.length);
    for (let i = 0; i < vehicles.length; i++) {
      ages[i] = vehicles[i].ageSec;
    }
    ages.sort();
    this.medianAgeSec = ages[ages.length >> 1];

    const graph = this.graph;
    let aStarUsed = 0;
    let movingCount = 0;

    for (let i = 0; i < vehicles.length; i++) {
      const rec = vehicles[i];
      if (rec.moving) movingCount++;

      let state = this.buses.get(rec.id);
      const heading = rec.speed > 1 ? rec.bearing : undefined;

      if (!state) {
        const snap = graph ? graph.snapPoint(rec.lng, rec.lat, heading, SNAP_MAX_DIST_M) : null;
        const lng = snap ? snap.lng : rec.lng;
        const lat = snap ? snap.lat : rec.lat;
        state = {
          id: rec.id,
          record: rec,
          lastSnap: snap,
          displayLng: lng,
          displayLat: lat,
          displayBearing: rec.bearing,
          moving: rec.moving,
          color: rec.moving ? COLOR_MOVING : COLOR_STOPPED,
          pathCoords: [lng, lat],
          pathCumDist: [0],
          pathTotalLen: 0,
          pathStartMs: nowMs,
          pathDurationMs: 0,
          lastReceivedMs: nowMs,
          lastSeenFeedMs: nowMs,
          pendingTargetSnap: null,
          pendingTargetRecord: null,
          pendingQueued: false,
        };
        this.buses.set(rec.id, state);
        if (rec.moving && snap) {
          this.startDeadReckon(state, snap, rec, nowMs);
        }
        continue;
      }

      // Existing bus: sync current visual position first
      sampleStateAt(state, nowMs);
      const prevRec = state.record;
      state.lastSeenFeedMs = nowMs;

      const reportChanged =
        rec.ts !== prevRec.ts ||
        Math.abs(rec.lng - prevRec.lng) > 1e-6 ||
        Math.abs(rec.lat - prevRec.lat) > 1e-6;

      state.record = rec;
      state.moving = rec.moving;
      state.color = rec.moving ? COLOR_MOVING : COLOR_STOPPED;

      if (!reportChanged) {
        // Same GPS fix — preserve smooth glide/dead-reckon without snapping backward
        continue;
      }

      state.lastReceivedMs = nowMs;
      const distFromDisplay = approxDistM(state.displayLng, state.displayLat, rec.lng, rec.lat);

      // Huge jump (> 2.5km): reset cleanly to snapped new position
      if (distFromDisplay > JUMP_RESET_DIST_M) {
        const snap = graph ? graph.snapPoint(rec.lng, rec.lat, heading, SNAP_MAX_DIST_M) : null;
        const lng = snap ? snap.lng : rec.lng;
        const lat = snap ? snap.lat : rec.lat;
        state.pendingTargetSnap = null;
        state.pendingTargetRecord = null;
        state.pendingQueued = false;
        this.setStaticAt(state, lng, lat, rec.bearing, snap, nowMs);
        if (rec.moving && snap) {
          this.startDeadReckon(state, snap, rec, nowMs);
        }
        continue;
      }

      const endSnap = graph ? graph.snapPoint(rec.lng, rec.lat, heading, SNAP_MAX_DIST_M) : null;
      const targetLng = endSnap ? endSnap.lng : rec.lng;
      const targetLat = endSnap ? endSnap.lat : rec.lat;
      const snapDist = approxDistM(state.displayLng, state.displayLat, targetLng, targetLat);

      // Tiny movement (< 8m): avoid A*
      if (snapDist < TINY_MOVE_DIST_M) {
        state.pendingTargetSnap = null;
        state.pendingTargetRecord = null;
        state.pendingQueued = false;
        state.lastSnap = endSnap ?? state.lastSnap;
        if (!rec.moving) {
          this.setStaticAt(state, targetLng, targetLat, rec.bearing, state.lastSnap, nowMs);
        } else if (state.pathDurationMs <= nowMs - state.pathStartMs && endSnap) {
          // Stopped gliding — extend forward slightly
          this.startDeadReckon(state, endSnap, rec, nowMs);
        }
        continue;
      }

      // Micro-segment on same road edge (< 35m): direct glide without A*
      if (
        endSnap &&
        state.lastSnap &&
        endSnap.edgeIdx === state.lastSnap.edgeIdx &&
        snapDist < MICRO_STRAIGHT_DIST_M
      ) {
        state.pendingTargetSnap = null;
        state.pendingTargetRecord = null;
        state.pendingQueued = false;
        const clampedSpeed = rec.moving
          ? Math.min(MAX_DEAD_RECKON_SPEED_MPS, Math.max(1.5, rec.speed))
          : 3;
        const durationMs = Math.min(
          GLIDE_MAX_MS,
          Math.max(GLIDE_MIN_MS, (snapDist / clampedSpeed) * 1000)
        );
        this.setPathFromPoints(
          state,
          [
            [state.displayLng, state.displayLat],
            [targetLng, targetLat],
          ],
          nowMs,
          durationMs
        );
        state.lastSnap = endSnap;
        continue;
      }

      // Graph unavailable or point unsnapped: keep short glides safe (never cut > 120m across buildings)
      if (!graph || !endSnap || !state.lastSnap) {
        state.pendingTargetSnap = null;
        state.pendingTargetRecord = null;
        state.pendingQueued = false;
        if (snapDist <= FALLBACK_STRAIGHT_DIST_M) {
          const durationMs = Math.min(
            GLIDE_MAX_MS,
            Math.max(GLIDE_MIN_MS, (snapDist / Math.max(1.5, rec.speed || 5)) * 1000)
          );
          this.setPathFromPoints(
            state,
            [
              [state.displayLng, state.displayLat],
              [targetLng, targetLat],
            ],
            nowMs,
            durationMs
          );
        } else {
          this.setStaticAt(state, targetLng, targetLat, rec.bearing, endSnap, nowMs);
          if (rec.moving && endSnap) {
            this.startDeadReckon(state, endSnap, rec, nowMs);
          }
        }
        state.lastSnap = endSnap;
        continue;
      }

      // Road-snapped A* transition (immediate within budget, else queued for per-frame drain)
      state.pendingTargetSnap = endSnap;
      state.pendingTargetRecord = rec;
      if (aStarUsed < ASTAR_BUDGET_ON_FEED) {
        aStarUsed++;
        this.resolvePendingPath(state, nowMs);
      } else if (!state.pendingQueued) {
        state.pendingQueued = true;
        this.pendingQueue.push(state);
      }
    }

    this.movingCount = movingCount;

    // Evict buses absent from live feed for > 2 minutes
    if (response.ok) {
      for (const [id, st] of this.buses) {
        if (nowMs - st.lastSeenFeedMs > BUS_EVICT_AFTER_MS) {
          this.buses.delete(id);
        }
      }
    }
  }

  getActiveVehicles(nowMs: number): VehiclePose[] {
    // Drain queued A* transitions smoothly at a capped per-frame budget (O(1) dequeue)
    let drained = 0;
    while (this.pendingHead < this.pendingQueue.length && drained < ASTAR_BUDGET_PER_FRAME) {
      const st = this.pendingQueue[this.pendingHead++];
      if (st.pendingQueued && this.buses.has(st.id)) {
        this.resolvePendingPath(st, nowMs);
        drained++;
      }
    }
    if (this.pendingHead >= this.pendingQueue.length) {
      this.pendingQueue.length = 0;
      this.pendingHead = 0;
    } else if (this.pendingHead > 512 && this.pendingHead * 2 >= this.pendingQueue.length) {
      this.pendingQueue.splice(0, this.pendingHead);
      this.pendingHead = 0;
    }

    const out = this.activePoses;
    out.length = 0;
    let count = 0;

    for (const st of this.buses.values()) {
      sampleStateAt(st, nowMs);
      const pose = this.acquirePose(count++);
      pose.id = st.id;
      pose.kind = 'bus';
      pose.lng = st.displayLng;
      pose.lat = st.displayLat;
      pose.bearing = st.displayBearing;
      pose.altitudeM = 0;
      pose.color = st.color;
      pose.moving = st.moving;
      out.push(pose);
    }

    return out;
  }

  getVehicleDetails(busId: string, nowMs: number): VehicleDetails | null {
    const st = this.buses.get(busId);
    if (!st) return null;

    sampleStateAt(st, nowMs);
    const rec = st.record;
    const route = rec.routeId && this.meta?.routes ? this.meta.routes[rec.routeId] : undefined;

    const label = route ? route[0] : rec.label || rec.id;
    const sublabel = route ? route[1] : rec.label ? 'TGSRTC bus' : undefined;

    // Honesty rule: only report next stop or route when the live feed provides it.
    let nextStop: string | undefined;
    if (rec.stopId && this.meta?.stops?.[rec.stopId]) {
      nextStop = this.meta.stops[rec.stopId][0];
    }
    const hasReportedRoute = Boolean(rec.routeId && (route || rec.routeId));

    const elapsedSinceRecvSec = Math.max(0, (nowMs - st.lastReceivedMs) / 1000);
    const reportAgeSec = Math.round(Math.max(0, rec.ageSec + elapsedSinceRecvSec));
    const ageText = reportAgeSec < 60 ? '<1m ago' : `${Math.floor(reportAgeSec / 60)}m ago`;

    const isStale = !this.feedOk || this.feedStale || reportAgeSec > STALE_REPORT_AGE_SEC;
    const source = this.feedRecorded ? 'recorded-gps' as const : 'live-gps' as const;
    const sourceText = this.feedRecorded
      ? `Recorded · ${this.recordedAt || 'backup'} (not live)`
      : !this.feedOk
        ? `Live GPS · reclaim.city · ${ageText} (feed down)`
        : `Live GPS · reclaim.city · ${ageText}`;

    return {
      id: st.id,
      kind: 'bus',
      label,
      sublabel,
      lineId: rec.routeId,
      lineName: route ? route[0] : undefined,
      lineColor: st.color,
      direction: formatDirection(st.displayBearing, route?.[1]),
      nextStop,
      speedKmh: st.moving ? Math.round(rec.speed * 3.6) : 0,
      moving: st.moving,
      lng: st.displayLng,
      lat: st.displayLat,
      bearing: st.displayBearing,
      source,
      sourceText,
      reportAgeSec,
      stale: isStale,
      hasReportedRoute,
    };
  }

  getCounts(): { total: number; moving: number } {
    return {
      total: this.buses.size,
      moving: this.movingCount,
    };
  }

  getMedianAgeSec(): number {
    return this.medianAgeSec;
  }

  getFeedStatus(): BusFeedStatus {
    return {
      ok: this.feedOk,
      error: this.feedError,
      stale: this.feedStale,
      feedTimestamp: this.feedTimestamp,
      lastFetchedAt: this.lastFetchedAt,
      medianAgeSec: this.medianAgeSec,
      totalCount: this.buses.size,
      movingCount: this.movingCount,
    };
  }

  /** Lazy attachment helpers for fast throttled-4G startup (map + live buses render first). */
  attachRoadGraph(graph: BusRoadGraph): void {
    this.setGraph(graph);
  }

  attachMeta(meta: BusMetaDataset): void {
    this.meta = meta;
    this.indexCityStops(meta);
  }

  /** Search live buses by registration plate or route number (Step 4). */
  searchLiveVehicles(rawQuery: string, limit = 8): {
    query: string;
    matches: Array<{
      id: string;
      label: string;
      routeShort?: string;
      routeLong?: string;
      moving: boolean;
      speedKmh: number;
      lng: number;
      lat: number;
    }>;
    knownRouteName?: string;
    noLiveMatchMessage?: string;
  } {
    const q = rawQuery.trim().toLowerCase().replace(/^(find\s+)?(bus|route)\s+/i, '').trim();
    const matches: Array<{
      id: string;
      label: string;
      routeShort?: string;
      routeLong?: string;
      moving: boolean;
      speedKmh: number;
      lng: number;
      lat: number;
      score: number;
    }> = [];

    for (const st of this.buses.values()) {
      const rec = st.record;
      const plate = (rec.label || st.id).toLowerCase();
      const route = rec.routeId && this.meta ? this.meta.routes[rec.routeId] : undefined;
      const routeShort = route?.[0] || rec.routeId || '';
      const routeShortL = routeShort.toLowerCase();
      const routeLongL = (route?.[1] || '').toLowerCase();

      let score = 0;
      if (plate === q) score = 100;
      else if (routeShortL === q) score = 95;
      else if (plate.includes(q)) score = 75;
      else if (routeShortL.startsWith(q) && q.length >= 2) score = 65;
      else if (routeLongL.includes(q) && q.length >= 3) score = 40;

      if (score > 0) {
        matches.push({
          id: st.id,
          label: rec.label || st.id,
          routeShort: route?.[0],
          routeLong: route?.[1],
          moving: st.moving,
          speedKmh: st.moving ? rec.speed * 3.6 : 0,
          lng: st.displayLng,
          lat: st.displayLat,
          score: score + (st.moving ? 5 : 0),
        });
      }
    }

    matches.sort((a, b) => b.score - a.score);
    let knownRouteName: string | undefined;
    if (matches.length === 0 && this.meta && q.length >= 1) {
      for (const r of Object.values(this.meta.routes)) {
        if (r[0].toLowerCase() === q) {
          knownRouteName = r[0];
          break;
        }
      }
    }

    return {
      query: q.toUpperCase(),
      matches: matches.slice(0, limit).map(({ score: _s, ...rest }) => rest),
      knownRouteName,
      noLiveMatchMessage:
        matches.length === 0 && knownRouteName
          ? `No live bus is reporting route ${knownRouteName} right now (most TGSRTC buses omit route IDs in the live feed).`
          : matches.length === 0
            ? `No live bus matches "${rawQuery.trim()}" right now.`
            : undefined,
    };
  }

  /** Find a live bus reporting a matching route near a boarding stop (within maxDistM). */
  findLiveBusNearStop(
    routeName: string,
    lng: number,
    lat: number,
    maxDistM = 1600,
    routeId?: string
  ): string | null {
    const target = routeName.trim().toLowerCase();
    const targetId = routeId?.trim();
    if (!target && !targetId) return null;
    let bestId: string | null = null;
    let bestDist = maxDistM;
    for (const st of this.buses.values()) {
      const rec = st.record;
      if (!rec.routeId) continue;
      let matched = Boolean(targetId && rec.routeId === targetId);
      if (!matched && target && this.meta) {
        const r = this.meta.routes[rec.routeId];
        const short = (r?.[0] || rec.routeId).trim().toLowerCase();
        matched = short === target || short.startsWith(target);
      }
      if (!matched) continue;
      const dx = (st.displayLng - lng) * M_PER_DEG_LNG;
      const dy = (st.displayLat - lat) * M_PER_DEG_LAT;
      const d = Math.hypot(dx, dy);
      if (d < bestDist) {
        bestDist = d;
        bestId = st.id;
      }
    }
    return bestId;
  }
}
