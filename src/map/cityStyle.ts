import type {
  ExpressionSpecification,
  GeoJSONSource,
  Map as MaplibreMap,
  StyleSpecification,
} from 'maplibre-gl';
import type {
  MetroShapeData,
  MmtsShapeData,
  SolarState,
  StationInfo,
} from '../sim/types';
import type { RouteOption } from '../sim/routingTypes';
import type { CityPalette } from './themePalette';

const FONT = ['Noto Sans Regular'];

const wide = (from: number, to: number): ExpressionSpecification => [
  'interpolate',
  ['exponential', 1.6],
  ['zoom'],
  9,
  from,
  18,
  to,
];

const inClasses = (classes: string[]): ExpressionSpecification => [
  'match',
  ['get', 'class'],
  classes,
  true,
  false,
];

// Exclude exact OpenFreeMap/OSM building extrusion IDs colliding with our custom Secretariat and Charminar 3D models.
// Note: MapLibre `['within', polygon]` only evaluates Points/LineStrings, not fill-extrusion Polygons.
const LANDMARK_EXCLUDED_BUILDING_IDS = [
  194180133, // Telangana State Secretariat courtyard extrusion
  5799393030, // Charminar upper tower
  5799393142, // Charminar roof part
  5799393102, // Charminar cornice part
  2381861152, // Charminar main plinth
  5771204142, // Adjacent SE annex inside Charminar roundabout
];

const LANDMARK_EXCLUSION_FILTER: ExpressionSpecification = [
  '!',
  ['in', ['id'], ['literal', LANDMARK_EXCLUDED_BUILDING_IDS]],
];

const EMPTY_FC = { type: 'FeatureCollection' as const, features: [] };

/**
 * Lean 14-layer architectural style on OpenFreeMap vector tiles (no key).
 * Replaces the 114-layer `liberty` style for dramatic night contrast and crisp 60 FPS opening speed.
 */
export function buildCityStyle(
  _solar: SolarState,
  palette: CityPalette
): StyleSpecification {
  const isNight = palette.isDarkUi;

  return {
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      osm: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
      lines: { type: 'geojson', data: EMPTY_FC },
      stations: { type: 'geojson', data: EMPTY_FC },
      routeTransit: { type: 'geojson', data: EMPTY_FC },
      routeWalk: { type: 'geojson', data: EMPTY_FC },
      routeStops: { type: 'geojson', data: EMPTY_FC },
    },
    sky: {
      'sky-color': palette.skyColor,
      'horizon-color': palette.horizonColor,
      'fog-color': palette.fogColor,
      'sky-horizon-blend': 0.7,
      'horizon-fog-blend': 0.8,
      'fog-ground-blend': palette.fogBlend,
    },
    layers: [
      {
        id: 'ground',
        type: 'background',
        paint: { 'background-color': palette.landBg },
      },
      {
        id: 'park',
        type: 'fill',
        source: 'osm',
        'source-layer': 'landcover',
        filter: inClasses(['wood', 'grass']),
        paint: {
          'fill-color': palette.park,
          'fill-opacity': isNight ? 0.72 : 0.85,
        },
      },
      {
        id: 'water',
        type: 'fill',
        source: 'osm',
        'source-layer': 'water',
        paint: { 'fill-color': palette.water },
      },
      {
        id: 'waterway',
        type: 'line',
        source: 'osm',
        'source-layer': 'waterway',
        minzoom: 11,
        paint: {
          'line-color': palette.water,
          'line-width': wide(0.6, 5),
        },
      },
      {
        id: 'street',
        type: 'line',
        source: 'osm',
        'source-layer': 'transportation',
        minzoom: 12.8,
        filter: inClasses(['minor', 'service']),
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': palette.roadSubtle,
          'line-width': wide(0.15, 13),
        },
      },
      {
        id: 'road',
        type: 'line',
        source: 'osm',
        'source-layer': 'transportation',
        minzoom: 10.2,
        filter: inClasses(['secondary', 'tertiary']),
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': palette.roadMinor,
          'line-width': wide(0.35, 18),
        },
      },
      {
        id: 'artery',
        type: 'line',
        source: 'osm',
        'source-layer': 'transportation',
        filter: inClasses(['motorway', 'trunk', 'primary']),
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': palette.roadMajor,
          'line-width': wide(0.7, 26),
        },
      },
      // Slim crisp MMTS railway line on ground (no thick dark slab)
      {
        id: 'mmts-line',
        type: 'line',
        source: 'lines',
        filter: ['==', ['get', 'mode'], 'mmts'],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': palette.mmtsLineColor,
          'line-opacity': palette.mmtsLineOpacity,
          'line-width': isNight ? wide(0.9, 4.8) : wide(1.9, 5.4),
        },
      },
      // Crisp white halo casing under Metro lines in daylight only (keeps night untouched)
      {
        id: 'metro-casing-day',
        type: 'line',
        source: 'lines',
        maxzoom: 15.2,
        filter: ['==', ['get', 'mode'], 'metro'],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#FFFFFF',
          'line-opacity': isNight ? 0 : [
            'interpolate', ['linear'], ['zoom'], 13.4, 0.88, 14.8, 0,
          ],
          'line-width': wide(4.4, 15),
        },
      },
      // Soft atmospheric bloom under each Metro line (night only)
      {
        id: 'metro-glow',
        type: 'line',
        source: 'lines',
        filter: ['==', ['get', 'mode'], 'metro'],
        layout: { 'line-join': 'round' },
        paint: {
          'line-color': ['get', 'color'],
          'line-opacity': isNight ? 0.28 : 0,
          'line-width': wide(11, 38),
          'line-blur': wide(7, 22),
        },
      },
      // Crisp Metro line ribbon at overview, handing off smoothly to 3D viaducts at zoom 13.5..15
      {
        id: 'metro-line',
        type: 'line',
        source: 'lines',
        maxzoom: 15.2,
        filter: ['==', ['get', 'mode'], 'metro'],
        layout: { 'line-join': 'round' },
        paint: {
          'line-color': ['get', 'color'],
          'line-opacity': [
            'interpolate',
            ['linear'],
            ['zoom'],
            13.2,
            isNight ? 0.85 : 0.96,
            14.8,
            0,
          ],
          'line-width': isNight ? wide(1.5, 11) : wide(2.6, 12),
        },
      },
      // Sculpted 3D buildings loaded only when zoomed in >= 13.0 for locked 60 FPS overview
      {
        id: 'buildings',
        type: 'fill-extrusion',
        source: 'osm',
        'source-layer': 'building',
        minzoom: 13.0,
        filter: LANDMARK_EXCLUSION_FILTER as ExpressionSpecification,
        paint: {
          'fill-extrusion-color': [
            'interpolate',
            ['linear'],
            ['coalesce', ['get', 'render_height'], 6],
            0,
            palette.buildingLow,
            35,
            palette.buildingMid,
            120,
            palette.buildingHigh,
          ],
          'fill-extrusion-height': [
            'interpolate',
            ['linear'],
            ['zoom'],
            13.0,
            0,
            14.0,
            ['coalesce', ['get', 'render_height'], 6],
          ],
          'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
          'fill-extrusion-opacity': palette.buildingOpacity,
          'fill-extrusion-color-transition': { duration: 0, delay: 0 },
          'fill-extrusion-opacity-transition': { duration: 0, delay: 0 },
        },
      },
      // Crisp map-pitched station rings
      {
        id: 'station-dot',
        type: 'circle',
        source: 'stations',
        minzoom: 10.6,
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 10.6, 1.5, 15.5, 5.2],
          'circle-color': palette.landBg,
          'circle-stroke-color': ['get', 'color'],
          'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 10.6, 0.9, 15.5, 2.0],
          'circle-pitch-alignment': 'map',
        },
      },
      // Sparse quiet place names so traffic owns the night canvas
      {
        id: 'place',
        type: 'symbol',
        source: 'osm',
        'source-layer': 'place',
        maxzoom: 13.5,
        filter: inClasses(['suburb', 'town', 'quarter']),
        layout: {
          'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']],
          'text-font': FONT,
          'text-size': ['interpolate', ['linear'], ['zoom'], 10.5, 11, 13.2, 12.5],
          'text-padding': isNight ? 20 : 16,
        },
        paint: {
          'text-color': palette.labelText,
          'text-halo-color': palette.labelHalo,
          'text-halo-width': 1.5,
        },
      },
      // Station labels only when close enough to read cleanly
      {
        id: 'station-name',
        type: 'symbol',
        source: 'stations',
        minzoom: 12.9,
        layout: {
          'text-field': ['get', 'name'],
          'text-font': FONT,
          'text-size': 11.5,
          'text-anchor': 'top',
          'text-offset': [0, 0.9],
          'text-padding': 6,
        },
        paint: {
          'text-color': palette.stationLabelText,
          'text-halo-color': palette.labelHalo,
          'text-halo-width': 1.6,
        },
      },
      // Active trip planner route layers (always crisp above base city)
      {
        id: 'route-walk',
        type: 'line',
        source: 'routeWalk',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': isNight ? '#FFFDF5' : '#101D23',
          'line-width': 3.5,
          'line-dasharray': [0.5, 2.2],
          'line-opacity': 0.95,
        },
      },
      {
        id: 'route-transit-casing',
        type: 'line',
        source: 'routeTransit',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': isNight ? '#060C12' : '#F4F1E8',
          'line-width': 10,
          'line-opacity': 0.78,
        },
      },
      {
        id: 'route-transit',
        type: 'line',
        source: 'routeTransit',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': ['interpolate', ['linear'], ['zoom'], 10, 5, 14, 6.5],
          'line-opacity': 1,
        },
      },
    ],
  };
}

/** Smoothly repaint the 14-layer style when lighting changes, with zero stuck transitions. */
export function updateStylePalette(
  map: MaplibreMap,
  solar: SolarState,
  palette: CityPalette
): void {
  const isNight = palette.isDarkUi;
  const polarDeg = Math.max(18, Math.min(82, 90 - Math.max(6, solar.altitudeDeg)));

  try {
    map.setLight({
      anchor: 'map',
      color: palette.lightColor,
      intensity: palette.lightIntensity,
      position: [1.35, solar.azimuthDeg, polarDeg],
    });
  } catch {
    // ignore
  }

  try {
    map.setSky({
      'sky-color': palette.skyColor,
      'horizon-color': palette.horizonColor,
      'fog-color': palette.fogColor,
      'sky-horizon-blend': 0.7,
      'horizon-fog-blend': 0.8,
      'fog-ground-blend': palette.fogBlend,
    });
  } catch {
    // ignore
  }

  const safePaint = (id: string, prop: string, val: unknown) => {
    try {
      if (map.getLayer(id)) {
        map.setPaintProperty(id, prop as never, val as never);
      }
    } catch {
      // ignore
    }
  };
  const safeLayout = (id: string, prop: string, val: unknown) => {
    try {
      if (map.getLayer(id)) {
        map.setLayoutProperty(id, prop as never, val as never);
      }
    } catch {
      // ignore
    }
  };

  safePaint('ground', 'background-color', palette.landBg);
  safePaint('park', 'fill-color', palette.park);
  safePaint('park', 'fill-opacity', isNight ? 0.72 : 0.85);
  safePaint('water', 'fill-color', palette.water);
  safePaint('waterway', 'line-color', palette.water);
  safePaint('street', 'line-color', palette.roadSubtle);
  safePaint('road', 'line-color', palette.roadMinor);
  safePaint('artery', 'line-color', palette.roadMajor);
  safePaint('mmts-line', 'line-color', palette.mmtsLineColor);
  safePaint('mmts-line', 'line-opacity', palette.mmtsLineOpacity);
  safePaint('mmts-line', 'line-width', isNight ? wide(0.9, 4.8) : wide(1.9, 5.4));
  safePaint('metro-casing-day', 'line-opacity', isNight ? 0 : ['interpolate', ['linear'], ['zoom'], 13.4, 0.88, 14.8, 0]);
  safePaint('metro-glow', 'line-opacity', isNight ? 0.28 : 0);
  safePaint('metro-line', 'line-width', isNight ? wide(1.5, 11) : wide(2.6, 12));
  safePaint('metro-line', 'line-opacity', [
    'interpolate',
    ['linear'],
    ['zoom'],
    13.2,
    isNight ? 0.85 : 0.96,
    14.8,
    0,
  ]);
  safePaint('buildings', 'fill-extrusion-color-transition', { duration: 0, delay: 0 });
  safePaint('buildings', 'fill-extrusion-color', [
    'interpolate',
    ['linear'],
    ['coalesce', ['get', 'render_height'], 6],
    0,
    palette.buildingLow,
    35,
    palette.buildingMid,
    120,
    palette.buildingHigh,
  ]);
  safePaint('buildings', 'fill-extrusion-opacity', palette.buildingOpacity);
  safePaint('station-dot', 'circle-color', palette.landBg);
  safePaint('place', 'text-color', palette.labelText);
  safePaint('place', 'text-halo-color', palette.labelHalo);
  safeLayout('place', 'text-padding', isNight ? 20 : 16);
  safePaint('station-name', 'text-color', palette.stationLabelText);
  safePaint('station-name', 'text-halo-color', palette.labelHalo);
  safePaint('route-walk', 'line-color', isNight ? '#FFFDF5' : '#101D23');
  safePaint('route-transit-casing', 'line-color', isNight ? '#060C12' : '#F4F1E8');
  safePaint('route-walk', 'line-color', isNight ? '#F0EAE0' : '#2C2620');
  safePaint('route-transit-casing', 'line-color', isNight ? '#080D13' : '#FFFFFF');
  safePaint('route-stops', 'circle-color', isNight ? '#0D141C' : '#FFFFFF');
  safePaint('route-stop-labels', 'text-color', isNight ? '#F7F3EA' : '#1E1B18');
  safePaint('route-stop-labels', 'text-halo-color', isNight ? '#080D13' : '#F5F1E9');
}

const METRO_FALLBACK: Record<string, string> = {
  red: '#FF2B35',
  blue: '#0098FF',
  green: '#25D366',
};

/** Populate MapLibre GeoJSON sources for slim MMTS rails, glowing Metro lines, and station rings. */
export function setNetworkGeoJson(
  map: MaplibreMap,
  metroShapes: MetroShapeData[],
  metroStations: StationInfo[],
  mmtsShapes: MmtsShapeData[],
  mmtsStations: StationInfo[]
): void {
  const lineSrc = map.getSource('lines') as GeoJSONSource | undefined;
  if (lineSrc) {
    const lineFeatures: Array<{
      type: 'Feature';
      properties: { mode: string; color: string };
      geometry: { type: 'LineString'; coordinates: Array<[number, number]> };
    }> = [];
    // Deduplicate metro corridor lines (one per routeId + direction? draw longest per routeId cleanly!)
    const bestMetroByRoute = new Map<string, MetroShapeData>();
    for (const sh of metroShapes) {
      const cur = bestMetroByRoute.get(sh.routeId);
      if (!cur || sh.totalLengthM > cur.totalLengthM) {
        bestMetroByRoute.set(sh.routeId, sh);
      }
    }
    for (const [routeId, sh] of bestMetroByRoute) {
      lineFeatures.push({
        type: 'Feature',
        properties: {
          mode: 'metro',
          color: METRO_FALLBACK[routeId.toLowerCase()] ?? '#E31E24',
        },
        geometry: {
          type: 'LineString',
          coordinates: sh.coords,
        },
      });
    }
    for (const sh of mmtsShapes) {
      lineFeatures.push({
        type: 'Feature',
        properties: {
          mode: 'mmts',
          color: '#D8E8F0',
        },
        geometry: {
          type: 'LineString',
          coordinates: sh.coords,
        },
      });
    }
    lineSrc.setData({ type: 'FeatureCollection', features: lineFeatures });
  }

  const stSrc = map.getSource('stations') as GeoJSONSource | undefined;
  if (stSrc) {
    const stFeatures: Array<{
      type: 'Feature';
      properties: { id: string; name: string; mode: string; color: string };
      geometry: { type: 'Point'; coordinates: [number, number] };
    }> = [];
    for (const s of metroStations) {
      stFeatures.push({
        type: 'Feature',
        properties: {
          id: s.id,
          name: s.name,
          mode: 'metro',
          color: s.isInterchange || s.lines.length > 1 ? '#FFFFFF' : s.lines[0]?.color ?? '#E31E24',
        },
        geometry: { type: 'Point', coordinates: [s.lng, s.lat] },
      });
    }
    for (const s of mmtsStations) {
      stFeatures.push({
        type: 'Feature',
        properties: {
          id: s.id,
          name: s.name,
          mode: 'mmts',
          color: '#C8DCE6',
        },
        geometry: { type: 'Point', coordinates: [s.lng, s.lat] },
      });
    }
    stSrc.setData({ type: 'FeatureCollection', features: stFeatures });
  }
}

/** Populate active trip planner route layers and dim base network slightly when a route is selected. */
export function setActiveRouteGeoJson(
  map: MaplibreMap,
  route: RouteOption | null,
  isNight: boolean
): void {
  const walkSrc = map.getSource('routeWalk') as GeoJSONSource | undefined;
  const transitSrc = map.getSource('routeTransit') as GeoJSONSource | undefined;
  const stopsSrc = map.getSource('routeStops') as GeoJSONSource | undefined;

  if (!route) {
    walkSrc?.setData(EMPTY_FC);
    transitSrc?.setData(EMPTY_FC);
    stopsSrc?.setData(EMPTY_FC);
    try {
      if (map.getLayer('metro-glow')) map.setPaintProperty('metro-glow', 'line-opacity', isNight ? 0.28 : 0);
      if (map.getLayer('metro-casing-day')) {
        map.setPaintProperty('metro-casing-day', 'line-opacity', isNight ? 0 : ['interpolate', ['linear'], ['zoom'], 13.4, 0.88, 14.8, 0]);
      }
      if (map.getLayer('mmts-line')) map.setPaintProperty('mmts-line', 'line-opacity', isNight ? 0.42 : 0.86);
      if (map.getLayer('metro-line')) {
        map.setPaintProperty('metro-line', 'line-opacity', [
          'interpolate', ['linear'], ['zoom'], 13.2, isNight ? 0.85 : 0.96, 14.8, 0,
        ]);
      }
    } catch {
      // ignore
    }
    return;
  }

  const walkFeatures: Array<{
    type: 'Feature';
    properties: Record<string, never>;
    geometry: { type: 'LineString'; coordinates: Array<[number, number]> };
  }> = [];
  const transitFeatures: Array<{
    type: 'Feature';
    properties: { color: string; mode: string };
    geometry: { type: 'LineString'; coordinates: Array<[number, number]> };
  }> = [];
  const stopFeatures: Array<{
    type: 'Feature';
    properties: { name: string; color: string; radius: number };
    geometry: { type: 'Point'; coordinates: [number, number] };
  }> = [];

  for (const leg of route.legs) {
    if (leg.coords.length >= 2) {
      if (leg.mode === 'walk') {
        walkFeatures.push({
          type: 'Feature',
          properties: {},
          geometry: { type: 'LineString', coordinates: leg.coords },
        });
      } else {
        let cinemaColor = leg.lineColor;
        const lc = leg.lineColor.toLowerCase();
        if (leg.mode === 'metro') {
          if (lc.includes('e31e24') || leg.routeId === 'red') cinemaColor = isNight ? '#FF6066' : '#D63846';
          else if (lc.includes('1f9a48') || leg.routeId === 'green') cinemaColor = isNight ? '#21CF78' : '#1E8F48';
          else cinemaColor = isNight ? '#4DBDFF' : '#1F85DE';
        } else if (leg.mode === 'bus') {
          cinemaColor = isNight ? '#FFBB42' : '#BB5100';
        } else if (leg.mode === 'mmts') {
          cinemaColor = isNight ? '#D5E0E3' : '#1E3140';
        }
        transitFeatures.push({
          type: 'Feature',
          properties: { color: cinemaColor, mode: leg.mode },
          geometry: { type: 'LineString', coordinates: leg.coords },
        });
      }
    }
    stopFeatures.push({
      type: 'Feature',
      properties: {
        name: leg.from.name,
        color: leg.mode === 'walk' ? (isNight ? '#F0EAE0' : '#2C2620') : leg.lineColor,
        radius: 5.5,
      },
      geometry: { type: 'Point', coordinates: [leg.from.lng, leg.from.lat] },
    });
  }
  const lastLeg = route.legs[route.legs.length - 1];
  if (lastLeg) {
    stopFeatures.push({
      type: 'Feature',
      properties: {
        name: lastLeg.to.name,
        color: lastLeg.mode === 'walk' ? (isNight ? '#F0EAE0' : '#2C2620') : lastLeg.lineColor,
        radius: 6.5,
      },
      geometry: { type: 'Point', coordinates: [lastLeg.to.lng, lastLeg.to.lat] },
    });
  }

  walkSrc?.setData({ type: 'FeatureCollection', features: walkFeatures });
  transitSrc?.setData({ type: 'FeatureCollection', features: transitFeatures });
  stopsSrc?.setData({ type: 'FeatureCollection', features: stopFeatures });

  // Dim background rail layers so the chosen journey pops cleanly
  try {
    if (map.getLayer('metro-glow')) map.setPaintProperty('metro-glow', 'line-opacity', isNight ? 0.07 : 0.02);
    if (map.getLayer('mmts-line')) map.setPaintProperty('mmts-line', 'line-opacity', 0.16);
    if (map.getLayer('metro-line')) map.setPaintProperty('metro-line', 'line-opacity', 0.22);
  } catch {
    // ignore
  }
}

/** Sync MapLibre GeoJSON rail lines & station dots/names with layer toggles. */
export function applyStyleLayerVisibility(
  map: MaplibreMap,
  showMetro: boolean,
  showMmts: boolean,
  excludeStationId?: string | null
): void {
  const safeVis = (id: string, visible: boolean) => {
    try {
      if (map.getLayer(id)) {
        map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
      }
    } catch {
      // ignore
    }
  };
  safeVis('metro-casing-day', showMetro);
  safeVis('metro-glow', showMetro);
  safeVis('metro-line', showMetro);
  safeVis('mmts-line', showMmts);

  const modes: string[] = [];
  if (showMetro) modes.push('metro');
  if (showMmts) modes.push('mmts');
  const dotFilter =
    modes.length === 0
      ? ['==', ['get', 'mode'], '__none__']
      : modes.length === 2
        ? null
        : ['==', ['get', 'mode'], modes[0]];
  try {
    if (map.getLayer('station-dot')) {
      map.setFilter('station-dot', dotFilter as never);
    }
    if (map.getLayer('station-name')) {
      if (excludeStationId) {
        const excl = ['!=', ['get', 'id'], excludeStationId];
        const nameFilter = dotFilter ? ['all', dotFilter, excl] : excl;
        map.setFilter('station-name', nameFilter as never);
      } else {
        map.setFilter('station-name', dotFilter as never);
      }
    }
  } catch {
    // ignore
  }
}
