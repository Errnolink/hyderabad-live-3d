import { SolarPhase, SolarState } from './types';

// Central Hyderabad (Hussain Sagar / Tank Bund)
const HYD_LAT_DEG = 17.4239;
const HYD_LNG_DEG = 78.4738;
const IST_OFFSET_MIN = 330; // UTC+5:30
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Compute NOAA-style solar altitude & azimuth for Hyderabad at a given Date
 * (or with an optional IST seconds-of-day override for previewing lighting).
 */
export function computeHyderabadSolarState(
  now: Date = new Date(),
  overrideIstSeconds?: number | null
): SolarState {
  // IST wall-clock components derived strictly from UTC epoch + 5:30
  const istMs = now.getTime() + IST_OFFSET_MIN * 60_000;
  const istDate = new Date(istMs);
  const istDayOfWeek = istDate.getUTCDay(); // 0=Sun..6=Sat

  let istSeconds: number;
  if (typeof overrideIstSeconds === 'number' && Number.isFinite(overrideIstSeconds)) {
    istSeconds = ((overrideIstSeconds % 86400) + 86400) % 86400;
  } else {
    istSeconds =
      istDate.getUTCHours() * 3600 +
      istDate.getUTCMinutes() * 60 +
      istDate.getUTCSeconds() +
      istDate.getUTCMilliseconds() / 1000;
  }

  // Day of year (1..366) in IST
  const yearStartUtc = Date.UTC(istDate.getUTCFullYear(), 0, 1);
  const dayOfYear = Math.floor((Date.UTC(istDate.getUTCFullYear(), istDate.getUTCMonth(), istDate.getUTCDate()) - yearStartUtc) / 86_400_000) + 1;

  // Fractional year gamma (radians)
  const hour = istSeconds / 3600;
  const gamma = ((2 * Math.PI) / 365) * (dayOfYear - 1 + (hour - 12) / 24);

  // Equation of time (minutes)
  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));

  // Solar declination (radians)
  const decl =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);

  // True solar time (minutes)
  const timeOffset = eqTime + 4 * HYD_LNG_DEG - IST_OFFSET_MIN;
  const tst = istSeconds / 60 + timeOffset;
  let haDeg = tst / 4 - 180;
  if (haDeg < -180) haDeg += 360;
  const ha = haDeg * DEG2RAD;
  const lat = HYD_LAT_DEG * DEG2RAD;

  const sinAlt = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(ha);
  const altRad = Math.asin(Math.max(-1, Math.min(1, sinAlt)));
  const altitudeDeg = altRad * RAD2DEG;

  const cosAlt = Math.max(1e-5, Math.cos(altRad));
  const cosAz = (Math.sin(decl) - Math.sin(lat) * Math.sin(altRad)) / (Math.cos(lat) * cosAlt);
  let azimuthDeg = Math.acos(Math.max(-1, Math.min(1, cosAz))) * RAD2DEG;
  if (haDeg > 0) azimuthDeg = 360 - azimuthDeg;

  // Local ENU unit vector toward sun (east, north, up)
  const azRad = azimuthDeg * DEG2RAD;
  const horiz = Math.cos(altRad);
  const sunDir: [number, number, number] = [
    horiz * Math.sin(azRad),
    horiz * Math.cos(azRad),
    Math.sin(altRad),
  ];

  // Phase classification & continuous blend factors
  let phase: SolarPhase;
  if (altitudeDeg >= 16) phase = 'day';
  else if (altitudeDeg >= 2) phase = hour < 12 ? 'dawn' : 'golden';
  else if (altitudeDeg >= -8) phase = hour < 12 ? 'dawn' : 'dusk';
  else phase = 'night';

  // nightFactor: 0 above +6°, 1 below -10°
  const nightFactor = 1 - smoothstep(-10, 6, altitudeDeg);

  // twilightFactor peaks around altitude ~ 0°..4°
  const risePeak = Math.exp(-Math.pow((altitudeDeg - 2) / 9, 2));
  const twilightFactor = clamp01(risePeak * 1.15);

  // glowFactor: headlights, windows, viaduct illumination
  const glowFactor = clamp01(0.14 + nightFactor * 0.86 + twilightFactor * 0.25);

  const hh = Math.floor(istSeconds / 3600) % 24;
  const mm = Math.floor((istSeconds % 3600) / 60);
  const istTimeText = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;

  return {
    phase,
    istSeconds,
    istTimeText,
    istDayOfWeek,
    altitudeDeg,
    azimuthDeg,
    sunDir,
    nightFactor,
    twilightFactor,
    glowFactor,
  };
}

export function formatClockHHMM(secondsSinceMidnight: number): string {
  const s = ((Math.floor(secondsSinceMidnight) % 86400) + 86400) % 86400;
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}
