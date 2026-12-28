import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(REPO_ROOT, 'public', 'data');
const TMP_DIR = path.join(os.tmpdir(), 'hyd-prepare');
const REFRESH = process.argv.includes('--refresh');
const METRO_ONLY = process.argv.includes('--metro-only');

const URLS = {
  metro: 'https://raw.githubusercontent.com/reclaimchennai/India_GTFS/HEAD/telangana/hyderabad/metro.zip',
  bus: 'https://raw.githubusercontent.com/reclaimchennai/India_GTFS/HEAD/telangana/hyderabad/bus.zip',
  tgsrtc: 'https://raw.githubusercontent.com/reclaimchennai/India_GTFS/HEAD/telangana/tgsrtc.zip',
  mmts: 'https://drive.google.com/uc?export=download&id=1Hiv3FLp40cLXPPi9Ne8rO8m1W9hjBPs3',
  liveBus: 'https://maps.reclaim.city/tgsrtc/rt/vehicle_positions.pb',
};

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const HYD_BBOX = [78.15, 17.15, 78.75, 17.65]; // minLng, minLat, maxLng, maxLat
const STOP_META_BBOX = [78.10, 17.10, 78.80, 17.70];
const MMTS_CORE_BBOX = [78.20, 17.25, 78.65, 17.60];

const USER_AGENT = 'hyderabad-live-3d-prep/1.0';
const EARTH_R = 6371000;
const DEG_TO_RAD = Math.PI / 180;

function haversineM(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLng = (lng2 - lng1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Fast local planar distance approximation in meters around Hyderabad */
function approxDistM(lat1, lng1, lat2, lng2) {
  const cosLat = Math.cos(((lat1 + lat2) * 0.5) * DEG_TO_RAD);
  const dx = (lng2 - lng1) * 111319.5 * cosLat;
  const dy = (lat2 - lat1) * 110574;
  return Math.hypot(dx, dy);
}

/** Point-to-segment distance in meters using local planar projection */
function pointToSegmentDistM(pLat, pLng, aLat, aLng, bLat, bLng) {
  const cosLat = Math.cos(pLat * DEG_TO_RAD);
  const sx = 111319.5 * cosLat;
  const sy = 110574;
  const ax = (aLng - pLng) * sx;
  const ay = (aLat - pLat) * sy;
  const bx = (bLng - pLng) * sx;
  const by = (bLat - pLat) * sy;
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy;
  if (len2 === 0) return Math.hypot(ax, ay);
  let t = -(ax * vx + ay * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(ax + t * vx, ay + t * vy);
}

/** Project point onto segment [a, b], returning { distM, t } */
function projectPointOnSegment(pLat, pLng, aLat, aLng, bLat, bLng) {
  const cosLat = Math.cos(pLat * DEG_TO_RAD);
  const sx = 111319.5 * cosLat;
  const sy = 110574;
  const ax = (aLng - pLng) * sx;
  const ay = (aLat - pLat) * sy;
  const bx = (bLng - pLng) * sx;
  const by = (bLat - pLat) * sy;
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy;
  if (len2 === 0) return { distM: Math.hypot(ax, ay), t: 0 };
  let t = -(ax * vx + ay * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  return { distM: Math.hypot(ax + t * vx, ay + t * vy), t };
}

/** Ramer-Douglas-Peucker simplification for [lng, lat] polylines */
function rdpSimplify(coords, toleranceM) {
  if (coords.length <= 2 || toleranceM <= 0) return coords;
  const keep = new Uint8Array(coords.length);
  keep[0] = 1;
  keep[coords.length - 1] = 1;
  const stack = [[0, coords.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop();
    if (end - start <= 1) continue;
    const [aLng, aLat] = coords[start];
    const [bLng, bLat] = coords[end];
    let maxDist = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const [pLng, pLat] = coords[i];
      const d = pointToSegmentDistM(pLat, pLng, aLat, aLng, bLat, bLng);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = i;
      }
    }
    if (maxDist > toleranceM && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }
  const out = [];
  for (let i = 0; i < coords.length; i++) {
    if (keep[i]) out.push(coords[i]);
  }
  return out;
}

function round(n, decimals = 5) {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function parseTimeSec(str) {
  const parts = str.trim().split(':');
  if (parts.length < 2) return 0;
  return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2] || 0);
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (c === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

function parseCsv(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/);
  if (lines.length === 0) return [];
  const header = parseCsvLine(lines[0]).map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    const cols = parseCsvLine(line);
    const obj = {};
    for (let j = 0; j < header.length; j++) {
      obj[header[j]] = cols[j] !== undefined ? cols[j].trim() : '';
    }
    rows.push(obj);
  }
  return rows;
}

/** Stream-like line iteration over a large CSV without allocating row objects */
function iterateCsv(filePath, onRow) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const len = raw.length;
  let pos = 0;
  let header = null;
  let colMap = null;
  while (pos < len) {
    let end = raw.indexOf('\n', pos);
    if (end === -1) end = len;
    let line = raw.slice(pos, end);
    pos = end + 1;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) continue;
    const cols = parseCsvLine(line);
    if (!header) {
      header = cols.map((h) => h.trim());
      colMap = {};
      for (let i = 0; i < header.length; i++) colMap[header[i]] = i;
      continue;
    }
    onRow(cols, colMap);
  }
}

async function downloadFile(url, dest, force = false) {
  if (!force && fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    return;
  }
  console.log(`Downloading ${path.basename(dest)} ...`);
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) throw new Error(`Empty response from ${url}`);
  fs.writeFileSync(dest, buf);
  console.log(`  saved ${path.basename(dest)} (${buf.length} bytes)`);
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    execFileSync('tar', ['-xf', zipPath, '-C', destDir], { stdio: 'pipe' });
  } else {
    execFileSync('unzip', ['-o', '-q', zipPath, '-d', destDir], { stdio: 'pipe' });
  }
}

async function fetchOsmRail(outPath) {
  if (!REFRESH && fs.existsSync(outPath) && fs.statSync(outPath).size > 1000) {
    return JSON.parse(fs.readFileSync(outPath, 'utf8'));
  }
  const query =
    '[out:json][timeout:60];way["railway"="rail"]["service"!~"yard|siding|spur"](17.20,78.20,17.76,79.20);(._;>;);out skel qt;';
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      console.log(`Fetching OSM railway=rail from ${endpoint} ...`);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'User-Agent': USER_AGENT,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'data=' + encodeURIComponent(query),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed.elements) || parsed.elements.length === 0) {
        throw new Error('Overpass returned empty elements');
      }
      fs.writeFileSync(outPath, text);
      console.log(`  saved mmts-rail.json (${text.length} bytes, ${parsed.elements.length} elements)`);
      return parsed;
    } catch (err) {
      console.warn(`  Overpass failed (${endpoint}): ${err.message}`);
    }
  }
  throw new Error('All Overpass endpoints failed');
}

function inBbox(lng, lat, bbox) {
  return lng >= bbox[0] && lng <= bbox[2] && lat >= bbox[1] && lat <= bbox[3];
}

function computeCumDist(coords) {
  const cum = [0];
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    total += haversineM(coords[i - 1][1], coords[i - 1][0], coords[i][1], coords[i][0]);
    cum.push(round(total, 1));
  }
  return { cumDistM: cum, totalLengthM: round(total, 1) };
}

/** Monotonically project stops onto a shape's cumulative distance */
function projectStopsMonotonic(shape, stopCoords) {
  const { coords, cumDistM } = shape;
  const dists = [];
  let minSegIdx = 0;
  let prevDist = 0;
  for (const [lng, lat] of stopCoords) {
    let bestDist = Infinity;
    let bestAlong = prevDist;
    let bestSegIdx = minSegIdx;
    for (let i = minSegIdx; i < coords.length - 1; i++) {
      const a = coords[i];
      const b = coords[i + 1];
      const { distM, t } = projectPointOnSegment(lat, lng, a[1], a[0], b[1], b[0]);
      const along = cumDistM[i] + t * (cumDistM[i + 1] - cumDistM[i]);
      if (along < prevDist - 5) continue;
      if (distM < bestDist) {
        bestDist = distM;
        bestAlong = along;
        bestSegIdx = i;
      }
      // If we already passed a very close match and are moving far away, stop searching early
      if (bestDist < 120 && distM > bestDist + 1500 && along > prevDist + 2000) break;
    }
    const clamped = Math.max(prevDist, Math.min(shape.totalLengthM, bestAlong));
    dists.push(Math.round(clamped));
    prevDist = clamped;
    minSegIdx = bestSegIdx;
  }
  // Ensure integer stopDistsM are strictly non-decreasing (and monotonic when distinct)
  for (let i = 1; i < dists.length; i++) {
    if (dists[i] <= dists[i - 1]) {
      dists[i] = Math.min(Math.round(shape.totalLengthM), dists[i - 1] + 1);
    }
  }
  return dists;
}

/* =========================== 1. METRO =========================== */

function buildMetro(metroDir) {
  console.log('\n--- Building Metro dataset ---');
  const routesRows = parseCsv(path.join(metroDir, 'routes.txt'));
  const stopsRows = parseCsv(path.join(metroDir, 'stops.txt'));
  const shapesRows = parseCsv(path.join(metroDir, 'shapes.txt'));
  const tripsRows = parseCsv(path.join(metroDir, 'trips.txt'));
  const stopTimesRows = parseCsv(path.join(metroDir, 'stop_times.txt'));
  const freqRows = parseCsv(path.join(metroDir, 'frequencies.txt'));
  const transRows = parseCsv(path.join(metroDir, 'translations.txt'));

  // Telugu stop names
  const teByRecord = new Map();
  for (const r of transRows) {
    if (r.table_name === 'stops' && r.field_name === 'stop_name' && r.language === 'te' && r.translation) {
      teByRecord.set(r.record_id, r.translation);
    }
  }

  // Lines
  const lines = routesRows.map((r) => ({
    id: r.route_id,
    shortName: r.route_short_name,
    name: r.route_long_name,
    color: r.route_color.startsWith('#') ? r.route_color : `#${r.route_color}`,
    textColor: r.route_text_color.startsWith('#') ? r.route_text_color : `#${r.route_text_color}`,
  }));

  // Stations (parent mapping)
  const parentOf = new Map();
  const platformsByParent = new Map();
  const stationMap = new Map();

  for (const s of stopsRows) {
    if (s.parent_station) {
      parentOf.set(s.stop_id, s.parent_station);
      if (!platformsByParent.has(s.parent_station)) platformsByParent.set(s.parent_station, []);
      platformsByParent.get(s.parent_station).push(s.stop_id);
    }
  }

  for (const s of stopsRows) {
    if (s.parent_station) continue; // skip child platform rows
    const id = s.stop_id;
    const platformIds = (platformsByParent.get(id) || []).sort();
    let nameTe = teByRecord.get(id);
    if (!nameTe) {
      for (const pid of platformIds) {
        if (teByRecord.has(pid)) {
          nameTe = teByRecord.get(pid);
          break;
        }
      }
    }
    stationMap.set(id, {
      id,
      name: s.stop_name,
      ...(nameTe ? { nameTe } : {}),
      lng: round(Number(s.stop_lon), 6),
      lat: round(Number(s.stop_lat), 6),
      lines: new Set(),
      isInterchange: s.location_type === '1' || platformIds.length > 0,
      platformIds,
    });
  }

  // Shapes
  const shapePtsMap = new Map();
  for (const s of shapesRows) {
    if (!shapePtsMap.has(s.shape_id)) shapePtsMap.set(s.shape_id, []);
    shapePtsMap.get(s.shape_id).push({
      seq: Number(s.shape_pt_sequence),
      lng: round(Number(s.shape_pt_lon), 6),
      lat: round(Number(s.shape_pt_lat), 6),
    });
  }

  const shapeMeta = new Map();
  for (const t of tripsRows) {
    if (!shapeMeta.has(t.shape_id)) {
      shapeMeta.set(t.shape_id, {
        routeId: t.route_id,
        directionId: Number(t.direction_id || 0),
      });
    }
  }

  const shapes = [];
  const shapeById = new Map();
  for (const [id, pts] of shapePtsMap.entries()) {
    pts.sort((a, b) => a.seq - b.seq);
    const coords = pts.map((p) => [p.lng, p.lat]);
    const { cumDistM, totalLengthM } = computeCumDist(coords);
    const meta = shapeMeta.get(id) || { routeId: '', directionId: 0 };
    const shape = {
      id,
      routeId: meta.routeId,
      directionId: meta.directionId,
      coords,
      cumDistM,
      totalLengthM,
    };
    shapes.push(shape);
    shapeById.set(id, shape);
  }
  shapes.sort((a, b) => a.routeId.localeCompare(b.routeId) || a.directionId - b.directionId);

  // Stop times grouped by trip
  const stopTimesByTrip = new Map();
  for (const st of stopTimesRows) {
    if (!stopTimesByTrip.has(st.trip_id)) stopTimesByTrip.set(st.trip_id, []);
    stopTimesByTrip.get(st.trip_id).push({
      seq: Number(st.stop_sequence),
      stopId: parentOf.get(st.stop_id) || st.stop_id,
      arrSec: parseTimeSec(st.arrival_time),
      depSec: parseTimeSec(st.departure_time),
    });
  }
  for (const arr of stopTimesByTrip.values()) {
    arr.sort((a, b) => a.seq - b.seq);
  }

  // Frequencies grouped by trip_id
  const freqByTrip = new Map();
  for (const f of freqRows) {
    if (!freqByTrip.has(f.trip_id)) freqByTrip.set(f.trip_id, []);
    freqByTrip.get(f.trip_id).push({
      startSec: parseTimeSec(f.start_time),
      endSec: parseTimeSec(f.end_time),
      headwaySec: Number(f.headway_secs),
    });
  }

  // Cache stopDistsM per shapeId + stopIds signature
  const stopDistCache = new Map();
  function getStopDists(shapeId, stopIds) {
    const key = `${shapeId}|${stopIds.join(',')}`;
    if (stopDistCache.has(key)) return stopDistCache.get(key);
    const shape = shapeById.get(shapeId);
    const coords = stopIds.map((sid) => {
      const st = stationMap.get(sid);
      return [st.lng, st.lat];
    });
    const dists = projectStopsMonotonic(shape, coords);
    stopDistCache.set(key, dists);
    return dists;
  }

  // Expand trips into deduplicated patterns + compact trip tuples
  const SERVICE_TO_IDX = { MF: 0, SA: 1, SU: 2 };
  const patterns = [];
  const patternIdxByKey = new Map();
  const trips = [];
  let freqRowsExpanded = 0;
  let freqTripsGenerated = 0;
  const serviceCounts = {};

  function getOrCreatePattern(routeId, directionId, headsign, shapeId, stopIds, stopDistsM, arrOffsets, depOffsets) {
    const key = JSON.stringify([routeId, directionId, headsign, shapeId, stopIds, stopDistsM, arrOffsets, depOffsets]);
    let idx = patternIdxByKey.get(key);
    if (idx === undefined) {
      idx = patterns.length;
      patterns.push({
        routeId,
        directionId,
        headsign,
        shapeId,
        stopIds,
        stopDistsM,
        arrOffsets,
        depOffsets,
      });
      patternIdxByKey.set(key, idx);
    }
    return idx;
  }

  for (const t of tripsRows) {
    const serviceId = t.service_id;
    const serviceIdx = SERVICE_TO_IDX[serviceId];
    if (serviceIdx === undefined) continue;
    const sts = stopTimesByTrip.get(t.trip_id);
    if (!sts || sts.length < 2) continue;

    const stopIds = sts.map((s) => s.stopId);
    for (const sid of stopIds) {
      const st = stationMap.get(sid);
      if (st) st.lines.add(t.route_id);
    }
    const stopDistsM = getStopDists(t.shape_id, stopIds);
    const baseArr = sts.map((s) => s.arrSec);
    const baseDep = sts.map((s) => s.depSec);
    const baseStart = baseArr[0];
    const relArr = baseArr.map((v) => v - baseStart);
    const relDep = baseDep.map((v) => v - baseStart);
    const patternIdx = getOrCreatePattern(
      t.route_id,
      Number(t.direction_id || 0),
      t.trip_headsign,
      t.shape_id,
      stopIds,
      stopDistsM,
      relArr,
      relDep
    );

    const freqs = freqByTrip.get(t.trip_id);
    if (freqs && freqs.length > 0) {
      for (const f of freqs) {
        freqRowsExpanded++;
        for (let dep = f.startSec; dep <= f.endSec; dep += f.headwaySec) {
          const hh = String(Math.floor(dep / 3600)).padStart(2, '0');
          const mm = String(Math.floor((dep % 3600) / 60)).padStart(2, '0');
          const ss = dep % 60;
          const timeTag = ss === 0 ? `${hh}${mm}` : `${hh}${mm}${String(ss).padStart(2, '0')}`;
          trips.push([`${t.trip_id}-${timeTag}`, patternIdx, serviceIdx, dep]);
          const ck = `${t.route_id}:${serviceId}`;
          serviceCounts[ck] = (serviceCounts[ck] || 0) + 1;
          freqTripsGenerated++;
        }
      }
    } else {
      trips.push([t.trip_id, patternIdx, serviceIdx, baseStart]);
      const ck = `${t.route_id}:${serviceId}`;
      serviceCounts[ck] = (serviceCounts[ck] || 0) + 1;
    }
  }

  trips.sort((a, b) => {
    const patA = patterns[a[1]];
    const patB = patterns[b[1]];
    return (a[3] + patA.depOffsets[0]) - (b[3] + patB.depOffsets[0]) || patA.routeId.localeCompare(patB.routeId);
  });

  const stations = [...stationMap.values()]
    .map((s) => {
      const lines = [...s.lines].sort();
      return {
        ...s,
        lines,
        isInterchange: s.isInterchange || lines.length > 1,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  // Stats
  const teCount = stations.filter((s) => !!s.nameTe).length;
  console.log(`  Lines: ${lines.length}, Shapes: ${shapes.length}, Stations: ${stations.length} (${teCount} with Telugu)`);
  console.log(`  Patterns: ${patterns.length}`);
  console.log(`  Frequency rows expanded: ${freqRowsExpanded} -> ${freqTripsGenerated} concrete trips`);
  console.log(`  Total trips: ${trips.length}`, serviceCounts);

  return {
    dataset: {
      version: '2026-12',
      source: 'Hyderabad Metro GTFS (reclaim.city)',
      lines,
      shapes,
      stations,
      patterns,
      trips,
    },
    stats: { counts: serviceCounts, patternCount: patterns.length, freqRowsExpanded, freqTripsGenerated, totalTrips: trips.length, stationCount: stations.length, teCount },
  };
}

/* ==================== PURE-JS GTFS-RT DECODER ==================== */

function decodeLiveBusFeed(buf) {
  let pos = 0;
  const len = buf.length;

  function readVarint() {
    let result = 0n;
    let shift = 0n;
    while (pos < len) {
      const b = buf[pos++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
    }
    return result;
  }

  function skip(wireType) {
    if (wireType === 0) readVarint();
    else if (wireType === 1) pos += 8;
    else if (wireType === 2) {
      const l = Number(readVarint());
      pos += l;
    } else if (wireType === 5) pos += 4;
    else throw new Error(`Unknown protobuf wireType ${wireType}`);
  }

  function readMessage(end, handler) {
    while (pos < end) {
      const tag = readVarint();
      const field = Number(tag >> 3n);
      const wt = Number(tag & 7n);
      handler(field, wt);
    }
  }

  function readTripDescriptor(end) {
    let routeId = '';
    readMessage(end, (f, wt) => {
      if (f === 5 && wt === 2) {
        const l = Number(readVarint());
        routeId = buf.toString('utf8', pos, pos + l);
        pos += l;
      } else {
        skip(wt);
      }
    });
    return routeId;
  }

  function readPosition(end) {
    let lat = NaN;
    let lng = NaN;
    let speed = 0;
    readMessage(end, (f, wt) => {
      if (f === 1 && wt === 5) {
        lat = buf.readFloatLE(pos);
        pos += 4;
      } else if (f === 2 && wt === 5) {
        lng = buf.readFloatLE(pos);
        pos += 4;
      } else if (f === 5 && wt === 5) {
        speed = buf.readFloatLE(pos);
        pos += 4;
      } else {
        skip(wt);
      }
    });
    return { lat, lng, speed };
  }

  function readVehiclePosition(end) {
    let routeId = '';
    let stopId = '';
    let posData = { lat: NaN, lng: NaN, speed: 0 };
    readMessage(end, (f, wt) => {
      if (f === 1 && wt === 2) {
        const l = Number(readVarint());
        routeId = readTripDescriptor(pos + l);
      } else if (f === 2 && wt === 2) {
        const l = Number(readVarint());
        posData = readPosition(pos + l);
      } else if (f === 7 && wt === 2) {
        const l = Number(readVarint());
        stopId = buf.toString('utf8', pos, pos + l);
        pos += l;
      } else {
        skip(wt);
      }
    });
    return { ...posData, routeId, stopId };
  }

  function readEntity(end) {
    let v = null;
    readMessage(end, (f, wt) => {
      if (f === 4 && wt === 2) {
        const l = Number(readVarint());
        v = readVehiclePosition(pos + l);
      } else {
        skip(wt);
      }
    });
    return v;
  }

  const vehicles = [];
  readMessage(len, (f, wt) => {
    if (f === 2 && wt === 2) {
      const l = Number(readVarint());
      const v = readEntity(pos + l);
      if (v && Number.isFinite(v.lat) && Number.isFinite(v.lng)) {
        if (inBbox(v.lng, v.lat, HYD_BBOX)) {
          vehicles.push(v);
        }
      }
    } else {
      skip(wt);
    }
  });
  return vehicles;
}

/* ==================== 2. BUS ROADS & META ==================== */

function collectShapesClipped(shapesPath, bbox, requireClip = false) {
  const shapesById = new Map();
  iterateCsv(shapesPath, (cols, cm) => {
    const id = cols[cm.shape_id];
    const lat = Number(cols[cm.shape_pt_lat]);
    const lng = Number(cols[cm.shape_pt_lon]);
    const seq = Number(cols[cm.shape_pt_sequence]);
    if (!id || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (requireClip && !inBbox(lng, lat, bbox)) {
      // Split polyline on exit by pushing null marker if shape already started
      const existing = shapesById.get(id);
      if (existing && existing.length > 0 && existing[existing.length - 1] !== null) {
        existing.push(null);
      }
      return;
    }
    if (!inBbox(lng, lat, bbox)) return;
    if (!shapesById.has(id)) shapesById.set(id, []);
    shapesById.get(id).push([seq, lng, lat]);
  });

  const polylines = [];
  for (const pts of shapesById.values()) {
    let seg = [];
    for (const p of pts) {
      if (p === null) {
        if (seg.length >= 2) {
          seg.sort((a, b) => a[0] - b[0]);
          polylines.push(seg.map((x) => [x[1], x[2]]));
        }
        seg = [];
      } else {
        seg.push(p);
      }
    }
    if (seg.length >= 2) {
      seg.sort((a, b) => a[0] - b[0]);
      polylines.push(seg.map((x) => [x[1], x[2]]));
    }
  }
  return { polylines, sourceShapeCount: shapesById.size };
}

function buildBusRoads(busDir, tgsrtcDir, liveVehicles) {
  console.log('\n--- Building Bus Road Graph ---');
  // Collect bus.zip city shapes + clipped tgsrtc.zip shapes
  const city = collectShapesClipped(path.join(busDir, 'shapes.txt'), HYD_BBOX, false);
  const regional = collectShapesClipped(path.join(tgsrtcDir, 'shapes.txt'), HYD_BBOX, true);
  console.log(`  City shapes: ${city.sourceShapeCount} (${city.polylines.length} polylines)`);
  console.log(`  Regional clipped shapes: ${regional.sourceShapeCount} (${regional.polylines.length} polylines)`);

  // Check for huge jumps inside clipped regional segments (where a shape exited and re-entered at a gap)
  const allPolylines = [];
  for (const poly of [...city.polylines, ...regional.polylines]) {
    let cur = [poly[0]];
    for (let i = 1; i < poly.length; i++) {
      const d = approxDistM(poly[i - 1][1], poly[i - 1][0], poly[i][1], poly[i][0]);
      if (d > 1500) {
        if (cur.length >= 2) allPolylines.push(cur);
        cur = [poly[i]];
      } else {
        cur.push(poly[i]);
      }
    }
    if (cur.length >= 2) allPolylines.push(cur);
  }

  // Simplify polylines with RDP then quantize/merge vertices to a compact grid
  // 0.00025 deg ≈ 26-28m cell keeps graph comfortably <= 1.5 MB while crisp at zoom 17
  const CELL_DEG = 0.00025;
  const RDP_TOL_M = 16;

  const cellToNode = new Map();
  const nodeSumLng = [];
  const nodeSumLat = [];
  const nodeCnt = [];

  function getOrCreateNode(lng, lat) {
    const cx = Math.floor(lng / CELL_DEG);
    const cy = Math.floor(lat / CELL_DEG);
    const key = (cx + 1000000) * 2000000 + (cy + 1000000);
    let id = cellToNode.get(key);
    if (id === undefined) {
      id = nodeCnt.length;
      cellToNode.set(key, id);
      nodeSumLng.push(lng);
      nodeSumLat.push(lat);
      nodeCnt.push(1);
    } else {
      nodeSumLng[id] += lng;
      nodeSumLat[id] += lat;
      nodeCnt[id] += 1;
    }
    return id;
  }

  const edgeSet = new Set();
  const rawEdges = [];

  for (const poly of allPolylines) {
    const simplified = rdpSimplify(poly, RDP_TOL_M);
    let prev = getOrCreateNode(simplified[0][0], simplified[0][1]);
    for (let i = 1; i < simplified.length; i++) {
      const curr = getOrCreateNode(simplified[i][0], simplified[i][1]);
      if (curr === prev) continue;
      const u = prev < curr ? prev : curr;
      const v = prev < curr ? curr : prev;
      // Avoid collision using BigInt-free packing (node count < 65536 -> safe up to 6.7e7)
      const ek = u * 1000000 + v;
      if (!edgeSet.has(ek)) {
        edgeSet.add(ek);
        rawEdges.push([u, v]);
      }
      prev = curr;
    }
  }

  // Finalize averaged node positions rounded to 5 decimal places
  const nodeCount = nodeCnt.length;
  const nodes = new Array(nodeCount * 2);
  for (let i = 0; i < nodeCount; i++) {
    nodes[i * 2] = round(nodeSumLng[i] / nodeCnt[i], 5);
    nodes[i * 2 + 1] = round(nodeSumLat[i] / nodeCnt[i], 5);
  }

  const edges = new Array(rawEdges.length * 4);
  for (let i = 0; i < rawEdges.length; i++) {
    const [u, v] = rawEdges[i];
    const d = Math.max(
      1,
      Math.round(approxDistM(nodes[u * 2 + 1], nodes[u * 2], nodes[v * 2 + 1], nodes[v * 2]))
    );
    edges[i * 4] = u;
    edges[i * 4 + 1] = v;
    edges[i * 4 + 2] = d;
    edges[i * 4 + 3] = 0; // undirected road segment
  }

  // Validate snapping against live moving Hyderabad buses
  const snapStats = validateBusSnap(nodes, edges, liveVehicles);
  console.log(`  Nodes: ${nodeCount}, Edges: ${rawEdges.length}`);
  console.log(
    `  Live moving-bus snap (${snapStats.movingCount} moving / ${snapStats.totalCount} total): ` +
      `<=80m: ${snapStats.pct80}% (${snapStats.within80}), <=150m: ${snapStats.pct150}% (${snapStats.within150}), median: ${snapStats.medianM}m`
  );

  return {
    dataset: {
      bbox: HYD_BBOX,
      nodes,
      edges,
      stats: {
        nodeCount,
        edgeCount: rawEdges.length,
        sourceShapes: city.sourceShapeCount + regional.sourceShapeCount,
      },
    },
    snapStats,
  };
}

function validateBusSnap(nodes, edges, vehicles) {
  const moving = vehicles.filter((v) => v.speed > 0.5);
  if (moving.length === 0) {
    return { totalCount: vehicles.length, movingCount: 0, within80: 0, within150: 0, pct80: 0, pct150: 0, medianM: 0 };
  }

  // Build spatial grid of edge midpoints/bboxes for fast nearest-edge lookup
  const GRID = 0.005; // ~550m cells
  const grid = new Map();
  const edgeCount = edges.length / 4;
  for (let ei = 0; ei < edgeCount; ei++) {
    const u = edges[ei * 4];
    const v = edges[ei * 4 + 1];
    const aLng = nodes[u * 2], aLat = nodes[u * 2 + 1];
    const bLng = nodes[v * 2], bLat = nodes[v * 2 + 1];
    const minX = Math.floor(Math.min(aLng, bLng) / GRID);
    const maxX = Math.floor(Math.max(aLng, bLng) / GRID);
    const minY = Math.floor(Math.min(aLat, bLat) / GRID);
    const maxY = Math.floor(Math.max(aLat, bLat) / GRID);
    for (let gx = minX; gx <= maxX; gx++) {
      for (let gy = minY; gy <= maxY; gy++) {
        const k = `${gx},${gy}`;
        let list = grid.get(k);
        if (!list) { list = []; grid.set(k, list); }
        list.push(ei);
      }
    }
  }

  const dists = [];
  let within80 = 0;
  let within150 = 0;
  for (const v of moving) {
    const cx = Math.floor(v.lng / GRID);
    const cy = Math.floor(v.lat / GRID);
    let best = Infinity;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = grid.get(`${cx + dx},${cy + dy}`);
        if (!list) continue;
        for (const ei of list) {
          const u = edges[ei * 4];
          const w = edges[ei * 4 + 1];
          const d = pointToSegmentDistM(
            v.lat, v.lng,
            nodes[u * 2 + 1], nodes[u * 2],
            nodes[w * 2 + 1], nodes[w * 2]
          );
          if (d < best) best = d;
        }
      }
    }
    dists.push(best);
    if (best <= 80) within80++;
    if (best <= 150) within150++;
  }
  dists.sort((a, b) => a - b);
  const medianM = round(dists[Math.floor(dists.length / 2)], 1);
  return {
    totalCount: vehicles.length,
    movingCount: moving.length,
    within80,
    within150,
    pct80: round((within80 / moving.length) * 100, 1),
    pct150: round((within150 / moving.length) * 100, 1),
    medianM,
  };
}

function buildBusMeta(busDir, tgsrtcDir, liveVehicles) {
  console.log('\n--- Building Bus Meta dataset ---');
  const liveRouteIds = new Set(liveVehicles.map((v) => v.routeId).filter(Boolean));
  const liveStopIds = new Set(liveVehicles.map((v) => v.stopId).filter(Boolean));

  const routes = {};
  const tgRoutes = parseCsv(path.join(tgsrtcDir, 'routes.txt'));
  for (const r of tgRoutes) {
    if (r.route_id.startsWith('tgc-') || liveRouteIds.has(r.route_id)) {
      routes[r.route_id] = [
        r.route_short_name || '',
        (r.route_long_name || '').replace(/\s+/g, ' ').trim(),
      ];
    }
  }

  const stops = {};
  const tgStops = parseCsv(path.join(tgsrtcDir, 'stops.txt'));
  for (const s of tgStops) {
    const lat = Number(s.stop_lat);
    const lng = Number(s.stop_lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (!inBbox(lng, lat, STOP_META_BBOX)) continue;
    stops[s.stop_id] = [
      (s.stop_name || '').replace(/\s+/g, ' ').trim(),
      round(lat, 5),
      round(lng, 5),
    ];
  }

  // Thin bus.zip city stops on ~200m grid & deduplicate names within nearby cells
  const CITY_CELL_DEG = 0.0022; // ~240m cell -> ~1,500-2,000 representative stops
  const usedCells = new Set();
  const seenNames = new Map();
  const cityStops = [];
  const busStops = parseCsv(path.join(busDir, 'stops.txt'));
  for (const s of busStops) {
    const lat = Number(s.stop_lat);
    const lng = Number(s.stop_lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (!inBbox(lng, lat, HYD_BBOX)) continue;
    const name = (s.stop_name || '').replace(/\s+/g, ' ').trim();
    if (!name) continue;
    const cx = Math.floor(lng / CITY_CELL_DEG);
    const cy = Math.floor(lat / CITY_CELL_DEG);
    const cellKey = `${cx},${cy}`;
    if (usedCells.has(cellKey)) continue;
    const prev = seenNames.get(name.toLowerCase());
    if (prev && approxDistM(lat, lng, prev[0], prev[1]) < 450) continue;
    usedCells.add(cellKey);
    seenNames.set(name.toLowerCase(), [lat, lng]);
    cityStops.push([name, round(lat, 5), round(lng, 5)]);
  }

  console.log(`  Routes: ${Object.keys(routes).length}, Stops (tgc/live in box): ${Object.keys(stops).length}, City stops: ${cityStops.length}`);
  const liveRoutesMatched = [...liveRouteIds].filter((id) => routes[id]).length;
  const liveStopsMatched = [...liveStopIds].filter((id) => stops[id]).length;
  console.log(`  Live match: routes ${liveRoutesMatched}/${liveRouteIds.size}, stops ${liveStopsMatched}/${liveStopIds.size}`);

  return { routes, stops, cityStops };
}

/* =========================== 3. MMTS =========================== */

class MinHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(node, dist) {
    const a = this.a;
    a.push([dist, node]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      const n = a.length;
      while (true) {
        let s = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < n && a[l][0] < a[s][0]) s = l;
        if (r < n && a[r][0] < a[s][0]) s = r;
        if (s === i) break;
        [a[i], a[s]] = [a[s], a[i]];
        i = s;
      }
    }
    return top;
  }
}

function buildMmts(mmtsDir, osmData) {
  console.log('\n--- Building MMTS dataset ---');
  const stopsRows = parseCsv(path.join(mmtsDir, 'stops.txt'));
  const routesRows = parseCsv(path.join(mmtsDir, 'routes.txt'));
  const calRows = parseCsv(path.join(mmtsDir, 'calendar.txt'));
  const tripsRows = parseCsv(path.join(mmtsDir, 'trips.txt'));
  const stopTimesRows = parseCsv(path.join(mmtsDir, 'stop_times.txt'));

  // Build OSM rail graph
  const osmNodes = new Map();
  for (const el of osmData.elements) {
    if (el.type === 'node') {
      osmNodes.set(el.id, [el.lon, el.lat]);
    }
  }

  const adj = new Map();
  const usedNodes = new Set();
  function addEdge(u, v) {
    const a = osmNodes.get(u);
    const b = osmNodes.get(v);
    if (!a || !b) return;
    const d = approxDistM(a[1], a[0], b[1], b[0]);
    if (!adj.has(u)) adj.set(u, []);
    if (!adj.has(v)) adj.set(v, []);
    adj.get(u).push([v, d]);
    adj.get(v).push([u, d]);
    usedNodes.add(u);
    usedNodes.add(v);
  }

  let wayCount = 0;
  for (const el of osmData.elements) {
    if (el.type === 'way' && Array.isArray(el.nodes) && el.nodes.length >= 2) {
      wayCount++;
      for (let i = 1; i < el.nodes.length; i++) {
        addEdge(el.nodes[i - 1], el.nodes[i]);
      }
    }
  }

  // Find connected components and bridge tiny <30m gaps
  const compOf = new Map();
  const compNodes = [];
  let compId = 0;
  for (const start of usedNodes) {
    if (compOf.has(start)) continue;
    const q = [start];
    compOf.set(start, compId);
    const list = [start];
    while (q.length > 0) {
      const u = q.pop();
      for (const [v] of adj.get(u) || []) {
        if (!compOf.has(v)) {
          compOf.set(v, compId);
          q.push(v);
          list.push(v);
        }
      }
    }
    compNodes.push(list);
    compId++;
  }

  // Spatial grid for bridging gaps between different components
  const BRIDGE_CELL = 0.0005; // ~55m
  const nodeGrid = new Map();
  for (const id of usedNodes) {
    const [lng, lat] = osmNodes.get(id);
    const k = `${Math.floor(lng / BRIDGE_CELL)},${Math.floor(lat / BRIDGE_CELL)}`;
    let list = nodeGrid.get(k);
    if (!list) { list = []; nodeGrid.set(k, list); }
    list.push(id);
  }

  let bridges30 = 0;
  const bridgedPairs = new Set();
  for (const u of usedNodes) {
    const [lng, lat] = osmNodes.get(u);
    const cx = Math.floor(lng / BRIDGE_CELL);
    const cy = Math.floor(lat / BRIDGE_CELL);
    const cu = compOf.get(u);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = nodeGrid.get(`${cx + dx},${cy + dy}`);
        if (!list) continue;
        for (const v of list) {
          if (v <= u) continue;
          const cv = compOf.get(v);
          if (cv === cu) continue;
          const [vLng, vLat] = osmNodes.get(v);
          const d = approxDistM(lat, lng, vLat, vLng);
          if (d < 30) {
            const pk = `${Math.min(cu, cv)}:${Math.max(cu, cv)}`;
            if (!bridgedPairs.has(pk) || d < 10) {
              addEdge(u, v);
              bridgedPairs.add(pk);
              bridges30++;
            }
          }
        }
      }
    }
  }
  console.log(`  OSM rail graph: ${usedNodes.size} nodes, ${wayCount} ways, ${compNodes.length} raw components, ${bridges30} bridges (<30m)`);

  // Stations & snap each to nearest rail node
  const nodeIdsList = [...usedNodes];
  const stations = [];
  const stationById = new Map();
  const stationNode = new Map();
  let maxSnapM = 0;
  let maxSnapStation = '';

  for (const s of stopsRows) {
    const lat = Number(s.stop_lat);
    const lng = Number(s.stop_lon);
    const isCore = inBbox(lng, lat, MMTS_CORE_BBOX);
    const st = {
      id: s.stop_id,
      name: s.stop_name,
      lng: round(lng, 6),
      lat: round(lat, 6),
      isCore,
    };
    stations.push(st);
    stationById.set(st.id, st);

    let bestId = null;
    let bestD = Infinity;
    for (const nid of nodeIdsList) {
      const [nlng, nlat] = osmNodes.get(nid);
      if (Math.abs(nlng - lng) > 0.03 || Math.abs(nlat - lat) > 0.03) continue;
      const d = approxDistM(lat, lng, nlat, nlng);
      if (d < bestD) { bestD = d; bestId = nid; }
    }
    if (bestId === null) {
      for (const nid of nodeIdsList) {
        const [nlng, nlat] = osmNodes.get(nid);
        const d = approxDistM(lat, lng, nlat, nlng);
        if (d < bestD) { bestD = d; bestId = nid; }
      }
    }
    stationNode.set(st.id, bestId);
    if (bestD > maxSnapM) {
      maxSnapM = bestD;
      maxSnapStation = `${st.id} (${round(bestD, 1)}m)`;
    }
  }
  console.log(`  Stations snapped: ${stations.length}, max snap distance: ${maxSnapStation}`);

  // Calendar bitmask "MTWTFSS"
  const calDays = new Map();
  for (const c of calRows) {
    const mask = [c.monday, c.tuesday, c.wednesday, c.thursday, c.friday, c.saturday, c.sunday]
      .map((v) => (v === '1' ? '1' : '0'))
      .join('');
    calDays.set(c.service_id, mask);
  }

  // Routes -> corridor names
  const routeCorridor = new Map();
  for (const r of routesRows) {
    routeCorridor.set(r.route_id, (r.route_long_name || '').replace(/\s+/g, ' ').trim());
  }

  // Stop times by trip
  const stByTrip = new Map();
  for (const st of stopTimesRows) {
    if (!stByTrip.has(st.trip_id)) stByTrip.set(st.trip_id, []);
    stByTrip.get(st.trip_id).push({
      seq: Number(st.stop_sequence),
      stopId: st.stop_id,
      arrSec: parseTimeSec(st.arrival_time),
      depSec: parseTimeSec(st.departure_time),
    });
  }
  for (const arr of stByTrip.values()) arr.sort((a, b) => a.seq - b.seq);

  // Memoized Dijkstra shortest path between two OSM nodes
  const pairCache = new Map();
  const straightFallbacks = [];

  function shortestPath(fromStop, toStop) {
    const key = `${fromStop}->${toStop}`;
    if (pairCache.has(key)) return pairCache.get(key);

    const start = stationNode.get(fromStop);
    const goal = stationNode.get(toStop);
    const stA = stationById.get(fromStop);
    const stB = stationById.get(toStop);
    const directM = approxDistM(stA.lat, stA.lng, stB.lat, stB.lng);

    if (start === goal) {
      const res = { coords: [[stA.lng, stA.lat], [stB.lng, stB.lat]], routed: true };
      pairCache.set(key, res);
      return res;
    }

    const dist = new Map();
    const prev = new Map();
    const heap = new MinHeap();
    dist.set(start, 0);
    heap.push(start, 0);

    let found = false;
    while (heap.size > 0) {
      const [d, u] = heap.pop();
      if (u === goal) { found = true; break; }
      if (d > dist.get(u)) continue;
      // Sanity abort: avoid routing 100km detour across Telangana for a 2km gap
      if (d > Math.max(15000, directM * 3.5)) break;
      for (const [v, w] of adj.get(u) || []) {
        const nd = d + w;
        const old = dist.get(v);
        if (old === undefined || nd < old) {
          dist.set(v, nd);
          prev.set(v, u);
          heap.push(v, nd);
        }
      }
    }

    if (found) {
      const pathNodes = [];
      let cur = goal;
      while (cur !== undefined) {
        pathNodes.push(cur);
        cur = prev.get(cur);
      }
      pathNodes.reverse();
      const rawCoords = pathNodes.map((nid) => osmNodes.get(nid));
      const res = { coords: rawCoords, routed: true };
      pairCache.set(key, res);
      return res;
    }

    // Fallback straight line (logged loudly!)
    straightFallbacks.push(`${fromStop}->${toStop} (${Math.round(directM)}m)`);
    console.warn(`  [FALLBACK STRAIGHT LINE] ${fromStop} -> ${toStop} (${Math.round(directM)}m)`);
    const res = { coords: [[stA.lng, stA.lat], [stB.lng, stB.lat]], routed: false };
    pairCache.set(key, res);
    return res;
  }

  // Build deduplicated shapes & trips
  const shapeIdByKey = new Map();
  const shapeById = new Map();
  const shapes = [];
  const trips = [];
  let shapeIdx = 0;
  let cleanTrips = 0;
  let fallbackTrips = 0;

  for (const t of tripsRows) {
    const sts = stByTrip.get(t.trip_id);
    if (!sts || sts.length < 2) continue;
    const stopIds = sts.map((s) => s.stopId);
    const seqKey = stopIds.join('|');

    let shapeInfo = shapeIdByKey.get(seqKey);
    if (!shapeInfo) {
      const shapeId = `mmts-s${++shapeIdx}`;
      const fullCoords = [];
      const rawStopIndices = [0];
      let hasFallback = false;

      for (let i = 0; i < stopIds.length - 1; i++) {
        const seg = shortestPath(stopIds[i], stopIds[i + 1]);
        if (!seg.routed) hasFallback = true;
        if (i === 0) {
          for (const c of seg.coords) fullCoords.push(c);
        } else {
          for (let j = 1; j < seg.coords.length; j++) fullCoords.push(seg.coords[j]);
        }
        rawStopIndices.push(fullCoords.length - 1);
      }

      // Compute exact raw cumulative distances for stop anchors before gentle RDP simplification
      const rawCum = [0];
      for (let i = 1; i < fullCoords.length; i++) {
        rawCum.push(rawCum[i - 1] + haversineM(fullCoords[i - 1][1], fullCoords[i - 1][0], fullCoords[i][1], fullCoords[i][0]));
      }
      const rawStopCoords = rawStopIndices.map((idx) => fullCoords[idx]);

      // Gentle simplification (6m) keeps rail curves silky-smooth at zoom 17 while compact
      const simplified = rdpSimplify(fullCoords, 6).map(([lng, lat]) => [round(lng, 5), round(lat, 5)]);
      const { cumDistM, totalLengthM } = computeCumDist(simplified);
      const shape = { id: shapeId, coords: simplified, cumDistM, totalLengthM };
      const stopDistsM = projectStopsMonotonic(shape, rawStopCoords);

      shapes.push(shape);
      shapeById.set(shapeId, shape);
      shapeInfo = { shapeId, stopDistsM, hasFallback };
      shapeIdByKey.set(seqKey, shapeInfo);
    }

    if (shapeInfo.hasFallback) fallbackTrips++;
    else cleanTrips++;

    const isCore = stopIds.every((id) => stationById.get(id)?.isCore);
    const days = calDays.get(t.service_id) || '1111111';
    const corridor = routeCorridor.get(t.route_id) || '';

    trips.push({
      id: t.trip_id,
      trainNo: t.trip_short_name || t.route_id,
      corridor,
      headsign: t.trip_headsign || '',
      days,
      shapeId: shapeInfo.shapeId,
      stopIds,
      arrSecs: sts.map((s) => s.arrSec),
      depSecs: sts.map((s) => s.depSec),
      stopDistsM: shapeInfo.stopDistsM,
      isCore,
    });
  }

  trips.sort((a, b) => a.depSecs[0] - b.depSecs[0]);
  stations.sort((a, b) => a.name.localeCompare(b.name));

  const coreTripCount = trips.filter((t) => t.isCore).length;
  console.log(`  Shapes: ${shapes.length} unique, Trips: ${trips.length} (${coreTripCount} core), Clean OSM-routed: ${cleanTrips}, Fallback: ${fallbackTrips}`);
  if (straightFallbacks.length > 0) {
    console.warn(`  Straight-line segment fallbacks (${straightFallbacks.length}): ${straightFallbacks.join(', ')}`);
  }

  return {
    dataset: {
      version: '2019-04',
      source: '2019–2020 MMTS Open GTFS + OpenStreetMap railway=rail',
      stations,
      shapes,
      trips,
    },
    stats: {
      stationCount: stations.length,
      shapeCount: shapes.length,
      tripCount: trips.length,
      coreTripCount,
      cleanTrips,
      fallbackTrips,
      maxSnapStation,
      maxSnapM: round(maxSnapM, 1),
      straightFallbacks,
    },
  };
}

/* =========================== MAIN =========================== */

async function main() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  if (METRO_ONLY) {
    const metroZip = path.join(TMP_DIR, 'metro.zip');
    await downloadFile(URLS.metro, metroZip, REFRESH);
    const metroDir = path.join(TMP_DIR, 'metro');
    if (REFRESH || !fs.existsSync(metroDir) || fs.readdirSync(metroDir).length === 0) {
      extractZip(metroZip, metroDir);
    }
    const metro = buildMetro(metroDir);
    const outPath = path.join(OUT_DIR, 'metro.json');
    const json = JSON.stringify(metro.dataset);
    fs.writeFileSync(outPath, json, 'utf8');
    const bytes = Buffer.byteLength(json, 'utf8');
    console.log('\n=== Output File Size (--metro-only) ===');
    console.log(`  ${'metro.json'.padEnd(18)} ${String(bytes).padStart(9)} bytes (${(bytes / 1024).toFixed(1)} KB)`);
    return;
  }

  const zipPaths = {
    metro: path.join(TMP_DIR, 'metro.zip'),
    bus: path.join(TMP_DIR, 'bus.zip'),
    tgsrtc: path.join(TMP_DIR, 'tgsrtc.zip'),
    mmts: path.join(TMP_DIR, 'mmts.zip'),
  };
  const livePbPath = path.join(TMP_DIR, 'vehicle_positions.pb');
  const osmRailPath = path.join(TMP_DIR, 'mmts-rail.json');

  await downloadFile(URLS.metro, zipPaths.metro, REFRESH);
  await downloadFile(URLS.bus, zipPaths.bus, REFRESH);
  await downloadFile(URLS.tgsrtc, zipPaths.tgsrtc, REFRESH);
  await downloadFile(URLS.mmts, zipPaths.mmts, REFRESH);
  // Always refresh live bus protobuf unless already downloaded in this session
  await downloadFile(URLS.liveBus, livePbPath, REFRESH);
  const osmData = await fetchOsmRail(osmRailPath);

  const dirs = {};
  for (const [key, zp] of Object.entries(zipPaths)) {
    const d = path.join(TMP_DIR, key);
    if (REFRESH || !fs.existsSync(d) || fs.readdirSync(d).length === 0) {
      extractZip(zp, d);
    }
    dirs[key] = d;
  }

  const liveVehicles = decodeLiveBusFeed(fs.readFileSync(livePbPath));
  console.log(`Decoded live bus feed: ${liveVehicles.length} vehicles inside Hyderabad bbox`);

  const metro = buildMetro(dirs.metro);
  const busRoads = buildBusRoads(dirs.bus, dirs.tgsrtc, liveVehicles);
  const busMeta = buildBusMeta(dirs.bus, dirs.tgsrtc, liveVehicles);
  const mmts = buildMmts(dirs.mmts, osmData);

  const outputs = [
    ['metro.json', metro.dataset],
    ['bus-roads.json', busRoads.dataset],
    ['bus-meta.json', busMeta],
    ['mmts.json', mmts.dataset],
  ];

  console.log('\n=== Output File Sizes ===');
  let totalBytes = 0;
  for (const [name, data] of outputs) {
    const outPath = path.join(OUT_DIR, name);
    const json = JSON.stringify(data);
    fs.writeFileSync(outPath, json, 'utf8');
    const bytes = Buffer.byteLength(json, 'utf8');
    totalBytes += bytes;
    console.log(`  ${name.padEnd(18)} ${String(bytes).padStart(9)} bytes (${(bytes / 1024).toFixed(1)} KB)`);
  }
  console.log(`  ${'TOTAL'.padEnd(18)} ${String(totalBytes).padStart(9)} bytes (${(totalBytes / (1024 * 1024)).toFixed(2)} MB)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
