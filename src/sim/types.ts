export type TransitKind = 'metro' | 'bus' | 'mmts';

export type DataSourceKind = 'live-gps' | 'recorded-gps' | 'metro-timetable' | 'mmts-2019';

export type SolarPhase = 'dawn' | 'day' | 'golden' | 'dusk' | 'night';

export interface SolarState {
  phase: SolarPhase;
  /** Seconds since midnight IST (0..86400) */
  istSeconds: number;
  /** Formatted HH:MM IST */
  istTimeText: string;
  /** Day of week in IST (0 = Sunday .. 6 = Saturday) */
  istDayOfWeek: number;
  /** Sun altitude in degrees (-90..90) */
  altitudeDeg: number;
  /** Sun azimuth in degrees clockwise from north (0..360) */
  azimuthDeg: number;
  /** Unit vector toward sun in local ENU meters (east, north, up) */
  sunDir: [number, number, number];
  /** 0 = full bright day, 1 = full night */
  nightFactor: number;
  /** 0..1 warm twilight/golden intensity */
  twilightFactor: number;
  /** Light glow factor for headlights/windows/viaducts (0.15 day .. 1.0 night) */
  glowFactor: number;
}

export interface VehiclePose {
  id: string;
  kind: TransitKind;
  lng: number;
  lat: number;
  /** Compass bearing degrees (0 = north, 90 = east) */
  bearing: number;
  /** Altitude in meters above ground */
  altitudeM: number;
  /** Hex color string */
  color: string;
  /** Whether actively moving */
  moving: boolean;
  /** Optional car positions for articulated trains [lng, lat, bearing] */
  cars?: Array<[number, number, number]>;
}

export interface VehicleDetails {
  id: string;
  kind: TransitKind;
  label: string;
  sublabel?: string;
  lineId?: string;
  lineName?: string;
  lineColor: string;
  direction?: string;
  nextStop?: string;
  nextStopTe?: string;
  nextStopEtaSec?: number;
  speedKmh?: number;
  moving: boolean;
  lng: number;
  lat: number;
  bearing: number;
  source: DataSourceKind;
  /** Human-readable honest data source text */
  sourceText: string;
  /** Report age in seconds for live GPS buses */
  reportAgeSec?: number;
  /** Stale live warning flag */
  stale?: boolean;
  /** Up to 3 upcoming stops for scheduled rail services */
  onwardStops?: Array<{ name: string; nameTe?: string; etaMin: number }>;
  /** True when live bus feed explicitly reported a route id */
  hasReportedRoute?: boolean;
}

export interface StationInfo {
  id: string;
  kind: 'metro' | 'mmts';
  name: string;
  nameTe?: string;
  lng: number;
  lat: number;
  lines: Array<{ id: string; name: string; color: string }>;
  isInterchange?: boolean;
}

export interface StationDeparture {
  tripId: string;
  kind: 'metro' | 'mmts';
  lineId: string;
  lineName: string;
  lineColor: string;
  headsign: string;
  /** Minutes until departure from now (0 = due/at platform) */
  etaMin: number;
  /** Scheduled clock HH:MM */
  timeText: string;
  source: DataSourceKind;
  sourceText: string;
}

export interface LayerVisibility {
  metro: boolean;
  bus: boolean;
  mmts: boolean;
}

export interface BusFeedRecord {
  id: string;
  lat: number;
  lng: number;
  bearing: number;
  /** Speed in m/s */
  speed: number;
  /** Report timestamp epoch seconds */
  ts: number;
  /** Age relative to feed header timestamp in seconds */
  ageSec: number;
  routeId?: string;
  tripId?: string;
  stopId?: string;
  label?: string;
  moving: boolean;
}

export interface BusFeedResponse {
  ok: boolean;
  error?: string;
  stale?: boolean;
  recorded?: boolean;
  recordedAt?: string;
  cached?: boolean;
  feedTimestamp: number;
  fetchedAt: number;
  count: number;
  movingCount: number;
  routeTaggedCount: number;
  vehicles: BusFeedRecord[];
}

export interface SelectedTarget {
  type: 'vehicle' | 'station';
  kind: TransitKind;
  id: string;
}

/* Prepared JSON dataset schemas */

export interface MetroLineData {
  id: string;
  shortName: string;
  name: string;
  color: string;
  textColor: string;
}

export interface MetroShapeData {
  id: string;
  routeId: string;
  directionId: number;
  /** Array of [lng, lat] */
  coords: Array<[number, number]>;
  /** Cumulative distance in meters matching coords */
  cumDistM: number[];
  totalLengthM: number;
}

export interface MetroStationData {
  id: string;
  name: string;
  nameTe?: string;
  lng: number;
  lat: number;
  lines: string[];
  isInterchange: boolean;
  platformIds: string[];
}

export interface MetroTripData {
  id: string;
  routeId: string;
  serviceId: 'MF' | 'SA' | 'SU';
  directionId: number;
  headsign: string;
  shapeId: string;
  /** Station IDs (parent IDs) in sequence */
  stopIds: string[];
  /** Arrival seconds since midnight IST */
  arrSecs: number[];
  /** Departure seconds since midnight IST */
  depSecs: number[];
  /** Projected distance along shape for each stop */
  stopDistsM: number[];
}

export interface MetroPatternData {
  routeId: string;
  directionId: number;
  headsign: string;
  shapeId: string;
  /** Station IDs (parent IDs) in sequence */
  stopIds: string[];
  /** Projected distance along shape for each stop */
  stopDistsM: number[];
  /** Arrival offset in seconds from trip start (arrSecs[i] - arrSecs[0]) */
  arrOffsets: number[];
  /** Departure offset in seconds from trip start (depSecs[i] - arrSecs[0]) */
  depOffsets: number[];
}

/** Compact trip tuple: [tripId, patternIdx, serviceIdx (0=MF,1=SA,2=SU), startSec] */
export type MetroCompactTrip = [string, number, 0 | 1 | 2, number];

export interface MetroDataset {
  version: string;
  source: string;
  lines: MetroLineData[];
  shapes: MetroShapeData[];
  stations: MetroStationData[];
  patterns: MetroPatternData[];
  trips: MetroCompactTrip[];
}

export interface BusRoadGraphData {
  bbox: [number, number, number, number]; // minLng, minLat, maxLng, maxLat
  /** Origin [lng, lat] used for integer micro-degree/decameter encoding */
  /** Flat array [lng0, lat0, lng1, lat1, ...] rounded to 5 decimal places */
  nodes: number[];
  /** Flat array [u0, v0, distM0, flags0, u1, v1, distM1, flags1, ...] */
  edges: number[];
  stats: {
    nodeCount: number;
    edgeCount: number;
    sourceShapes: number;
  };
}

export interface BusMetaDataset {
  /** route_id -> [shortName, longName] */
  routes: Record<string, [string, string]>;
  /** stop_id -> [name, lat, lng] */
  stops: Record<string, [string, number, number]>;
  /** Compact city stops for nearest-stop lookup: [name, lat, lng][] */
  cityStops: Array<[string, number, number]>;
}

export interface MmtsStationData {
  id: string;
  name: string;
  lng: number;
  lat: number;
  isCore: boolean;
}

export interface MmtsShapeData {
  id: string;
  coords: Array<[number, number]>;
  cumDistM: number[];
  totalLengthM: number;
}

export interface MmtsTripData {
  id: string;
  trainNo: string;
  corridor: string;
  headsign: string;
  /** 7-char bitmask "MTWTFSS" where '1' means runs on that day (Mon index 0 .. Sun index 6) */
  days: string;
  shapeId: string;
  stopIds: string[];
  arrSecs: number[];
  depSecs: number[];
  stopDistsM: number[];
  isCore: boolean;
}

export interface MmtsDataset {
  version: string;
  source: string;
  stations: MmtsStationData[];
  shapes: MmtsShapeData[];
  trips: MmtsTripData[];
}
