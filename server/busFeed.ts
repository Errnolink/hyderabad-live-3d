import fs from 'node:fs';
import path from 'node:path';
import type { BusFeedRecord, BusFeedResponse } from '../src/sim/types';

interface RecordedBusFrame {
  feedTs: number;
  vehicles: Array<[string, number, number, number, number, number, string, string, string, number]>;
}

interface RecordedBusFile {
  recordedAtEpochSec: number;
  recordedAt: string;
  intervalSec: number;
  frames: RecordedBusFrame[];
}

let cachedRecorded: RecordedBusFile | null | undefined;
function loadRecordedBackup(): RecordedBusFile | null {
  if (cachedRecorded !== undefined) return cachedRecorded;
  const candidates = [
    path.resolve(__dirname, '..', 'data', 'bus-recorded.json'),
    path.resolve(process.cwd(), 'data', 'bus-recorded.json'),
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as RecordedBusFile;
        if (Array.isArray(parsed.frames) && parsed.frames.length > 0) {
          cachedRecorded = parsed;
          return parsed;
        }
      }
    } catch {
      // keep trying
    }
  }
  cachedRecorded = null;
  return null;
}

export const DEFAULT_BUS_FEED_URL =
  'https://maps.reclaim.city/tgsrtc/rt/vehicle_positions.pb';

const HYD_MIN_LAT = 17.15;
const HYD_MAX_LAT = 17.65;
const HYD_MIN_LNG = 78.15;
const HYD_MAX_LNG = 78.75;

const REFRESH_INTERVAL_MS = 15_000;
const IDLE_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 8_000;
const STALE_RETENTION_MS = 10 * 60_000;

const MAX_VARINT_BYTES = 10;
const WIRE_VARINT = 0;
const WIRE_64BIT = 1;
const WIRE_LEN = 2;
const WIRE_START_GROUP = 3;
const WIRE_END_GROUP = 4;
const WIRE_32BIT = 5;

const textDecoder = new TextDecoder('utf-8');

class ProtoReader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private pos: number;
  private readonly end: number;

  constructor(bytes: Uint8Array, start = 0, end = bytes.length) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = start;
    this.end = end;
  }

  get hasMore(): boolean {
    return this.pos < this.end;
  }

  readTag(): { fieldNumber: number; wireType: number } {
    const tag = this.readVarintBigInt();
    const wireType = Number(tag & 0x7n);
    const fieldNumber = Number(tag >> 3n);
    if (fieldNumber <= 0) {
      throw new Error(`Invalid protobuf field number: ${fieldNumber}`);
    }
    return { fieldNumber, wireType };
  }

  readVarintBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < MAX_VARINT_BYTES; i++) {
      if (this.pos >= this.end) {
        throw new Error('Unexpected end of protobuf while reading varint');
      }
      const byte = this.bytes[this.pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
    }
    throw new Error('Protobuf varint exceeded 64 bits');
  }

  readUint32(): number {
    return Number(this.readVarintBigInt() & 0xffffffffn);
  }

  readUint64Number(): number {
    const val = this.readVarintBigInt();
    return Number(BigInt.asUintN(64, val));
  }

  readFloat32(): number {
    if (this.pos + 4 > this.end) {
      throw new Error('Unexpected end of protobuf while reading fixed32');
    }
    const val = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return val;
  }

  readFloat64(): number {
    if (this.pos + 8 > this.end) {
      throw new Error('Unexpected end of protobuf while reading fixed64');
    }
    const val = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return val;
  }

  readLengthDelimitedRange(): [number, number] {
    const len = Number(this.readVarintBigInt());
    if (!Number.isSafeInteger(len) || len < 0 || this.pos + len > this.end) {
      throw new Error('Invalid protobuf length-delimited field length');
    }
    const start = this.pos;
    this.pos += len;
    return [start, this.pos];
  }

  readString(): string {
    const [start, end] = this.readLengthDelimitedRange();
    return textDecoder.decode(this.bytes.subarray(start, end));
  }

  readSubReader(): ProtoReader {
    const [start, end] = this.readLengthDelimitedRange();
    return new ProtoReader(this.bytes, start, end);
  }

  skipField(wireType: number): void {
    switch (wireType) {
      case WIRE_VARINT:
        this.readVarintBigInt();
        return;
      case WIRE_64BIT:
        if (this.pos + 8 > this.end) {
          throw new Error('Unexpected end of protobuf while skipping fixed64');
        }
        this.pos += 8;
        return;
      case WIRE_LEN:
        this.readLengthDelimitedRange();
        return;
      case WIRE_32BIT:
        if (this.pos + 4 > this.end) {
          throw new Error('Unexpected end of protobuf while skipping fixed32');
        }
        this.pos += 4;
        return;
      case WIRE_START_GROUP: {
        while (this.hasMore) {
          const inner = this.readTag();
          if (inner.wireType === WIRE_END_GROUP) {
            return;
          }
          this.skipField(inner.wireType);
        }
        throw new Error('Unterminated protobuf group');
      }
      default:
        throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
  }
}

interface ParsedTrip {
  tripId?: string;
  routeId?: string;
}

interface ParsedPosition {
  lat?: number;
  lng?: number;
  bearing?: number;
  speed?: number;
}

interface ParsedVehicleDescriptor {
  id?: string;
  label?: string;
}

interface ParsedVehiclePosition {
  trip?: ParsedTrip;
  position?: ParsedPosition;
  timestamp?: number;
  stopId?: string;
  vehicle?: ParsedVehicleDescriptor;
}

function parseTrip(reader: ProtoReader): ParsedTrip {
  const out: ParsedTrip = {};
  while (reader.hasMore) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === WIRE_LEN) {
      out.tripId = reader.readString();
    } else if (fieldNumber === 5 && wireType === WIRE_LEN) {
      out.routeId = reader.readString();
    } else {
      reader.skipField(wireType);
    }
  }
  return out;
}

function parsePosition(reader: ProtoReader): ParsedPosition {
  const out: ParsedPosition = {};
  while (reader.hasMore) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === WIRE_32BIT) {
      out.lat = reader.readFloat32();
    } else if (fieldNumber === 2 && wireType === WIRE_32BIT) {
      out.lng = reader.readFloat32();
    } else if (fieldNumber === 3 && wireType === WIRE_32BIT) {
      out.bearing = reader.readFloat32();
    } else if (fieldNumber === 4 && wireType === WIRE_64BIT) {
      // odometer (double) - decoded safely and ignored
      reader.readFloat64();
    } else if (fieldNumber === 5 && wireType === WIRE_32BIT) {
      out.speed = reader.readFloat32();
    } else {
      reader.skipField(wireType);
    }
  }
  return out;
}

function parseVehicleDescriptor(reader: ProtoReader): ParsedVehicleDescriptor {
  const out: ParsedVehicleDescriptor = {};
  while (reader.hasMore) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === WIRE_LEN) {
      out.id = reader.readString();
    } else if (fieldNumber === 2 && wireType === WIRE_LEN) {
      out.label = reader.readString();
    } else {
      reader.skipField(wireType);
    }
  }
  return out;
}

function parseVehiclePosition(reader: ProtoReader): ParsedVehiclePosition {
  const out: ParsedVehiclePosition = {};
  while (reader.hasMore) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === WIRE_LEN) {
      out.trip = parseTrip(reader.readSubReader());
    } else if (fieldNumber === 2 && wireType === WIRE_LEN) {
      out.position = parsePosition(reader.readSubReader());
    } else if (fieldNumber === 5 && wireType === WIRE_VARINT) {
      out.timestamp = reader.readUint64Number();
    } else if (fieldNumber === 7 && wireType === WIRE_LEN) {
      out.stopId = reader.readString();
    } else if (fieldNumber === 8 && wireType === WIRE_LEN) {
      out.vehicle = parseVehicleDescriptor(reader.readSubReader());
    } else {
      reader.skipField(wireType);
    }
  }
  return out;
}

function parseHeader(reader: ProtoReader): number {
  let timestamp = 0;
  while (reader.hasMore) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 3 && wireType === WIRE_VARINT) {
      timestamp = reader.readUint64Number();
    } else {
      reader.skipField(wireType);
    }
  }
  return timestamp;
}

function normalizeEpochSeconds(ts: number): number {
  if (!Number.isFinite(ts) || ts <= 0) return 0;
  return ts > 1_000_000_000_000 ? Math.floor(ts / 1000) : Math.floor(ts);
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export interface DecodedBusFeed {
  feedTimestamp: number;
  vehicles: BusFeedRecord[];
  movingCount: number;
  routeTaggedCount: number;
}

export function decodeGtfsRtVehiclePositions(buffer: Uint8Array): DecodedBusFeed {
  const root = new ProtoReader(buffer);
  let headerTimestampRaw = 0;
  const rawEntities: Array<{ id: string; vehicle: ParsedVehiclePosition }> = [];

  while (root.hasMore) {
    const { fieldNumber, wireType } = root.readTag();
    if (fieldNumber === 1 && wireType === WIRE_LEN) {
      headerTimestampRaw = parseHeader(root.readSubReader());
    } else if (fieldNumber === 2 && wireType === WIRE_LEN) {
      const entityReader = root.readSubReader();
      let entityId = '';
      let isDeleted = false;
      let vehicle: ParsedVehiclePosition | undefined;

      while (entityReader.hasMore) {
        const ef = entityReader.readTag();
        if (ef.fieldNumber === 1 && ef.wireType === WIRE_LEN) {
          entityId = entityReader.readString();
        } else if (ef.fieldNumber === 2 && ef.wireType === WIRE_VARINT) {
          isDeleted = entityReader.readUint32() !== 0;
        } else if (ef.fieldNumber === 4 && ef.wireType === WIRE_LEN) {
          vehicle = parseVehiclePosition(entityReader.readSubReader());
        } else {
          entityReader.skipField(ef.wireType);
        }
      }

      if (!isDeleted && vehicle) {
        rawEntities.push({ id: entityId, vehicle });
      }
    } else {
      root.skipField(wireType);
    }
  }

  const headerTimestamp = normalizeEpochSeconds(headerTimestampRaw);
  const vehicles: BusFeedRecord[] = [];
  let movingCount = 0;
  let routeTaggedCount = 0;

  for (const { id: entityId, vehicle } of rawEntities) {
    const pos = vehicle.position;
    if (!pos) continue;

    const rawLat = pos.lat;
    const rawLng = pos.lng;
    if (
      rawLat === undefined ||
      rawLng === undefined ||
      !Number.isFinite(rawLat) ||
      !Number.isFinite(rawLng)
    ) {
      continue;
    }

    if (
      rawLat < HYD_MIN_LAT ||
      rawLat > HYD_MAX_LAT ||
      rawLng < HYD_MIN_LNG ||
      rawLng > HYD_MAX_LNG
    ) {
      continue;
    }

    const id = (vehicle.vehicle?.id || entityId || '').trim();
    if (!id) continue;

    const rawBearing = pos.bearing;
    const bearing =
      rawBearing !== undefined && Number.isFinite(rawBearing)
        ? round1(((rawBearing % 360) + 360) % 360)
        : 0;

    const rawSpeed = pos.speed;
    const speed =
      rawSpeed !== undefined && Number.isFinite(rawSpeed) && rawSpeed > 0
        ? round2(rawSpeed)
        : 0;

    const tsRaw = normalizeEpochSeconds(vehicle.timestamp ?? 0);
    const ts = tsRaw > 0 ? tsRaw : headerTimestamp;
    const ageSec =
      headerTimestamp > 0 && ts > 0 ? Math.max(0, headerTimestamp - ts) : 0;

    const moving = speed > 0.5;
    if (moving) movingCount++;

    const routeId = vehicle.trip?.routeId?.trim() || undefined;
    if (routeId) routeTaggedCount++;

    const tripId = vehicle.trip?.tripId?.trim() || undefined;
    const stopId = vehicle.stopId?.trim() || undefined;
    const label = vehicle.vehicle?.label?.trim() || undefined;

    const record: BusFeedRecord = {
      id,
      lat: round6(rawLat),
      lng: round6(rawLng),
      bearing,
      speed,
      ts,
      ageSec,
      moving,
    };

    if (routeId) record.routeId = routeId;
    if (tripId) record.tripId = tripId;
    if (stopId) record.stopId = stopId;
    if (label) record.label = label;

    vehicles.push(record);
  }

  return {
    feedTimestamp: headerTimestamp,
    vehicles,
    movingCount,
    routeTaggedCount,
  };
}

export type BusFeedStatus = 'idle' | 'ok' | 'stale' | 'error';

export interface BusFeedHealth {
  busFeedStatus: BusFeedStatus;
  lastFetchAt: number | null;
  lastError: string | null;
}

export interface BusFeedOptions {
  url?: string;
  refreshIntervalMs?: number;
  idleTimeoutMs?: number;
  fetchTimeoutMs?: number;
  staleRetentionMs?: number;
}

interface Snapshot {
  feedTimestamp: number;
  fetchedAt: number;
  count: number;
  movingCount: number;
  routeTaggedCount: number;
  vehicles: BusFeedRecord[];
}

/**
 * Fetches, decodes, filters, and caches TGSRTC GTFS-RT bus positions.
 *
 * Cloud Run idle-friendly design:
 * - Single-flight coalescing ensures concurrent requests share one upstream fetch.
 * - Background polling runs only while viewers have requested /api/buses within
 *   the last 60 seconds; once idle, the interval is cleared so the container can sleep.
 * - On upstream failure, returns `ok: false` with a clear `error` message (served
 *   as HTTP 200 by the API so browsers do not log noisy 503 console errors), while
 *   still including the last good snapshot (`stale: true`) for up to 10 minutes.
 */
export class BusFeedService {
  private readonly url: string;
  private readonly refreshIntervalMs: number;
  private readonly idleTimeoutMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly staleRetentionMs: number;

  private lastGood: Snapshot | null = null;
  private lastError: string | null = null;
  private lastAttemptAt = 0;
  private lastViewerAt = 0;
  private inFlight: Promise<boolean> | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(options: BusFeedOptions = {}) {
    this.url = options.url || process.env.BUS_FEED_URL || DEFAULT_BUS_FEED_URL;
    this.refreshIntervalMs = options.refreshIntervalMs ?? REFRESH_INTERVAL_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
    this.staleRetentionMs = options.staleRetentionMs ?? STALE_RETENTION_MS;
  }

  getHealth(): BusFeedHealth {
    const now = Date.now();
    let busFeedStatus: BusFeedStatus = 'idle';

    if (this.lastError !== null) {
      if (this.lastGood && now - this.lastGood.fetchedAt < this.staleRetentionMs) {
        busFeedStatus = 'stale';
      } else {
        busFeedStatus = 'error';
      }
    } else if (this.lastGood !== null) {
      busFeedStatus = 'ok';
    }

    return {
      busFeedStatus,
      lastFetchAt: this.lastGood ? this.lastGood.fetchedAt : null,
      lastError: this.lastError,
    };
  }

  async getBuses(): Promise<BusFeedResponse> {
    const now = Date.now();
    this.lastViewerAt = now;
    this.ensurePolling();

    const shouldRefresh =
      this.inFlight !== null ||
      this.lastAttemptAt === 0 ||
      now - this.lastAttemptAt >= this.refreshIntervalMs;

    if (!shouldRefresh) {
      return this.buildResponse(true);
    }

    const joinedFresh = await this.refreshOnce();
    return this.buildResponse(!joinedFresh);
  }

  stop(): void {
    this.stopped = true;
    this.stopPolling();
  }

  private ensurePolling(): void {
    if (this.stopped || this.pollTimer !== null) return;
    this.pollTimer = setInterval(() => {
      if (this.stopped) {
        this.stopPolling();
        return;
      }
      if (Date.now() - this.lastViewerAt >= this.idleTimeoutMs) {
        this.stopPolling();
        return;
      }
      void this.refreshOnce();
    }, this.refreshIntervalMs);
    this.pollTimer.unref();
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private refreshOnce(): Promise<boolean> {
    if (this.inFlight !== null) {
      return this.inFlight;
    }

    this.lastAttemptAt = Date.now();
    const promise = this.fetchAndDecode()
      .then(() => true)
      .catch((err: unknown) => {
        const message = formatFetchError(err);
        this.lastError = message;
        return false;
      })
      .finally(() => {
        this.inFlight = null;
      });

    this.inFlight = promise;
    return promise;
  }

  private async fetchAndDecode(): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
    timer.unref();

    try {
      const response = await fetch(this.url, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          Accept: 'application/x-protobuf, application/octet-stream, */*',
          'User-Agent': 'hyderabad-live-3d/1.0',
        },
      });

      if (!response.ok) {
        throw new Error(`Upstream bus feed returned HTTP ${response.status}`);
      }

      const arrayBuffer = await response.arrayBuffer();
      if (arrayBuffer.byteLength === 0) {
        throw new Error('Upstream bus feed returned empty body');
      }

      const decoded = decodeGtfsRtVehiclePositions(new Uint8Array(arrayBuffer));
      const fetchedAt = Date.now();

      this.lastGood = {
        feedTimestamp: decoded.feedTimestamp,
        fetchedAt,
        count: decoded.vehicles.length,
        movingCount: decoded.movingCount,
        routeTaggedCount: decoded.routeTaggedCount,
        vehicles: decoded.vehicles,
      };
      this.lastError = null;
    } finally {
      clearTimeout(timer);
    }
  }

  private buildResponse(cached: boolean): BusFeedResponse {
    const now = Date.now();
    const hasRecentSnapshot =
      this.lastGood !== null && now - this.lastGood.fetchedAt < this.staleRetentionMs;

    if (this.lastError === null && this.lastGood !== null) {
      return {
        ok: true,
        cached,
        feedTimestamp: this.lastGood.feedTimestamp,
        fetchedAt: this.lastGood.fetchedAt,
        count: this.lastGood.count,
        movingCount: this.lastGood.movingCount,
        routeTaggedCount: this.lastGood.routeTaggedCount,
        vehicles: this.lastGood.vehicles,
      };
    }

    if (hasRecentSnapshot && this.lastGood !== null) {
      return {
        ok: false,
        stale: true,
        cached,
        error: this.lastError ?? 'Live bus feed unavailable',
        feedTimestamp: this.lastGood.feedTimestamp,
        fetchedAt: this.lastGood.fetchedAt,
        count: this.lastGood.count,
        movingCount: this.lastGood.movingCount,
        routeTaggedCount: this.lastGood.routeTaggedCount,
        vehicles: this.lastGood.vehicles,
      };
    }

    // Dead feed with no fresh live snapshot: play recorded real backup snapshots (NEVER marked live!)
    const backup = loadRecordedBackup();
    if (backup) {
      const stepSec = Math.max(8, backup.intervalSec || 16);
      const frameIdx = Math.floor(now / (stepSec * 1000)) % backup.frames.length;
      const frame = backup.frames[frameIdx];
      let movingCount = 0;
      let routeTaggedCount = 0;
      const vehicles: BusFeedRecord[] = frame.vehicles.map((t) => {
        const moving = t[9] === 1;
        if (moving) movingCount++;
        if (t[6]) routeTaggedCount++;
        return {
          id: t[0],
          lat: t[1],
          lng: t[2],
          bearing: t[3],
          speed: t[4],
          ts: frame.feedTs - t[5],
          ageSec: t[5],
          routeId: t[6] || undefined,
          stopId: t[7] || undefined,
          label: t[8] || undefined,
          moving,
        };
      });
      return {
        ok: false,
        stale: false,
        recorded: true,
        recordedAt: backup.recordedAt,
        cached: true,
        error: this.lastError ?? 'Live bus feed unavailable',
        feedTimestamp: frame.feedTs,
        fetchedAt: now,
        count: vehicles.length,
        movingCount,
        routeTaggedCount,
        vehicles,
      };
    }

    return {
      ok: false,
      stale: false,
      cached,
      error: this.lastError ?? 'Live bus feed unavailable',
      feedTimestamp: 0,
      fetchedAt: 0,
      count: 0,
      movingCount: 0,
      routeTaggedCount: 0,
      vehicles: [],
    };
  }
}

function formatFetchError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'AbortError') {
      return `Live bus feed timed out after ${FETCH_TIMEOUT_MS}ms`;
    }
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) {
      return `Live bus feed error: ${err.message} (${cause.message})`;
    }
    return `Live bus feed error: ${err.message}`;
  }
  return `Live bus feed error: ${String(err)}`;
}
