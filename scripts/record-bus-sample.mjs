import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outPath = path.join(root, 'data', 'bus-recorded.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });

const FEED_URL = 'https://maps.reclaim.city/tgsrtc/rt/vehicle_positions.pb';
const SNAPSHOTS = 4;
const INTERVAL_MS = 16_000;
const HYD_MIN_LAT = 17.15;
const HYD_MAX_LAT = 17.65;
const HYD_MIN_LNG = 78.15;
const HYD_MAX_LNG = 78.75;

function readVarint(bytes, posRef) {
  let result = 0n;
  let shift = 0n;
  while (posRef.p < bytes.length) {
    const b = bytes[posRef.p++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result;
    shift += 7n;
  }
  throw new Error('varint EOF');
}

function parseMsg(bytes, start, end) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const posRef = { p: start };
  const out = {};
  while (posRef.p < end) {
    const tag = readVarint(bytes, posRef);
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    let val;
    if (wt === 0) val = Number(BigInt.asUintN(64, readVarint(bytes, posRef)));
    else if (wt === 1) { val = view.getFloat64(posRef.p, true); posRef.p += 8; }
    else if (wt === 2) {
      const len = Number(readVarint(bytes, posRef));
      val = [posRef.p, posRef.p + len];
      posRef.p += len;
    } else if (wt === 5) { val = view.getFloat32(posRef.p, true); posRef.p += 4; }
    else break;
    if (!out[fn]) out[fn] = [];
    out[fn].push(val);
  }
  return out;
}

const td = new TextDecoder('utf-8');
const str = (b, r) => (r ? td.decode(b.subarray(r[0], r[1])) : undefined);

async function grabSnapshot() {
  const res = await fetch(FEED_URL);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const feed = parseMsg(bytes, 0, bytes.length);
  const hdr = feed[1]?.[0] ? parseMsg(bytes, feed[1][0][0], feed[1][0][1]) : {};
  const feedTs = hdr[3]?.[0] ?? Math.floor(Date.now() / 1000);

  // Compact tuple: [id, lat, lng, bearing, speed, ageSec, routeId|"", stopId|"", label|"", moving(0/1)]
  const vehicles = [];
  for (const eRange of feed[2] || []) {
    const e = parseMsg(bytes, eRange[0], eRange[1]);
    if (!e[4]?.[0]) continue;
    const vp = parseMsg(bytes, e[4][0][0], e[4][0][1]);
    if (!vp[2]?.[0]) continue;
    const pos = parseMsg(bytes, vp[2][0][0], vp[2][0][1]);
    const lat = pos[1]?.[0];
    const lng = pos[2]?.[0];
    if (
      typeof lat !== 'number' || typeof lng !== 'number' ||
      lat < HYD_MIN_LAT || lat > HYD_MAX_LAT ||
      lng < HYD_MIN_LNG || lng > HYD_MAX_LNG
    ) continue;
    const bearing = Math.round((pos[3]?.[0] ?? 0) * 10) / 10;
    const speed = Math.round((pos[5]?.[0] ?? 0) * 100) / 100;
    const ts = vp[5]?.[0] ?? feedTs;
    const ageSec = Math.max(0, Math.round(feedTs - ts));
    const trip = vp[1]?.[0] ? parseMsg(bytes, vp[1][0][0], vp[1][0][1]) : {};
    const veh = vp[8]?.[0] ? parseMsg(bytes, vp[8][0][0], vp[8][0][1]) : {};
    const id = str(bytes, veh[1]?.[0]) || str(bytes, e[1]?.[0]) || '';
    const routeId = str(bytes, trip[5]?.[0]) || '';
    const stopId = str(bytes, vp[7]?.[0]) || '';
    const label = str(bytes, veh[2]?.[0]) || '';
    if (!id) continue;
    vehicles.push([
      id,
      Math.round(lat * 1e5) / 1e5,
      Math.round(lng * 1e5) / 1e5,
      bearing,
      speed,
      ageSec,
      routeId,
      stopId,
      label,
      speed > 0.5 ? 1 : 0,
    ]);
  }
  return { feedTs, vehicles };
}

function formatIst(epochSec) {
  const ist = new Date((epochSec + 330 * 60) * 1000);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const mon = months[ist.getUTCMonth()];
  const yyyy = ist.getUTCFullYear();
  const hh = String(ist.getUTCHours()).padStart(2, '0');
  const mm = String(ist.getUTCMinutes()).padStart(2, '0');
  return `${dd} ${mon} ${yyyy}, ${hh}:${mm} IST`;
}

async function main() {
  const frames = [];
  for (let i = 0; i < SNAPSHOTS; i++) {
    const snap = await grabSnapshot();
    const moving = snap.vehicles.filter((v) => v[9] === 1).length;
    console.log(`Snapshot ${i + 1}/${SNAPSHOTS}: ts=${snap.feedTs} (${formatIst(snap.feedTs)}) total=${snap.vehicles.length} moving=${moving}`);
    frames.push(snap);
    if (i < SNAPSHOTS - 1) {
      await new Promise((r) => setTimeout(r, INTERVAL_MS));
    }
  }
  const payload = {
    recordedAtEpochSec: frames[0].feedTs,
    recordedAt: formatIst(frames[0].feedTs),
    source: 'reclaim.city (ODbL) recorded backup',
    intervalSec: 16,
    frames,
  };
  const json = JSON.stringify(payload);
  fs.writeFileSync(outPath, json);
  console.log(`Wrote ${outPath}: ${json.length} bytes`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
