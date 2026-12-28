export type PlaceKind = 'metro' | 'mmts' | 'bus' | 'area' | 'landmark' | 'pin' | 'location';

export interface PlaceResult {
  id: string;
  name: string;
  nameTe?: string;
  kind: PlaceKind;
  lng: number;
  lat: number;
  /** Optional subtitle (e.g. "Red Line · Metro station", "Area", "Landmark") */
  sub?: string;
  /** Extra search aliases (lowercase), e.g. ["mgbs", "mahatma gandhi"] */
  aliases?: string[];
  /** Unified routing stop indices if this place IS a transit stop */
  stopIndices?: number[];
}

export type RouteMode = 'walk' | 'bus' | 'metro' | 'mmts';

export type RoutePreference = 'balanced' | 'fastest' | 'fewest_changes' | 'least_walking';

export interface RouteEndpoint {
  label: string;
  nameTe?: string;
  lng: number;
  lat: number;
  kind?: PlaceKind;
  stopIndices?: number[];
}

export interface RouteStopRef {
  id: string;
  name: string;
  nameTe?: string;
  lng: number;
  lat: number;
  mode: 'bus' | 'metro' | 'mmts';
}

export interface RouteLeg {
  mode: RouteMode;
  tripId?: string;
  routeId?: string;
  routeName?: string;
  lineColor: string;
  headsign?: string;
  from: RouteStopRef;
  to: RouteStopRef;
  depSec: number;
  arrSec: number;
  durationSec: number;
  distanceM: number;
  stopCount?: number;
  /** Exact path polyline [lng, lat][] for drawing on the 3D map */
  coords: Array<[number, number]>;
  /** Intermediate stop coordinates/names for markers */
  stops?: Array<{ name: string; lng: number; lat: number }>;
  /** Real source honesty tag */
  source: 'walk' | 'bus-timetable' | 'metro-timetable' | 'mmts-2019';
  sourceText: string;
  /** Real fare in INR if known for this leg (Metro only from fare_rules.txt) */
  fareInr?: number;
}

export interface RouteOption {
  id: string;
  /** Short honest tag such as "Fastest", "Fewest changes", "Least walking", "Direct" */
  tag: string;
  depSec: number;
  arrSec: number;
  depText: string;
  arrText: string;
  totalDurationSec: number;
  walkMeters: number;
  walkDurationSec: number;
  transfers: number;
  /** Summed real fare ONLY if every transit leg has an official open fare (otherwise undefined) */
  fareInr?: number;
  /** Partial Metro fare if journey mixes Metro with Bus/MMTS */
  metroFareInr?: number;
  usesMmts2019: boolean;
  legs: RouteLeg[];
  /** Optional 1-line grounded summary */
  summary?: string;
}

export interface RouteResponse {
  ok: boolean;
  error?: string;
  from: RouteEndpoint;
  to: RouteEndpoint;
  timeMode: 'departAt' | 'arriveBy';
  requestedSec: number;
  dayOfWeek: number;
  searchMs: number;
  samePlace?: boolean;
  message?: string;
  noServiceAtRequestedTime?: boolean;
  nextDepartureSec?: number;
  nextDepartureText?: string;
  options: RouteOption[];
}

export interface AskParsedIntent {
  type: 'route' | 'vehicle' | 'unknown';
  fromQuery?: string;
  toQuery?: string;
  timeMode?: 'departAt' | 'arriveBy';
  timeHHMM?: string;
  preference?: RoutePreference;
  vehicleQuery?: string;
}

export interface AskResponse {
  ok: boolean;
  error?: string;
  usedGemini: boolean;
  intent: AskParsedIntent;
  route?: RouteResponse;
  summary?: string;
  resolvedFrom?: PlaceResult | null;
  resolvedTo?: PlaceResult | null;
  fromSuggestions?: PlaceResult[];
  toSuggestions?: PlaceResult[];
  rateLimited?: boolean;
}

/* Server-only compact routing.json.gz schema */

export interface RoutingStopTuple {
  // [id, modeCode(0=bus,1=metro,2=mmts), name, nameTe|"", lng, lat]
  0: string;
  1: 0 | 1 | 2;
  2: string;
  3: string;
  4: number;
  5: number;
}

export interface RoutingPattern {
  mode: 0 | 1 | 2; // 0=bus, 1=metro, 2=mmts
  routeId: string;
  routeName: string;
  lineColor: string;
  headsign: string;
  /** Index into `services` bitmask/code table (e.g. "1111100") */
  serviceMask: string;
  /** Stop indices in unified `stops` array */
  stopIdxs: number[];
  /** Arrival offsets in seconds from trip start */
  arrOff: number[];
  /** Departure offsets in seconds from trip start */
  depOff: number[];
  /** Compact trips: flat [startSec0, tripIdxOrStr0, startSec1, ...] or separate arrays */
  starts: number[];
  tripIds: string[];
  /** Optional Metro shapeId or MMTS shapeId for exact geometry slicing */
  shapeId?: string;
}

export interface RoutingDataset {
  version: string;
  stops: Array<[string, 0 | 1 | 2, string, string, number, number]>;
  /** Adjacency walking footpaths: stops[i] -> flat [targetStopIdx, walkSec, walkDistM, ...] */
  transfers: number[][];
  patterns: RoutingPattern[];
  /** Metro origin_parent_id -> destination_parent_id -> fare INR */
  metroFares: Record<string, Record<string, number>>;
}
