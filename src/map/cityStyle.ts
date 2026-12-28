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
          'line-width': wide(0.9, 4.8),
        },
      },
      // Soft atmospheric bloom under each Metro line (capped blur for sharp color + 60 FPS GPU fill)
      {
        id: 'metro-glow',
        type: 'line',
        source: 'lines',
        filter: ['==', ['get', 'mode'], 'metro'],
        layout: { 'line-join': 'round' },
        paint: {
          'line-color': ['get', 'color'],
          'line-opacity': isNight ? 0.28 : 0.06,
          'line-width': wide(11, 38),
          'line-blur': wide(7, 22),
        },
      },
      // Crisp glowing Metro line ribbon at overview, handing off smoothly to 3D viaducts at zoom 13.5..15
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
            isNight ? 0.85 : 0.72,
            14.8,
            0,
          ],
          'line-width': wide(1.5, 11),
        },
      },
      // Sculpted 3D buildings loaded only when zoomed in >= 13.0 for locked 60 FPS overview
      {
        id: 'buildings',
        type: 'fill-extrusion',
        source: 'osm',
        'source-layer': 'building',
        minzoom: 13.0,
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
  safePaint('metro-glow', 'line-opacity', isNight ? 0.28 : 0.06);
  safePaint('metro-line', 'line-opacity', [
    'interpolate',
    ['linear'],
    ['zoom'],
    13.2,
    isNight ? 0.85 : 0.72,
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
      properties: { name: string; mode: string; color: string };
      geometry: { type: 'Point'; coordinates: [number, number] };
    }> = [];
    for (const s of metroStations) {
      stFeatures.push({
        type: 'Feature',
        properties: {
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

/** Sync MapLibre GeoJSON rail lines & station dots/names with layer toggles. */
export function applyStyleLayerVisibility(
  map: MaplibreMap,
  showMetro: boolean,
  showMmts: boolean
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
  safeVis('metro-glow', showMetro);
  safeVis('metro-line', showMetro);
  safeVis('mmts-line', showMmts);

  const modes: string[] = [];
  if (showMetro) modes.push('metro');
  if (showMmts) modes.push('mmts');
  const filter =
    modes.length === 0
      ? ['==', ['get', 'mode'], '__none__']
      : modes.length === 2
        ? null
        : ['==', ['get', 'mode'], modes[0]];
  for (const id of ['station-dot', 'station-name']) {
    try {
      if (map.getLayer(id)) {
        map.setFilter(id, filter as never);
      }
    } catch {
      // ignore
    }
  }
}
