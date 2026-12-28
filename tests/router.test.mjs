import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const EARTH_R = 6371000;
const DEG_TO_RAD = Math.PI / 180;
const MAX_SPEED_KMH = 70;
const MAX_SPEED_MPS = MAX_SPEED_KMH / 3.6;

function haversineM(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLng = (lng2 - lng1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function parseTimeSec(str) {
  const parts = String(str || '').trim().split(':');
  if (parts.length < 2) return 0;
  return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2] || 0);
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        q = !q;
      }
    } else if (c === ',' && !q) {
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
  if (!lines.length) return [];
  const header = parseCsvLine(lines[0]).map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i] || !lines[i].trim()) continue;
    const cols = lines[i].includes('"') ? parseCsvLine(lines[i]) : lines[i].split(',');
    const obj = {};
    for (let j = 0; j < header.length; j++) obj[header[j]] = (cols[j] ?? '').trim();
    rows.push(obj);
  }
  return rows;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Bundle server/places.ts, server/router.ts, and server/geminiAsk.ts in-memory (CJS, node20)
function loadModules() {
  const virtualEntry = `
    export { PlacesService } from './server/places.ts';
    export { TransitRouter, serviceRunsOnDay } from './server/router.ts';
    export { GeminiAskService, fallbackParseIntent } from './server/geminiAsk.ts';
  `;

  const result = esbuild.buildSync({
    stdin: {
      contents: virtualEntry,
      resolveDir: root,
      loader: 'ts',
      sourcefile: 'router-test-entry.ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    supported: { 'top-level-await': false },
  });

  const code = result.outputFiles[0].text;
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
  fn(require, mod, mod.exports, path.join(root, 'server', 'index.ts'), path.join(root, 'server'));
  return mod.exports;
}

function sameStopBuffer(prevMode, nextMode) {
  if (prevMode === 'metro' && nextMode === 'metro') return 240;
  if (prevMode === 'mmts' && nextMode === 'mmts') return 180;
  if (prevMode === 'bus' && nextMode === 'bus') return 60;
  return 150;
}

function loadRoutingIndex() {
  const gz = fs.readFileSync(path.join(root, 'data', 'routing.json.gz'));
  const ds = JSON.parse(zlib.gunzipSync(gz).toString('utf8'));
  const byTripId = new Map();
  for (const pat of ds.patterns) {
    for (let i = 0; i < pat.tripIds.length; i++) {
      const tid = pat.tripIds[i];
      const key = `${pat.mode}:${tid}`;
      if (!byTripId.has(key)) byTripId.set(key, []);
      byTripId.get(key).push({ pat, startSec: pat.starts[i] });
    }
  }
  return { ds, byTripId };
}

function loadRawGtfsTruthIfAvailable() {
  const rawRoot = process.env.HYD_GTFS_DIR;
  if (!rawRoot || !fs.existsSync(rawRoot)) return null;

  // Metro
  const metroDir = path.join(rawRoot, 'metro');
  const metroTruth = new Map(); // tripId -> Map(parentStopId -> {arrSec, depSec})
  const metroFreqBase = new Map(); // baseTripId -> { stopMap, ranges: [{start,end,headway}] }
  if (fs.existsSync(path.join(metroDir, 'stop_times.txt'))) {
    const parentOf = new Map();
    for (const s of parseCsv(path.join(metroDir, 'stops.txt'))) {
      if (s.parent_station) parentOf.set(s.stop_id, s.parent_station);
    }
    const baseTrips = new Map();
    for (const st of parseCsv(path.join(metroDir, 'stop_times.txt'))) {
      const pid = parentOf.get(st.stop_id) || st.stop_id;
      if (!baseTrips.has(st.trip_id)) baseTrips.set(st.trip_id, []);
      baseTrips.get(st.trip_id).push({
        seq: Number(st.stop_sequence),
        stopId: pid,
        arrSec: parseTimeSec(st.arrival_time),
        depSec: parseTimeSec(st.departure_time),
      });
    }
    for (const [tid, list] of baseTrips) {
      list.sort((a, b) => a.seq - b.seq);
      const m = new Map();
      for (const r of list) m.set(r.stopId, { arrSec: r.arrSec, depSec: r.depSec });
      metroTruth.set(tid, m);
      metroFreqBase.set(tid, { baseStart: list[0].depSec, stops: list, ranges: [] });
    }
    const freqFile = path.join(metroDir, 'frequencies.txt');
    if (fs.existsSync(freqFile)) {
      for (const f of parseCsv(freqFile)) {
        const entry = metroFreqBase.get(f.trip_id);
        if (entry) {
          entry.ranges.push({
            start: parseTimeSec(f.start_time),
            end: parseTimeSec(f.end_time),
            headway: Number(f.headway_secs),
          });
        }
      }
    }
  }

  // MMTS (public/data/mmts.json)
  const mmtsJson = JSON.parse(fs.readFileSync(path.join(root, 'public', 'data', 'mmts.json'), 'utf8'));
  const mmtsTruth = new Map();
  for (const tr of mmtsJson.trips) {
    const m = new Map();
    for (let i = 0; i < tr.stopIds.length; i++) {
      m.set(tr.stopIds[i], { arrSec: tr.arrSecs[i], depSec: tr.depSecs[i] });
    }
    mmtsTruth.set(tr.id, m);
  }

  // TGSRTC bus source (extracted dir or cached tmpdir from prepare-routing)
  let busDir = path.join(rawRoot, 'tgsrtc');
  if (!fs.existsSync(path.join(busDir, 'stop_times.txt'))) {
    const tmpDir = path.join(os.tmpdir(), 'hyd-tgsrtc-gtfs');
    if (fs.existsSync(path.join(tmpDir, 'stop_times.txt'))) {
      busDir = tmpDir;
    } else {
      const zipPath = [path.join(rawRoot, 'tgsrtc.zip'), path.join(rawRoot, 'tg.zip')].find((p) =>
        fs.existsSync(p)
      );
      if (zipPath) {
        fs.mkdirSync(tmpDir, { recursive: true });
        execFileSync('tar', ['-xf', zipPath, '-C', tmpDir]);
        busDir = tmpDir;
      }
    }
  }

  return {
    metroTruth,
    metroFreqBase,
    mmtsTruth,
    busStopTimesPath: fs.existsSync(path.join(busDir, 'stop_times.txt'))
      ? path.join(busDir, 'stop_times.txt')
      : null,
  };
}

function verifyBusLegsAgainstRawCsv(rawBusPath, busLegsToCheck) {
  if (!rawBusPath || busLegsToCheck.size === 0) return 0;
  const raw = fs.readFileSync(rawBusPath, 'utf8');
  let pos = raw.indexOf('\n') + 1;
  const hdr = raw.slice(0, pos).trim().replace(/^\uFEFF/, '').split(',');
  const iTid = hdr.indexOf('trip_id');
  const iSeq = hdr.indexOf('stop_sequence');
  const iSt = hdr.indexOf('stop_id');
  const iDep = hdr.indexOf('departure_time');
  const iArr = hdr.indexOf('arrival_time');

  const found = new Map(); // tid -> Map(stopId -> Array<{seq, arrSec, depSec}>)
  while (pos < raw.length) {
    let end = raw.indexOf('\n', pos);
    if (end < 0) end = raw.length;
    let line = raw.slice(pos, end);
    pos = end + 1;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) continue;
    const c1 = line.indexOf(',');
    const tid = line.slice(0, c1);
    if (!busLegsToCheck.has(tid)) continue;
    const cols = line.split(',');
    let m = found.get(tid);
    if (!m) {
      m = new Map();
      found.set(tid, m);
    }
    const sid = cols[iSt];
    let list = m.get(sid);
    if (!list) {
      list = [];
      m.set(sid, list);
    }
    list.push({
      seq: Number(cols[iSeq]),
      arrSec: parseTimeSec(cols[iArr]),
      depSec: parseTimeSec(cols[iDep]),
    });
  }

  let verified = 0;
  for (const [tid, legs] of busLegsToCheck) {
    const tripStops = found.get(tid);
    assert.ok(tripStops, `Raw tgsrtc.zip missing bus tripId=${tid}`);
    for (const leg of legs) {
      const fromVisits = tripStops.get(leg.from.id);
      const toVisits = tripStops.get(leg.to.id);
      assert.ok(fromVisits && fromVisits.length > 0, `Raw tgsrtc.zip trip ${tid} missing boarding stop ${leg.from.id} (${leg.from.name})`);
      assert.ok(toVisits && toVisits.length > 0, `Raw tgsrtc.zip trip ${tid} missing alighting stop ${leg.to.id} (${leg.to.name})`);
      const okPair = fromVisits.some((fv) =>
        Math.abs(fv.depSec - leg.depSec) <= 60 &&
        toVisits.some((tv) => tv.seq > fv.seq && Math.abs(tv.arrSec - leg.arrSec) <= 60)
      );
      assert.ok(
        okPair,
        `Bus trip ${tid} mismatch for ${leg.from.id}->${leg.to.id}: route=${leg.depSec}..${leg.arrSec}, rawFrom=${JSON.stringify(fromVisits)}, rawTo=${JSON.stringify(toVisits)}`,
      );
      verified++;
    }
  }
  return verified;
}

function assertRouteInvariants(label, resp, routingIdx, rawTruth, busLegsToCheck, stats, maxMs = 1500) {
  assert.equal(resp.ok, true, `${label}: ok should be true`);
  assert.ok(resp.searchMs < maxMs, `${label}: searchMs=${resp.searchMs}ms exceeded ${maxMs}ms limit`);

  for (const opt of resp.options) {
    assert.ok(opt.legs.length >= 1, `${label} [${opt.tag}]: option has no legs`);
    assert.ok(!/^Option\s*\d*$/i.test(opt.tag), `${label}: generic label "${opt.tag}" is forbidden`);
    assert.ok(opt.arrSec >= opt.depSec, `${label} [${opt.tag}]: arrSec < depSec`);

    const transitLegs = opt.legs.filter((l) => l.mode !== 'walk');
    const allMetro = transitLegs.length > 0 && transitLegs.every((l) => l.mode === 'metro');

    for (let i = 0; i < opt.legs.length; i++) {
      const leg = opt.legs[i];
      assert.ok(Array.isArray(leg.coords) && leg.coords.length >= 2, `${label} [${opt.tag}] leg ${i}: invalid coords`);
      assert.ok(leg.arrSec >= leg.depSec, `${label} [${opt.tag}] leg ${i}: arrSec < depSec`);

      if (leg.mode === 'bus' || leg.mode === 'mmts' || leg.mode === 'walk') {
        assert.equal(leg.fareInr, undefined, `${label} [${opt.tag}] leg ${i}: invented ${leg.mode} fare ₹${leg.fareInr}`);
      }
      if (leg.mode === 'mmts') {
        assert.equal(opt.usesMmts2019, true, `${label} [${opt.tag}]: missing usesMmts2019=true`);
        assert.equal(leg.source, 'mmts-2019', `${label} [${opt.tag}]: bad mmts source`);
      }

      if (leg.mode !== 'walk') {
        const dt = leg.arrSec - leg.depSec;
        const straightDistM = haversineM(leg.from.lat, leg.from.lng, leg.to.lat, leg.to.lng);
        if (straightDistM > 500) {
          assert.ok(dt > 0, `${label} [${opt.tag}] leg ${i} (${leg.mode}:${leg.routeName}): zero/negative duration for ${Math.round(straightDistM)}m`);
          const speedMps = straightDistM / dt;
          const speedKmh = speedMps * 3.6;
          if (stats && speedKmh > stats.maxSpeedKmh) {
            stats.maxSpeedKmh = speedKmh;
            stats.maxSpeedLeg = `${leg.mode}:${leg.routeName} ${leg.from.name}->${leg.to.name} (${Math.round(straightDistM)}m in ${dt}s)`;
          }
          assert.ok(
            speedMps <= MAX_SPEED_MPS,
            `${label} [${opt.tag}] leg ${i} (${leg.mode}:${leg.routeName} ${leg.tripId}): ${speedKmh.toFixed(1)} km/h > ${MAX_SPEED_KMH} km/h (${Math.round(straightDistM)}m in ${dt}s)`,
          );
        }

        // Verify against routing.json.gz pattern truth
        const modeCode = leg.mode === 'metro' ? 1 : leg.mode === 'mmts' ? 2 : 0;
        if (routingIdx && leg.tripId) {
          const entries = routingIdx.byTripId.get(`${modeCode}:${leg.tripId}`);
          assert.ok(entries && entries.length > 0, `${label}: tripId ${modeCode}:${leg.tripId} not found in routing.json.gz`);
          const stops = routingIdx.ds.stops;
          const matched = entries.find(({ pat, startSec }) => {
            const bi = pat.stopIdxs.findIndex((idx) => stops[idx][0] === leg.from.id);
            if (bi < 0) return false;
            const ai = pat.stopIdxs.findIndex((idx, k) => k > bi && stops[idx][0] === leg.to.id);
            if (ai < 0) return false;
            return Math.abs(startSec + pat.depOff[bi] - leg.depSec) <= 60 && Math.abs(startSec + pat.arrOff[ai] - leg.arrSec) <= 60;
          });
          assert.ok(
            matched,
            `${label}: ${leg.mode}:${leg.routeName} (${leg.tripId}) ${leg.from.id}->${leg.to.id} ${leg.depSec}-${leg.arrSec} did not match routing.json.gz`,
          );
        }

        // Raw source file verification when HYD_GTFS_DIR is present
        if (rawTruth && leg.tripId) {
          if (leg.mode === 'bus') {
            if (!busLegsToCheck.has(leg.tripId)) busLegsToCheck.set(leg.tripId, []);
            busLegsToCheck.get(leg.tripId).push(leg);
          } else if (leg.mode === 'mmts') {
            const tr = rawTruth.mmtsTruth.get(leg.tripId);
            assert.ok(tr, `Raw mmts.json missing trip ${leg.tripId}`);
            const f = tr.get(leg.from.id);
            const t = tr.get(leg.to.id);
            assert.ok(f && t, `Raw mmts.json trip ${leg.tripId} missing ${leg.from.id} or ${leg.to.id}`);
            assert.ok(Math.abs(f.depSec - leg.depSec) <= 60 && Math.abs(t.arrSec - leg.arrSec) <= 60);
            if (stats) stats.rawMmtsVerified++;
          } else if (leg.mode === 'metro') {
            const direct = rawTruth.metroTruth.get(leg.tripId);
            if (direct) {
              const f = direct.get(leg.from.id);
              const t = direct.get(leg.to.id);
              assert.ok(f && t, `Raw metro missing ${leg.from.id} or ${leg.to.id} in ${leg.tripId}`);
              assert.ok(Math.abs(f.depSec - leg.depSec) <= 60 && Math.abs(t.arrSec - leg.arrSec) <= 60);
              if (stats) stats.rawMetroVerified++;
            } else {
              // Frequency-expanded trip id "<baseTripId>-HHMM"
              const m = /^(.*)-(\d{2})(\d{2})$/.exec(leg.tripId);
              assert.ok(m, `Unknown metro tripId format: ${leg.tripId}`);
              const base = rawTruth.metroFreqBase.get(m[1]);
              assert.ok(base, `Raw metro frequencies base trip missing: ${m[1]}`);
              const freqStart = Number(m[2]) * 3600 + Number(m[3]) * 60;
              const f = base.stops.find((s) => s.stopId === leg.from.id);
              const t = base.stops.find((s) => s.stopId === leg.to.id);
              assert.ok(f && t, `Raw metro freq base ${m[1]} missing stops`);
              const expDep = freqStart + (f.depSec - base.baseStart);
              const expArr = freqStart + (t.arrSec - base.baseStart);
              assert.ok(Math.abs(expDep - leg.depSec) <= 60 && Math.abs(expArr - leg.arrSec) <= 60);
              if (stats) stats.rawMetroVerified++;
            }
          }
        }

        if (stats) {
          if (leg.mode === 'bus') stats.busLegs++;
          else if (leg.mode === 'metro') stats.metroLegs++;
          else if (leg.mode === 'mmts') stats.mmtsLegs++;
        }
      }

      if (i > 0) {
        const prev = opt.legs[i - 1];
        if (prev.mode === 'walk' || leg.mode === 'walk') {
          assert.ok(
            leg.depSec >= prev.arrSec,
            `${label} [${opt.tag}]: leg ${i} depSec (${leg.depSec}) < prev arrSec (${prev.arrSec})`,
          );
        } else {
          const buf = sameStopBuffer(prev.mode, leg.mode);
          assert.ok(
            leg.depSec >= prev.arrSec + buf,
            `${label} [${opt.tag}]: direct transfer leg ${i} depSec (${leg.depSec}) < prev arrSec (${prev.arrSec}) + buf (${buf})`,
          );
        }
      }
    }

    if (!allMetro) {
      assert.equal(opt.fareInr, undefined, `${label} [${opt.tag}]: mixed/non-metro option must not set fareInr`);
    }
  }
}

function summarizeOption(opt) {
  const chain = opt.legs
    .filter((l) => l.mode !== 'walk')
    .map((l) => `${l.mode}:${l.routeName}(${l.from.name}->${l.to.name})`)
    .join(' -> ');
  const fare = opt.fareInr !== undefined ? `₹${opt.fareInr}` : opt.metroFareInr !== undefined ? `metro₹${opt.metroFareInr}` : 'no-fare';
  return `[${opt.tag}] ${opt.depText}-${opt.arrText} (${Math.round(opt.totalDurationSec / 60)}m, ${opt.transfers}ch, ${opt.walkMeters}m walk, ${fare}) ${chain}`;
}

function endpointFromPlace(p) {
  return {
    label: p.name,
    nameTe: p.nameTe,
    lng: p.lng,
    lat: p.lat,
    kind: p.kind,
    stopIndices: p.stopIndices,
  };
}

async function run() {
  const { PlacesService, TransitRouter, GeminiAskService, fallbackParseIntent, serviceRunsOnDay } = loadModules();
  const routingIdx = loadRoutingIndex();
  const rawTruth = loadRawGtfsTruthIfAvailable();
  const busLegsToCheck = new Map();

  // Verify serviceRunsOnDay mapping: 0=Sun..6=Sat -> "MTWTFSS"
  assert.equal(serviceRunsOnDay('1111100', 1), true, 'Mon should run on MF');
  assert.equal(serviceRunsOnDay('1111100', 5), true, 'Fri should run on MF');
  assert.equal(serviceRunsOnDay('1111100', 6), false, 'Sat should not run on MF');
  assert.equal(serviceRunsOnDay('1111100', 0), false, 'Sun should not run on MF');
  assert.equal(serviceRunsOnDay('0000010', 6), true, 'Sat should run on SA');
  assert.equal(serviceRunsOnDay('0000001', 0), true, 'Sun should run on SU');

  const places = new PlacesService();
  const router = new TransitRouter();
  const ask = new GeminiAskService(places, router);

  console.log(`Loaded places: ${places.getCount()} | Raw GTFS audit: ${rawTruth ? 'ENABLED' : 'skipped (set HYD_GTFS_DIR)'}`);

  // 1. Places Telugu & unified Metro+MMTS hub lookup tests
  const teChecks = [
    ['చార్మినార్', 'Charminar'],
    ['హైటెక్ సిటీ', 'HITEC City'],
    ['హైటెక్ సిటి', 'HITEC City'],
    ['అమీర్‌పేట్', 'Ameerpet'],
    ['mgbs', 'MG'],
    ['lpi', 'Lingampalli'],
  ];
  for (const [q, expectedSub] of teChecks) {
    const res = places.resolveBest(q);
    assert.ok(res, `PlacesService failed to resolve "${q}"`);
    assert.ok(
      res.name.toLowerCase().includes(expectedSub.toLowerCase()),
      `PlacesService("${q}") resolved "${res.name}", expected to include "${expectedSub}"`,
    );
    console.log(`  Place "${q}" -> ${res.name} (${res.kind}, stops=${JSON.stringify(res.stopIndices || [])})`);
  }

  // Verify ALL shared-name Metro + MMTS hubs unify both modes into one place
  const sharedHubs = [
    'Hitec City',
    'హైటెక్ సిటీ',
    'హైటెక్ సిటి',
    'Begumpet',
    'Bharat Nagar',
    'Khairatabad',
    'Lakdi-ka-pul',
    'Lakdikapul',
    'Malakpet',
    'Nampally',
    'Secunderabad',
  ];
  for (const name of sharedHubs) {
    const p = places.resolveBest(name);
    assert.ok(p && Array.isArray(p.stopIndices), `Shared hub "${name}" missing stopIndices`);
    const modes = new Set(p.stopIndices.map((idx) => routingIdx.ds.stops[idx][1]));
    assert.ok(modes.has(1) && modes.has(2), `Shared hub "${name}" resolved "${p.name}" with modes ${[...modes]} (expected both Metro=1 and MMTS=2)`);
  }
  console.log(`  All ${sharedHubs.length} shared Metro+MMTS hub queries unified.`);

  const MON = 1;
  const NINE_AM = 9 * 3600;
  const ONE_THIRTY_AM = 1 * 3600 + 30 * 60;

  const miyapur = places.resolveBest('Miyapur');
  const lbNagar = places.resolveBest('LB Nagar');
  const raidurg = places.resolveBest('Raidurg');
  const mgbs = places.resolveBest('MGBS');
  const charminar = places.resolveBest('Charminar');
  const mehdipatnam = places.resolveBest('Mehdipatnam');
  const lingampalli = places.resolveBest('Lingampalli');
  const secunderabad = places.resolveBest('Secunderabad');
  const ameerpet = places.resolveBest('Ameerpet');

  assert.ok(miyapur && lbNagar && raidurg && mgbs && charminar && mehdipatnam && lingampalli && secunderabad && ameerpet);

  // Warm up router lazy load once
  const tWarm0 = performance.now();
  const coldTrip1 = router.findRoutes({
    from: endpointFromPlace(miyapur),
    to: endpointFromPlace(lbNagar),
    requestedSec: NINE_AM,
    dayOfWeek: MON,
  });
  const warmMs = Math.round(performance.now() - tWarm0);
  console.log(`\n[Cold load + Trip 1] Miyapur -> LB Nagar (${warmMs}ms incl load, searchMs=${coldTrip1.searchMs}ms)`);
  const trip1 = router.findRoutes({
    from: endpointFromPlace(miyapur),
    to: endpointFromPlace(lbNagar),
    requestedSec: NINE_AM,
    dayOfWeek: MON,
  });
  assertRouteInvariants('Trip 1 (Miyapur -> LB Nagar)', trip1, routingIdx, rawTruth, busLegsToCheck);
  console.log(`1. Miyapur -> LB Nagar (${trip1.searchMs}ms warm):`);
  assert.ok(
    trip1.options.some((o) => o.transfers === 0 && o.legs.some((l) => l.mode === 'metro' && l.routeId === 'red') && o.fareInr === 69),
    `Trip 1: expected direct Red Line ₹69`,
  );
  trip1.options.forEach((o) => console.log('   ' + summarizeOption(o)));

  // Trip 2: Raidurg -> MGBS
  const trip2 = router.findRoutes({
    from: endpointFromPlace(raidurg),
    to: endpointFromPlace(mgbs),
    requestedSec: NINE_AM,
    dayOfWeek: MON,
  });
  assertRouteInvariants('Trip 2 (Raidurg -> MGBS)', trip2, routingIdx, rawTruth, busLegsToCheck);
  assert.ok(trip2.options.some((o) => o.transfers >= 1 && o.fareInr !== undefined && o.legs.filter((l) => l.mode === 'metro').length >= 2));
  console.log(`2. Raidurg -> MGBS (${trip2.searchMs}ms):`);
  trip2.options.forEach((o) => console.log('   ' + summarizeOption(o)));

  // Trip 3: Charminar -> Mehdipatnam
  const trip3 = router.findRoutes({
    from: endpointFromPlace(charminar),
    to: endpointFromPlace(mehdipatnam),
    requestedSec: NINE_AM,
    dayOfWeek: MON,
  });
  assertRouteInvariants('Trip 3 (Charminar -> Mehdipatnam)', trip3, routingIdx, rawTruth, busLegsToCheck);
  assert.ok(trip3.options.some((o) => o.legs.some((l) => l.mode === 'bus') && o.fareInr === undefined));
  console.log(`3. Charminar -> Mehdipatnam (${trip3.searchMs}ms):`);
  trip3.options.forEach((o) => console.log('   ' + summarizeOption(o)));

  // Trip 4: Lingampalli -> Secunderabad
  const trip4 = router.findRoutes({
    from: endpointFromPlace(lingampalli),
    to: endpointFromPlace(secunderabad),
    requestedSec: 8 * 3600,
    dayOfWeek: MON,
  });
  assertRouteInvariants('Trip 4 (Lingampalli -> Secunderabad)', trip4, routingIdx, rawTruth, busLegsToCheck);
  assert.ok(trip4.options.some((o) => o.usesMmts2019 === true));
  console.log(`4. Lingampalli -> Secunderabad (${trip4.searchMs}ms):`);
  trip4.options.forEach((o) => console.log('   ' + summarizeOption(o)));

  // Trip 5: After last train (01:30 Miyapur -> LB Nagar)
  const trip5 = router.findRoutes({
    from: endpointFromPlace(miyapur),
    to: endpointFromPlace(lbNagar),
    requestedSec: ONE_THIRTY_AM,
    dayOfWeek: MON,
  });
  assertRouteInvariants('Trip 5 (01:30 Miyapur -> LB Nagar)', trip5, routingIdx, rawTruth, busLegsToCheck);
  assert.equal(trip5.noServiceAtRequestedTime, true);
  assert.ok(trip5.nextDepartureSec > ONE_THIRTY_AM);
  assert.ok(trip5.options.length > 0);
  console.log(`5. 01:30 Miyapur -> LB Nagar (${trip5.searchMs}ms): noService=${trip5.noServiceAtRequestedTime}, next=${trip5.nextDepartureText}`);

  // Trip 6: Same place
  const trip6 = router.findRoutes({
    from: endpointFromPlace(ameerpet),
    to: endpointFromPlace(ameerpet),
    requestedSec: NINE_AM,
    dayOfWeek: MON,
  });
  assert.equal(trip6.samePlace, true);
  assert.equal(trip6.options.length, 0);
  console.log(`6. Ameerpet -> Ameerpet (${trip6.searchMs}ms): samePlace=true`);

  // Ask & preference ordering tests
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    assert.equal(fallbackParseIntent('TS08Z0077').type, 'vehicle');
    assert.equal(fallbackParseIntent('find bus 10H').type, 'vehicle');
    const parsedTe = fallbackParseIntent('చార్మినార్ నుండి సికింద్రాబాద్');
    assert.equal(parsedTe.type, 'route');

    const askRes1 = await ask.ask({
      query: 'Hitec City to Charminar before 6, not much walking',
      ip: 'test-1',
      istSec: NINE_AM,
      dayOfWeek: MON,
    });
    assert.equal(askRes1.ok, true, `Ask trip failed: ${askRes1.error}`);
    assert.equal(askRes1.intent.timeMode, 'arriveBy');
    assert.equal(askRes1.intent.timeHHMM, '18:00');
    assert.equal(askRes1.intent.preference, 'least_walking');
    assert.ok(askRes1.route && askRes1.route.options.length > 0);
    assertRouteInvariants('Ask (Hitec City -> Charminar before 6)', askRes1.route, routingIdx, rawTruth, busLegsToCheck);

    const opts = askRes1.route.options;
    const minWalk = Math.min(...opts.map((o) => o.walkMeters));
    const minDur = Math.min(...opts.map((o) => o.totalDurationSec));
    assert.equal(opts[0].walkMeters, minWalk, `Expected option 0 to have min walking (${minWalk}m), got ${opts[0].walkMeters}m`);
    assert.ok(opts.every((o) => o.arrSec <= 18 * 3600), 'All arrive-by options must arrive <= 18:00');
    const fastestOpt = opts.find((o) => o.tag === 'Fastest');
    if (fastestOpt) {
      assert.equal(fastestOpt.totalDurationSec, minDur, `Arrive-by "Fastest" must be shortest duration (${minDur}s), got ${fastestOpt.totalDurationSec}s`);
    }
    assert.ok(
      opts.some((o) => o.legs.some((l) => l.mode === 'metro')),
      `Expected at least one Metro option for Hitec City -> Charminar before 6, got: ${opts.map(summarizeOption).join(' | ')}`,
    );
    console.log(`\nAsk 1 ("Hitec City to Charminar before 6, not much walking", ${askRes1.route.searchMs}ms):`);
    opts.forEach((o) => console.log('   ' + summarizeOption(o)));

    // 09:00 HITEC City -> Charminar MUST offer a Metro-based route (Blue Line -> Ameerpet -> Red Line -> short bus)
    const hitec = places.resolveBest('Hitec City');
    const hitec09 = router.findRoutes({
      from: endpointFromPlace(hitec),
      to: endpointFromPlace(charminar),
      requestedSec: NINE_AM,
      dayOfWeek: MON,
    });
    assertRouteInvariants('HITEC City -> Charminar @ 09:00', hitec09, routingIdx, rawTruth, busLegsToCheck);
    assert.ok(
      hitec09.options.some((o) => o.legs.some((l) => l.mode === 'metro')),
      `Expected Metro+bus option for HITEC City -> Charminar @ 09:00, got: ${hitec09.options.map(summarizeOption).join(' | ')}`,
    );
    console.log(`\nHITEC City -> Charminar @ 09:00 (${hitec09.searchMs}ms):`);
    hitec09.options.forEach((o) => console.log('   ' + summarizeOption(o)));
  } finally {
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
  }

  // 220 randomized pairs across Metro, MMTS, landmarks/areas, and bus stops across varied hours/days
  const allPlaces = JSON.parse(fs.readFileSync(path.join(root, 'data', 'places.json'), 'utf8'));
  const metroPlaces = allPlaces.filter((p) => p.kind === 'metro');
  const mmtsPlaces = allPlaces.filter((p) => p.kind === 'mmts');
  const curatedPlaces = allPlaces.filter((p) => p.kind === 'landmark' || p.kind === 'area');
  const busPlaces = allPlaces.filter((p) => p.kind === 'bus');

  const rng = mulberry32(20261228);
  const pickFrom = (arr) => arr[Math.floor(rng() * arr.length)];
  const pickPlace = () => {
    const r = rng();
    if (r < 0.35) return pickFrom(metroPlaces);
    if (r < 0.50) return pickFrom(mmtsPlaces);
    if (r < 0.72) return pickFrom(curatedPlaces);
    return pickFrom(busPlaces);
  };
  const sampleHours = [6.5, 7.5, 8.5, 9, 11, 13.5, 16, 17.5, 19, 20.5, 21.5];
  const sampleDays = [1, 3, 5, 6, 0];

  const stats = {
    pairs: 220,
    routesFound: 0,
    samePlace: 0,
    busLegs: 0,
    metroLegs: 0,
    mmtsLegs: 0,
    maxSpeedKmh: 0,
    maxSpeedLeg: '',
    rawMetroVerified: 0,
    rawMmtsVerified: 0,
    searchMsList: [],
  };

  for (let i = 0; i < stats.pairs; i++) {
    const from = pickPlace();
    const to = pickPlace();
    const reqSec = Math.round(sampleHours[Math.floor(rng() * sampleHours.length)] * 3600);
    const dayOfWeek = sampleDays[Math.floor(rng() * sampleDays.length)];

    const resp = router.findRoutes({
      from: endpointFromPlace(from),
      to: endpointFromPlace(to),
      requestedSec: reqSec,
      dayOfWeek,
    });
    stats.searchMsList.push(resp.searchMs);
    assertRouteInvariants(
      `Rand#${i + 1} (${from.name} -> ${to.name} @ ${Math.floor(reqSec / 3600)}:${String((reqSec % 3600) / 60).padStart(2, '0')} d${dayOfWeek})`,
      resp,
      routingIdx,
      rawTruth,
      busLegsToCheck,
      stats,
    );
    if (resp.samePlace) stats.samePlace++;
    else if (resp.options.length > 0) stats.routesFound++;
  }

  let rawBusVerified = 0;
  if (rawTruth && rawTruth.busStopTimesPath) {
    rawBusVerified = verifyBusLegsAgainstRawCsv(rawTruth.busStopTimesPath, busLegsToCheck);
  }

  const totalTransitLegs = stats.busLegs + stats.metroLegs + stats.mmtsLegs;
  const metroSharePct = totalTransitLegs > 0 ? (stats.metroLegs / totalTransitLegs) * 100 : 0;
  const sortedMs = [...stats.searchMsList].sort((a, b) => a - b);
  const avgMs = sortedMs.reduce((a, b) => a + b, 0) / sortedMs.length;
  const p95Ms = sortedMs[Math.floor(sortedMs.length * 0.95)];

  console.log('\n--- 220-Pair Randomized Audit ---');
  console.log({
    pairs: stats.pairs,
    routesFound: stats.routesFound,
    samePlace: stats.samePlace,
    busLegs: stats.busLegs,
    metroLegs: stats.metroLegs,
    mmtsLegs: stats.mmtsLegs,
    totalTransitLegs,
    metroSharePct: `${metroSharePct.toFixed(1)}%`,
    maxSpeedKmh: `${stats.maxSpeedKmh.toFixed(1)} km/h`,
    maxSpeedLeg: stats.maxSpeedLeg,
    avgSearchMs: `${avgMs.toFixed(1)} ms`,
    p95SearchMs: `${p95Ms.toFixed(1)} ms`,
    ...(rawTruth
      ? {
          rawVerified: {
            busLegs: rawBusVerified,
            metroLegs: stats.rawMetroVerified,
            mmtsLegs: stats.rawMmtsVerified,
          },
        }
      : {}),
  });

  assert.ok(stats.routesFound >= 180, `Expected >=180 routes found across 220 random pairs, got ${stats.routesFound}`);
  assert.ok(metroSharePct >= 15, `Expected Metro leg share >= 15%, got ${metroSharePct.toFixed(1)}%`);
  assert.ok(p95Ms < 350, `Expected p95 searchMs < 350ms, got ${p95Ms.toFixed(1)}ms`);

  console.log('\nALL ROUTING & 220-PAIR AUDIT TESTS PASSED');
}

run().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
