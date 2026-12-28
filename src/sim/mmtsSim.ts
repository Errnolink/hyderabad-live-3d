import { formatClockHHMM } from './timeOfDay';
import type {
  MmtsDataset,
  MmtsShapeData,
  MmtsStationData,
  MmtsTripData,
  StationDeparture,
  StationInfo,
  VehicleDetails,
  VehiclePose,
} from './types';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const M_PER_DEG_LAT = 110675.0;
const M_PER_DEG_LNG = 111319.49 * Math.cos(17.4 * DEG2RAD);

const MMTS_COLOR = '#35D0E0'; // bright coastal-cyan so 4-car trains pop against slate-teal rails
const MMTS_ALTITUDE_M = 0.2;
const CAR_COUNT = 4;
const CAR_SPACING_M = 16;
const TRACK_LATERAL_OFFSET_M = 1.9;
const ACTIVE_WINDOW_PAD_S = 10;
const SOURCE_TEXT = 'Scheduled · 2019 MMTS timetable';

interface IndexedDeparture {
  tripId: string;
  lineName: string;
  headsign: string;
  depSec: number;
  timeText: string;
}

interface SampleResult {
  lng: number;
  lat: number;
  bearing: number;
}

interface TripEvalResult {
  distM: number;
  dirSign: number;
  moving: boolean;
  speedKmh: number;
  nextStopIdx: number;
  nextStopEtaSec: number;
}

function dayCharIndex(istDayOfWeek: number): number {
  // 0=Sun..6=Sat -> "MTWTFSS" index (Mon=0..Sun=6)
  return (istDayOfWeek + 6) % 7;
}

function findSegmentIndex(cumDistM: number[], distM: number): number {
  let lo = 0;
  let hi = cumDistM.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cumDistM[mid] <= distM) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function sampleShape(
  shape: MmtsShapeData,
  rawDistM: number,
  dirSign: number,
  lateralOffsetM: number,
  out: SampleResult
): void {
  const coords = shape.coords;
  const cum = shape.cumDistM;
  const n = coords.length;
  if (n === 0) {
    out.lng = 0;
    out.lat = 0;
    out.bearing = 0;
    return;
  }
  if (n === 1) {
    out.lng = coords[0][0];
    out.lat = coords[0][1];
    out.bearing = 0;
    return;
  }

  const d = rawDistM < 0 ? 0 : rawDistM > shape.totalLengthM ? shape.totalLengthM : rawDistM;
  const idx = findSegmentIndex(cum, d);
  const d0 = cum[idx];
  const d1 = cum[idx + 1];
  const segLen = d1 - d0;
  const t = segLen > 1e-4 ? (d - d0) / segLen : 0;

  const p0 = coords[idx];
  const p1 = coords[idx + 1];
  const baseLng = p0[0] + (p1[0] - p0[0]) * t;
  const baseLat = p0[1] + (p1[1] - p0[1]) * t;

  let dx = (p1[0] - p0[0]) * M_PER_DEG_LNG;
  let dy = (p1[1] - p0[1]) * M_PER_DEG_LAT;
  let norm = Math.hypot(dx, dy);

  if (norm < 1e-3) {
    for (let k = 1; k < 5; k++) {
      const fwd = idx + k;
      if (fwd + 1 < n) {
        const fdx = (coords[fwd + 1][0] - coords[fwd][0]) * M_PER_DEG_LNG;
        const fdy = (coords[fwd + 1][1] - coords[fwd][1]) * M_PER_DEG_LAT;
        const fn = Math.hypot(fdx, fdy);
        if (fn >= 1e-3) {
          dx = fdx;
          dy = fdy;
          norm = fn;
          break;
        }
      }
      const bwd = idx - k;
      if (bwd >= 0) {
        const bdx = (coords[bwd + 1][0] - coords[bwd][0]) * M_PER_DEG_LNG;
        const bdy = (coords[bwd + 1][1] - coords[bwd][1]) * M_PER_DEG_LAT;
        const bn = Math.hypot(bdx, bdy);
        if (bn >= 1e-3) {
          dx = bdx;
          dy = bdy;
          norm = bn;
          break;
        }
      }
    }
  }

  if (norm < 1e-3) {
    out.lng = baseLng;
    out.lat = baseLat;
    out.bearing = 0;
    return;
  }

  const ux = (dx / norm) * dirSign;
  const uy = (dy / norm) * dirSign;
  const bearing = ((Math.atan2(ux, uy) * RAD2DEG) % 360 + 360) % 360;

  // Perpendicular right of travel heading: (uy, -ux)
  const rightX = uy * lateralOffsetM;
  const rightY = -ux * lateralOffsetM;

  out.lng = baseLng + rightX / M_PER_DEG_LNG;
  out.lat = baseLat + rightY / M_PER_DEG_LAT;
  out.bearing = bearing;
}

function evaluateTrip(trip: MmtsTripData, t: number, out: TripEvalResult): boolean {
  const arr = trip.arrSecs;
  const dep = trip.depSecs;
  const dists = trip.stopDistsM;
  const count = arr.length;
  if (count === 0) return false;

  const last = count - 1;
  if (t < arr[0] - ACTIVE_WINDOW_PAD_S || t > dep[last] + ACTIVE_WINDOW_PAD_S) {
    return false;
  }

  const dirSign = dists[last] >= dists[0] ? 1 : -1;
  out.dirSign = dirSign;

  if (t <= dep[0]) {
    out.distM = dists[0];
    out.moving = false;
    out.speedKmh = 0;
    out.nextStopIdx = count > 1 ? 1 : 0;
    out.nextStopEtaSec = count > 1 ? Math.max(0, Math.round(arr[1] - t)) : 0;
    return true;
  }

  if (t >= arr[last]) {
    out.distM = dists[last];
    out.moving = false;
    out.speedKmh = 0;
    out.nextStopIdx = last;
    out.nextStopEtaSec = 0;
    return true;
  }

  for (let i = 0; i < last; i++) {
    const depI = dep[i];
    const arrNext = arr[i + 1];

    if (t <= arrNext) {
      const segTime = arrNext - depI;
      if (segTime <= 1e-3) {
        out.distM = dists[i + 1];
        out.moving = false;
        out.speedKmh = 0;
      } else {
        const u = (t - depI) / segTime;
        const smooth = u * u * (3 - 2 * u);
        const eased = 0.35 * u + 0.65 * smooth;
        const dEase = 0.35 + 3.9 * u * (1 - u);
        const segDist = dists[i + 1] - dists[i];
        out.distM = dists[i] + segDist * eased;
        out.moving = true;
        const speedMps = (Math.abs(segDist) / segTime) * dEase;
        out.speedKmh = Math.min(95, Math.round(speedMps * 3.6));
      }
      out.nextStopIdx = i + 1;
      out.nextStopEtaSec = Math.max(0, Math.round(arrNext - t));
      return true;
    }

    const depNext = dep[i + 1];
    if (t <= depNext) {
      out.distM = dists[i + 1];
      out.moving = false;
      out.speedKmh = 0;
      out.nextStopIdx = i + 2 < count ? i + 2 : last;
      out.nextStopEtaSec = i + 2 < count ? Math.max(0, Math.round(arr[i + 2] - t)) : 0;
      return true;
    }
  }

  return false;
}

export class MmtsSim {
  private readonly shapeMap = new Map<string, MmtsShapeData>();
  private readonly stationMap = new Map<string, MmtsStationData>();
  private readonly tripMap = new Map<string, MmtsTripData>();
  private readonly shapes: MmtsShapeData[];
  private readonly stationsInfo: StationInfo[];

  // Indexed by Mon=0..Sun=6 matching trip.days string
  private readonly tripsByDay: MmtsTripData[][] = [[], [], [], [], [], [], []];
  private readonly departuresByDay: Array<Map<string, IndexedDeparture[]>> = [
    new Map(),
    new Map(),
    new Map(),
    new Map(),
    new Map(),
    new Map(),
    new Map(),
  ];
  private readonly hasOvernightByDay: boolean[] = [
    false,
    false,
    false,
    false,
    false,
    false,
    false,
  ];

  // Zero-GC pose pool
  private readonly posePool: VehiclePose[] = [];
  private readonly activePoses: VehiclePose[] = [];
  private readonly scratchEval: TripEvalResult = {
    distM: 0,
    dirSign: 1,
    moving: false,
    speedKmh: 0,
    nextStopIdx: 0,
    nextStopEtaSec: 0,
  };
  private readonly scratchSample: SampleResult = { lng: 0, lat: 0, bearing: 0 };

  constructor(dataset: MmtsDataset) {
    this.shapes = dataset.shapes;

    for (const shape of dataset.shapes) {
      this.shapeMap.set(shape.id, shape);
    }
    const snapToRail = (lng: number, lat: number): [number, number] => {
      const sx = lng * M_PER_DEG_LNG;
      const sy = lat * M_PER_DEG_LAT;
      let bestDistSq = Infinity;
      let bestLng = lng;
      let bestLat = lat;
      for (const sh of dataset.shapes) {
        const coords = sh.coords;
        for (let i = 0; i < coords.length - 1; i++) {
          const ax = coords[i][0] * M_PER_DEG_LNG;
          const ay = coords[i][1] * M_PER_DEG_LAT;
          const bx = coords[i + 1][0] * M_PER_DEG_LNG;
          const by = coords[i + 1][1] * M_PER_DEG_LAT;
          const vx = bx - ax;
          const vy = by - ay;
          const lenSq = vx * vx + vy * vy;
          let t = lenSq > 1e-6 ? ((sx - ax) * vx + (sy - ay) * vy) / lenSq : 0;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
          const px = ax + vx * t;
          const py = ay + vy * t;
          const dSq = (sx - px) * (sx - px) + (sy - py) * (sy - py);
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bestLng = coords[i][0] + (coords[i + 1][0] - coords[i][0]) * t;
            bestLat = coords[i][1] + (coords[i + 1][1] - coords[i][1]) * t;
          }
        }
      }
      return bestDistSq <= 450 * 450 ? [bestLng, bestLat] : [lng, lat];
    };

    for (const st of dataset.stations) {
      const [snappedLng, snappedLat] = snapToRail(st.lng, st.lat);
      this.stationMap.set(st.id, { ...st, lng: snappedLng, lat: snappedLat });
    }

    this.stationsInfo = dataset.stations.map((st) => {
      const snapped = this.stationMap.get(st.id)!;
      return {
        id: st.id,
        kind: 'mmts' as const,
        name: st.name,
        lng: snapped.lng,
        lat: snapped.lat,
        lines: [{ id: 'mmts', name: 'MMTS', color: MMTS_COLOR }],
      };
    });

    for (const trip of dataset.trips) {
      this.tripMap.set(trip.id, trip);
      const isOvernight =
        trip.depSecs.length > 0 && trip.depSecs[trip.depSecs.length - 1] > 86400;

      for (let d = 0; d < 7; d++) {
        if (trip.days[d] !== '1') continue;
        this.tripsByDay[d].push(trip);
        if (isOvernight) this.hasOvernightByDay[d] = true;

        const dayDeps = this.departuresByDay[d];
        for (let i = 0; i < trip.stopIds.length - 1; i++) {
          const stationId = trip.stopIds[i];
          const depSec = trip.depSecs[i];
          let list = dayDeps.get(stationId);
          if (!list) {
            list = [];
            dayDeps.set(stationId, list);
          }
          list.push({
            tripId: trip.id,
            lineName: trip.corridor,
            headsign: trip.headsign,
            depSec,
            timeText: formatClockHHMM(depSec),
          });
        }
      }
    }

    for (let d = 0; d < 7; d++) {
      for (const list of this.departuresByDay[d].values()) {
        list.sort((a, b) => a.depSec - b.depSec);
      }
    }
  }

  private acquirePose(index: number): VehiclePose {
    if (index < this.posePool.length) {
      return this.posePool[index];
    }
    const cars: Array<[number, number, number]> = [];
    for (let c = 0; c < CAR_COUNT; c++) {
      cars.push([0, 0, 0]);
    }
    const pose: VehiclePose = {
      id: '',
      kind: 'mmts',
      lng: 0,
      lat: 0,
      bearing: 0,
      altitudeM: MMTS_ALTITUDE_M,
      color: MMTS_COLOR,
      moving: false,
      cars,
    };
    this.posePool.push(pose);
    return pose;
  }

  getActiveVehicles(istSeconds: number, istDayOfWeek: number): VehiclePose[] {
    const dayIdx = dayCharIndex(istDayOfWeek);
    const prevDayIdx = (dayIdx + 6) % 7;
    const trips = this.tripsByDay[dayIdx];
    const out = this.activePoses;
    out.length = 0;

    let count = 0;
    const ev = this.scratchEval;
    const samp = this.scratchSample;

    const appendActive = (trip: MmtsTripData, t: number): void => {
      if (!evaluateTrip(trip, t, ev)) return;
      const shape = this.shapeMap.get(trip.shapeId);
      if (!shape) return;

      const pose = this.acquirePose(count++);
      pose.id = trip.id;
      pose.kind = 'mmts';
      pose.altitudeM = MMTS_ALTITUDE_M;
      pose.color = MMTS_COLOR;
      pose.moving = ev.moving;

      const cars = pose.cars!;
      for (let c = 0; c < CAR_COUNT; c++) {
        const carDist = ev.distM - ev.dirSign * c * CAR_SPACING_M;
        sampleShape(shape, carDist, ev.dirSign, TRACK_LATERAL_OFFSET_M, samp);
        const car = cars[c];
        car[0] = samp.lng;
        car[1] = samp.lat;
        car[2] = samp.bearing;
        if (c === 0) {
          pose.lng = samp.lng;
          pose.lat = samp.lat;
          pose.bearing = samp.bearing;
        }
      }

      out.push(pose);
    };

    for (let i = 0; i < trips.length; i++) {
      appendActive(trips[i], istSeconds);
    }

    if (istSeconds < 4 * 3600 && this.hasOvernightByDay[prevDayIdx]) {
      const prevTrips = this.tripsByDay[prevDayIdx];
      const wrapped = istSeconds + 86400;
      for (let i = 0; i < prevTrips.length; i++) {
        appendActive(prevTrips[i], wrapped);
      }
    }

    return out;
  }

  getActiveCount(istSeconds: number, istDayOfWeek: number): number {
    const dayIdx = dayCharIndex(istDayOfWeek);
    const prevDayIdx = (dayIdx + 6) % 7;
    const trips = this.tripsByDay[dayIdx];
    const ev = this.scratchEval;
    let count = 0;

    for (let i = 0; i < trips.length; i++) {
      if (evaluateTrip(trips[i], istSeconds, ev)) count++;
    }
    if (istSeconds < 4 * 3600 && this.hasOvernightByDay[prevDayIdx]) {
      const prevTrips = this.tripsByDay[prevDayIdx];
      const wrapped = istSeconds + 86400;
      for (let i = 0; i < prevTrips.length; i++) {
        if (evaluateTrip(prevTrips[i], wrapped, ev)) count++;
      }
    }
    return count;
  }

  getVehicleDetails(
    tripId: string,
    istSeconds: number,
    istDayOfWeek: number
  ): VehicleDetails | null {
    const trip = this.tripMap.get(tripId);
    if (!trip) return null;

    const shape = this.shapeMap.get(trip.shapeId);
    if (!shape) return null;

    const dayIdx = dayCharIndex(istDayOfWeek);
    const prevDayIdx = (dayIdx + 6) % 7;

    const ev: TripEvalResult = {
      distM: 0,
      dirSign: 1,
      moving: false,
      speedKmh: 0,
      nextStopIdx: 0,
      nextStopEtaSec: 0,
    };

    const runsToday = trip.days[dayIdx] === '1';
    const runsPrev = trip.days[prevDayIdx] === '1';
    let matched = runsToday && evaluateTrip(trip, istSeconds, ev);
    if (!matched && runsPrev && istSeconds < 4 * 3600) {
      matched = evaluateTrip(trip, istSeconds + 86400, ev);
    }
    if (!matched) return null;

    const samp: SampleResult = { lng: 0, lat: 0, bearing: 0 };
    sampleShape(shape, ev.distM, ev.dirSign, TRACK_LATERAL_OFFSET_M, samp);

    const nextStopId = trip.stopIds[ev.nextStopIdx];
    const nextStation = nextStopId ? this.stationMap.get(nextStopId) : undefined;
    const onwardStops: Array<{ name: string; nameTe?: string; etaMin: number }> = [];
    for (let i = ev.nextStopIdx; i < trip.stopIds.length && onwardStops.length < 3; i++) {
      const st = this.stationMap.get(trip.stopIds[i]);
      if (!st) continue;
      const deltaSec = Math.max(0, ev.nextStopEtaSec + (trip.arrSecs[i] - trip.arrSecs[ev.nextStopIdx]));
      onwardStops.push({
        name: st.name,
        etaMin: Math.max(0, Math.round(deltaSec / 60)),
      });
    }

    return {
      id: trip.id,
      kind: 'mmts',
      label: `MMTS ${trip.trainNo}`,
      sublabel: trip.headsign,
      lineId: 'mmts',
      lineName: trip.corridor,
      lineColor: MMTS_COLOR,
      direction: trip.headsign,
      nextStop: nextStation?.name,
      nextStopEtaSec: ev.nextStopEtaSec,
      speedKmh: ev.speedKmh,
      moving: ev.moving,
      lng: samp.lng,
      lat: samp.lat,
      bearing: samp.bearing,
      source: 'mmts-2019',
      sourceText: SOURCE_TEXT,
      onwardStops,
    };
  }

  getUpcomingDepartures(
    stationId: string,
    istSeconds: number,
    istDayOfWeek: number,
    limit = 5
  ): StationDeparture[] {
    const results: StationDeparture[] = [];
    if (limit <= 0) return results;

    const dayIdx = dayCharIndex(istDayOfWeek);
    const list = this.departuresByDay[dayIdx].get(stationId);
    if (list && list.length > 0) {
      const threshold = istSeconds - 30;
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid].depSec < threshold) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < list.length && results.length < limit; i++) {
        const d = list[i];
        results.push({
          tripId: d.tripId,
          kind: 'mmts',
          lineId: 'mmts',
          lineName: d.lineName,
          lineColor: MMTS_COLOR,
          headsign: d.headsign,
          etaMin: Math.max(0, Math.round((d.depSec - istSeconds) / 60)),
          timeText: d.timeText,
          source: 'mmts-2019',
          sourceText: SOURCE_TEXT,
        });
      }
    }

    if (results.length < limit) {
      const nextDayIdx = (dayIdx + 1) % 7;
      const nextList = this.departuresByDay[nextDayIdx].get(stationId);
      if (nextList && nextList.length > 0) {
        for (let i = 0; i < nextList.length && results.length < limit; i++) {
          const d = nextList[i];
          const deltaSec = d.depSec + 86400 - istSeconds;
          if (deltaSec < 0) continue;
          results.push({
            tripId: d.tripId,
            kind: 'mmts',
            lineId: 'mmts',
            lineName: d.lineName,
            lineColor: MMTS_COLOR,
            headsign: d.headsign,
            etaMin: Math.max(0, Math.round(deltaSec / 60)),
            timeText: d.timeText,
            source: 'mmts-2019',
            sourceText: SOURCE_TEXT,
          });
        }
      }
    }

    return results;
  }

  getStations(): StationInfo[] {
    return this.stationsInfo;
  }

  getShapes(): MmtsShapeData[] {
    return this.shapes;
  }
}
