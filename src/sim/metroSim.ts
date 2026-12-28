import { formatClockHHMM } from './timeOfDay';
import type {
  MetroDataset,
  MetroLineData,
  MetroPatternData,
  MetroShapeData,
  MetroStationData,
  StationDeparture,
  StationInfo,
  VehicleDetails,
  VehiclePose,
} from './types';

type ServiceId = 'MF' | 'SA' | 'SU';
const SERVICE_IDS: readonly ServiceId[] = ['MF', 'SA', 'SU'];

interface IndexedTrip {
  id: string;
  pattern: MetroPatternData;
  serviceId: ServiceId;
  startSec: number;
  endSec: number;
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const M_PER_DEG_LAT = 110675.0;
const M_PER_DEG_LNG = 111319.49 * Math.cos(17.4 * DEG2RAD);

const TRAIN_ALTITUDE_M = 12;
const CAR_COUNT = 3;
const CAR_SPACING_M = 14;
const TRACK_LATERAL_OFFSET_M = 2.4;
const ACTIVE_WINDOW_PAD_S = 10;
const SOURCE_TEXT = 'Scheduled · HMR timetable';
const DEFAULT_LINE_COLOR = '#E31E24';

interface IndexedDeparture {
  tripId: string;
  routeId: string;
  lineName: string;
  lineColor: string;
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

function getServiceId(istDayOfWeek: number): ServiceId {
  if (istDayOfWeek === 0) return 'SU';
  if (istDayOfWeek === 6) return 'SA';
  return 'MF';
}

function getCurrentIstDayOfWeek(): number {
  const istDate = new Date(Date.now() + 330 * 60_000);
  return istDate.getUTCDay();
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
  shape: MetroShapeData,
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

  // If zero-length duplicate segment, scan neighboring segment for a stable tangent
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

function evaluateTrip(trip: IndexedTrip, t: number, out: TripEvalResult): boolean {
  const pat = trip.pattern;
  const arr = pat.arrOffsets;
  const dep = pat.depOffsets;
  const dists = pat.stopDistsM;
  const count = arr.length;
  if (count === 0) return false;

  const relT = t - trip.startSec;
  const last = count - 1;
  if (relT < arr[0] - ACTIVE_WINDOW_PAD_S || relT > dep[last] + ACTIVE_WINDOW_PAD_S) {
    return false;
  }

  const dirSign = dists[last] >= dists[0] ? 1 : -1;
  out.dirSign = dirSign;

  if (relT <= dep[0]) {
    out.distM = dists[0];
    out.moving = false;
    out.speedKmh = 0;
    out.nextStopIdx = count > 1 ? 1 : 0;
    out.nextStopEtaSec = count > 1 ? Math.max(0, Math.round(arr[1] - relT)) : 0;
    return true;
  }

  if (relT >= arr[last]) {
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

    if (relT <= arrNext) {
      const segTime = arrNext - depI;
      if (segTime <= 1e-3) {
        out.distM = dists[i + 1];
        out.moving = false;
        out.speedKmh = 0;
      } else {
        const u = (relT - depI) / segTime;
        // Blend linear + smoothstep for realistic station accel/braking
        const smooth = u * u * (3 - 2 * u);
        const eased = 0.25 * u + 0.75 * smooth;
        const dEase = 0.25 + 4.5 * u * (1 - u);
        const segDist = dists[i + 1] - dists[i];
        out.distM = dists[i] + segDist * eased;
        out.moving = true;
        const speedMps = (Math.abs(segDist) / segTime) * dEase;
        out.speedKmh = Math.min(85, Math.round(speedMps * 3.6));
      }
      out.nextStopIdx = i + 1;
      out.nextStopEtaSec = Math.max(0, Math.round(arrNext - relT));
      return true;
    }

    const depNext = dep[i + 1];
    if (relT <= depNext) {
      out.distM = dists[i + 1];
      out.moving = false;
      out.speedKmh = 0;
      out.nextStopIdx = i + 2 < count ? i + 2 : last;
      out.nextStopEtaSec = i + 2 < count ? Math.max(0, Math.round(arr[i + 2] - relT)) : 0;
      return true;
    }
  }

  return false;
}

export class MetroSim {
  private readonly lineMap = new Map<string, MetroLineData>();
  private readonly shapeMap = new Map<string, MetroShapeData>();
  private readonly stationMap = new Map<string, MetroStationData>();
  private readonly tripMap = new Map<string, IndexedTrip>();
  private readonly shapes: MetroShapeData[];
  private readonly stationsInfo: StationInfo[];
  private readonly tripsByService: Record<ServiceId, IndexedTrip[]> = {
    MF: [],
    SA: [],
    SU: [],
  };
  private readonly departuresByService: Record<ServiceId, Map<string, IndexedDeparture[]>> = {
    MF: new Map(),
    SA: new Map(),
    SU: new Map(),
  };
  private readonly hasOvernightByService: Record<ServiceId, boolean> = {
    MF: false,
    SA: false,
    SU: false,
  };

  // Pre-allocated scratch buffers & pose pool for zero-GC 60 FPS updates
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

  constructor(dataset: MetroDataset) {
    this.shapes = dataset.shapes;

    for (const line of dataset.lines) {
      this.lineMap.set(line.id, line);
    }
    for (const shape of dataset.shapes) {
      this.shapeMap.set(shape.id, shape);
    }
    for (const station of dataset.stations) {
      this.stationMap.set(station.id, station);
    }

    this.stationsInfo = dataset.stations.map((st) => ({
      id: st.id,
      kind: 'metro' as const,
      name: st.name,
      nameTe: st.nameTe,
      lng: st.lng,
      lat: st.lat,
      isInterchange: st.isInterchange,
      lines: st.lines.map((lineId) => {
        const line = this.lineMap.get(lineId);
        return {
          id: lineId,
          name: line?.name ?? lineId,
          color: line?.color ?? DEFAULT_LINE_COLOR,
        };
      }),
    }));

    const patterns = dataset.patterns;
    for (const tuple of dataset.trips) {
      const [id, patternIdx, serviceIdx, startSec] = tuple;
      const pattern = patterns[patternIdx];
      const svc = SERVICE_IDS[serviceIdx];
      if (!pattern || !svc) continue;

      const depOffsets = pattern.depOffsets;
      const endSec = depOffsets.length > 0 ? startSec + depOffsets[depOffsets.length - 1] : startSec;
      const trip: IndexedTrip = { id, pattern, serviceId: svc, startSec, endSec };

      this.tripMap.set(id, trip);
      this.tripsByService[svc].push(trip);

      if (endSec > 86400) {
        this.hasOvernightByService[svc] = true;
      }

      const line = this.lineMap.get(pattern.routeId);
      const lineName = line?.name ?? pattern.routeId;
      const lineColor = line?.color ?? DEFAULT_LINE_COLOR;
      const svcDeps = this.departuresByService[svc];
      const stopIds = pattern.stopIds;

      for (let i = 0; i < stopIds.length - 1; i++) {
        const stationId = stopIds[i];
        const depSec = startSec + depOffsets[i];
        let list = svcDeps.get(stationId);
        if (!list) {
          list = [];
          svcDeps.set(stationId, list);
        }
        list.push({
          tripId: id,
          routeId: pattern.routeId,
          lineName,
          lineColor,
          headsign: pattern.headsign,
          depSec,
          timeText: formatClockHHMM(depSec),
        });
      }
    }

    for (const svc of ['MF', 'SA', 'SU'] as ServiceId[]) {
      for (const list of this.departuresByService[svc].values()) {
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
      kind: 'metro',
      lng: 0,
      lat: 0,
      bearing: 0,
      altitudeM: TRAIN_ALTITUDE_M,
      color: DEFAULT_LINE_COLOR,
      moving: false,
      cars,
    };
    this.posePool.push(pose);
    return pose;
  }

  private evaluateWithOvernight(
    trip: IndexedTrip,
    istSeconds: number,
    out: TripEvalResult
  ): boolean {
    if (evaluateTrip(trip, istSeconds, out)) return true;
    if (istSeconds < 4 * 3600 && trip.endSec > 86400) {
      return evaluateTrip(trip, istSeconds + 86400, out);
    }
    return false;
  }

  getActiveVehicles(istSeconds: number, istDayOfWeek?: number): VehiclePose[] {
    const day = istDayOfWeek ?? getCurrentIstDayOfWeek();
    const svc = getServiceId(day);
    const prevSvc = getServiceId((day + 6) % 7);
    const trips = this.tripsByService[svc];
    const out = this.activePoses;
    out.length = 0;

    let count = 0;
    const ev = this.scratchEval;
    const samp = this.scratchSample;

    const appendActive = (trip: IndexedTrip, t: number): void => {
      if (!evaluateTrip(trip, t, ev)) return;
      const pat = trip.pattern;
      const shape = this.shapeMap.get(pat.shapeId);
      if (!shape) return;

      const line = this.lineMap.get(pat.routeId);
      const pose = this.acquirePose(count++);
      pose.id = trip.id;
      pose.kind = 'metro';
      pose.altitudeM = TRAIN_ALTITUDE_M;
      pose.color = line?.color ?? DEFAULT_LINE_COLOR;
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

    if (istSeconds < 4 * 3600 && this.hasOvernightByService[prevSvc]) {
      const prevTrips = this.tripsByService[prevSvc];
      const wrapped = istSeconds + 86400;
      for (let i = 0; i < prevTrips.length; i++) {
        appendActive(prevTrips[i], wrapped);
      }
    }

    return out;
  }

  getActiveCount(istSeconds: number, istDayOfWeek?: number): number {
    const day = istDayOfWeek ?? getCurrentIstDayOfWeek();
    const svc = getServiceId(day);
    const prevSvc = getServiceId((day + 6) % 7);
    const trips = this.tripsByService[svc];
    const ev = this.scratchEval;
    let count = 0;

    for (let i = 0; i < trips.length; i++) {
      if (evaluateTrip(trips[i], istSeconds, ev)) count++;
    }
    if (istSeconds < 4 * 3600 && this.hasOvernightByService[prevSvc]) {
      const prevTrips = this.tripsByService[prevSvc];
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
    _istDayOfWeek?: number
  ): VehicleDetails | null {
    const trip = this.tripMap.get(tripId);
    if (!trip) return null;

    const pat = trip.pattern;
    const shape = this.shapeMap.get(pat.shapeId);
    if (!shape) return null;

    const ev: TripEvalResult = {
      distM: 0,
      dirSign: 1,
      moving: false,
      speedKmh: 0,
      nextStopIdx: 0,
      nextStopEtaSec: 0,
    };
    if (!this.evaluateWithOvernight(trip, istSeconds, ev)) {
      return null;
    }

    const samp: SampleResult = { lng: 0, lat: 0, bearing: 0 };
    sampleShape(shape, ev.distM, ev.dirSign, TRACK_LATERAL_OFFSET_M, samp);

    const line = this.lineMap.get(pat.routeId);
    const nextStopId = pat.stopIds[ev.nextStopIdx];
    const nextStation = nextStopId ? this.stationMap.get(nextStopId) : undefined;
    const onwardStops: Array<{ name: string; nameTe?: string; etaMin: number }> = [];
    for (let i = ev.nextStopIdx; i < pat.stopIds.length && onwardStops.length < 3; i++) {
      const st = this.stationMap.get(pat.stopIds[i]);
      if (!st) continue;
      const deltaSec = Math.max(0, ev.nextStopEtaSec + (pat.arrOffsets[i] - pat.arrOffsets[ev.nextStopIdx]));
      onwardStops.push({
        name: st.name,
        nameTe: st.nameTe,
        etaMin: Math.max(0, Math.round(deltaSec / 60)),
      });
    }

    return {
      id: trip.id,
      kind: 'metro',
      label: line?.name ?? pat.routeId,
      sublabel: pat.headsign,
      lineId: pat.routeId,
      lineName: line?.name ?? pat.routeId,
      lineColor: line?.color ?? DEFAULT_LINE_COLOR,
      direction: pat.headsign,
      nextStop: nextStation?.name,
      nextStopTe: nextStation?.nameTe,
      nextStopEtaSec: ev.nextStopEtaSec,
      speedKmh: ev.speedKmh,
      moving: ev.moving,
      lng: samp.lng,
      lat: samp.lat,
      bearing: samp.bearing,
      source: 'metro-timetable',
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

    const svc = getServiceId(istDayOfWeek);
    const list = this.departuresByService[svc].get(stationId);
    if (list && list.length > 0) {
      // Binary search first departure >= istSeconds - 30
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
          kind: 'metro',
          lineId: d.routeId,
          lineName: d.lineName,
          lineColor: d.lineColor,
          headsign: d.headsign,
          etaMin: Math.max(0, Math.round((d.depSec - istSeconds) / 60)),
          timeText: d.timeText,
          source: 'metro-timetable',
          sourceText: SOURCE_TEXT,
        });
      }
    }

    // Wrap into next day's timetable if late night and fewer than `limit` remain
    if (results.length < limit) {
      const nextSvc = getServiceId((istDayOfWeek + 1) % 7);
      const nextList = this.departuresByService[nextSvc].get(stationId);
      if (nextList && nextList.length > 0) {
        for (let i = 0; i < nextList.length && results.length < limit; i++) {
          const d = nextList[i];
          const deltaSec = d.depSec + 86400 - istSeconds;
          if (deltaSec < 0) continue;
          results.push({
            tripId: d.tripId,
            kind: 'metro',
            lineId: d.routeId,
            lineName: d.lineName,
            lineColor: d.lineColor,
            headsign: d.headsign,
            etaMin: Math.max(0, Math.round(deltaSec / 60)),
            timeText: d.timeText,
            source: 'metro-timetable',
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

  getShapes(): MetroShapeData[] {
    return this.shapes;
  }
}
