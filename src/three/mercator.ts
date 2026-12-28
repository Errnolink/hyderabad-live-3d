import { MercatorCoordinate } from 'maplibre-gl';
import * as THREE from 'three';

/**
 * Hyderabad local 3D origin: center of Hussain Sagar (Tank Bund).
 * All Three.js vertex and instance coordinates stay within roughly ±35,000 m
 * around this point so GPU Float32 precision remains sub-centimeter with zero jitter.
 */
export const HYD_ORIGIN_LNG = 78.4738;
export const HYD_ORIGIN_LAT = 17.4239;

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/** Origin in MapLibre WebMercator world coordinates [0..1, 0..1, Z]. */
export const ORIGIN_MERCATOR: MercatorCoordinate = MercatorCoordinate.fromLngLat(
  [HYD_ORIGIN_LNG, HYD_ORIGIN_LAT],
  0
);

/** Scale factor converting physical meters to WebMercator units at Hyderabad's latitude. */
export const METERS_TO_MERCATOR: number = ORIGIN_MERCATOR.meterInMercatorCoordinateUnits();

/** Scale factor converting WebMercator units back to physical meters at Hyderabad's latitude. */
export const MERCATOR_TO_METERS: number = 1 / METERS_TO_MERCATOR;

/**
 * Transform mapping local right-handed Y-up Three.js meters
 *   +X = East (meters)
 *   +Y = Up (meters)
 *   +Z = South (meters, i.e. -North)
 * into MapLibre WebMercator [0..1, 0..1, mercZ] coordinates.
 *
 * Math verification:
 *   rotateX(+PI/2) maps (x, y, z) -> (x, -z, y)        [det = +1]
 *   scale(s, -s, s) maps (x, -z, y) -> (s*x, s*z, s*y)  [det = -s³]
 *   translate(ox, oy, oz) shifts to ORIGIN_MERCATOR.
 *
 * MapLibre's mercator mainMatrix contains scale(1, -1, 1) (det < 0),
 * so det(mainMatrix * LOCAL_TO_MERCATOR_MATRIX) is POSITIVE:
 * standard CCW Three.js front-face winding and outward normals stay exact.
 */
export const LOCAL_TO_MERCATOR_MATRIX: THREE.Matrix4 = (() => {
  const rotX = new THREE.Matrix4().makeRotationX(Math.PI / 2);
  return new THREE.Matrix4()
    .makeTranslation(ORIGIN_MERCATOR.x, ORIGIN_MERCATOR.y, ORIGIN_MERCATOR.z)
    .scale(new THREE.Vector3(METERS_TO_MERCATOR, -METERS_TO_MERCATOR, METERS_TO_MERCATOR))
    .multiply(rotX);
})();

const _scratchMerc = new THREE.Matrix4();

/** Exact WebMercator X in [0..1] matching MapLibre's MercatorCoordinate.fromLngLat. */
function mercatorXFromLng(lng: number): number {
  return (180 + lng) / 360;
}

/** Exact WebMercator Y in [0..1] matching MapLibre's MercatorCoordinate.fromLngLat. */
function mercatorYFromLat(lat: number): number {
  return (180 - RAD2DEG * Math.log(Math.tan(Math.PI / 4 + (lat * DEG2RAD) / 2))) / 360;
}

/**
 * Convert [lng, lat, altM] to local right-handed ENU meters (eastM, northM, upM)
 * relative to Hussain Sagar origin. Zero heap allocations beyond the returned tuple.
 */
export function lngLatAltToEnu(lng: number, lat: number, altM = 0): [number, number, number] {
  const eastM = (mercatorXFromLng(lng) - ORIGIN_MERCATOR.x) * MERCATOR_TO_METERS;
  const southM = (mercatorYFromLat(lat) - ORIGIN_MERCATOR.y) * MERCATOR_TO_METERS;
  return [eastM, -southM, altM];
}

/**
 * Convert local right-handed ENU meters (eastM, northM, upM) back to [lng, lat, altM].
 */
export function enuToLngLatAlt(eastM: number, northM: number, upM = 0): [number, number, number] {
  const mercX = ORIGIN_MERCATOR.x + eastM * METERS_TO_MERCATOR;
  const mercY = ORIGIN_MERCATOR.y - northM * METERS_TO_MERCATOR;
  const lng = mercX * 360 - 180;
  const yRad = (180 - mercY * 360) * DEG2RAD;
  const lat = 2 * RAD2DEG * Math.atan(Math.exp(yRad)) - 90;
  return [lng, lat, upM];
}

/**
 * Fast allocation-free conversion of [lng, lat] to local Three.js horizontal plane (eastM, southM).
 * Output is written directly into callers' variables via returned values or inline helpers below.
 */
export function lngToLocalX(lng: number): number {
  return (mercatorXFromLng(lng) - ORIGIN_MERCATOR.x) * MERCATOR_TO_METERS;
}

/** Fast conversion of latitude to local Three.js Z (southM = -northM). */
export function latToLocalZ(lat: number): number {
  return (mercatorYFromLat(lat) - ORIGIN_MERCATOR.y) * MERCATOR_TO_METERS;
}

/**
 * Convert [lng, lat, altM] to local Three.js right-handed Y-up meters (x=eastM, y=upM, z=southM).
 */
export function lngLatAltToLocal(
  lng: number,
  lat: number,
  altM = 0,
  out: THREE.Vector3 = new THREE.Vector3()
): THREE.Vector3 {
  const x = (mercatorXFromLng(lng) - ORIGIN_MERCATOR.x) * MERCATOR_TO_METERS;
  const z = (mercatorYFromLat(lat) - ORIGIN_MERCATOR.y) * MERCATOR_TO_METERS;
  return out.set(x, altM, z);
}

/**
 * Convert local Three.js right-handed Y-up meters (x=eastM, y=upM, z=southM) to [lng, lat, altM].
 */
export function localToLngLatAlt(x: number, y: number, z: number): [number, number, number] {
  return enuToLngLatAlt(x, -z, y);
}

/**
 * Convert a unit direction vector from ENU (east, north, up) into Three.js Y-up (east, up, south).
 */
export function enuDirToLocal(
  enu: [number, number, number],
  out: THREE.Vector3 = new THREE.Vector3()
): THREE.Vector3 {
  return out.set(enu[0], enu[2], -enu[1]);
}

/**
 * Convert compass bearing (0° = North, 90° = East, clockwise) to Three.js rotation.y (yaw)
 * for geometries authored with their FRONT pointing along -Z (North when yaw = 0).
 */
export function bearingDegToLocalYaw(bearingDeg: number): number {
  return -bearingDeg * DEG2RAD;
}

/**
 * Multiply MapLibre v6 Float64 `defaultProjectionData.mainMatrix` by LOCAL_TO_MERCATOR_MATRIX
 * in IEEE-754 double precision so large mercator translations cancel before GPU Float32 upload.
 */
export function computeLocalClipMatrix(
  mainMatrix: ArrayLike<number>,
  out: THREE.Matrix4
): THREE.Matrix4 {
  _scratchMerc.fromArray(mainMatrix);
  return out.copy(_scratchMerc).multiply(LOCAL_TO_MERCATOR_MATRIX);
}

/** Earth equatorial circumference in meters used by WebMercator projection. */
export const EARTH_CIRCUMFERENCE_M = 2 * Math.PI * 6378137;
