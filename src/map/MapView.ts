import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import {
  Map as MaplibreMap,
  NavigationControl,
  setWorkerUrl,
  StyleSpecification,
} from 'maplibre-gl';
import { CityPalette } from './themePalette';
import { SolarState } from '../sim/types';
import { ThreeOverlay } from '../three/ThreeOverlay';

// Trap #1: MapLibre GL JS v6 under Vite needs its worker URL set explicitly.
setWorkerUrl(maplibreWorkerUrl);

const OPENFREEMAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty';

export interface MapViewCallbacks {
  onReady: (map: MaplibreMap) => void;
  onClick: (x: number, y: number, isTouch: boolean) => void;
  onUserDrag: () => void;
}

export class MapView {
  public readonly map: MaplibreMap;
  private overlay: ThreeOverlay;
  private styleReady = false;
  private lastPalette: CityPalette | null = null;
  private lastSolar: SolarState | null = null;
  private pointerDownPos: { x: number; y: number; type: string } | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private userZoomOrEase = false;

  constructor(
    container: HTMLElement,
    overlay: ThreeOverlay,
    initialSolar: SolarState,
    initialPalette: CityPalette,
    callbacks: MapViewCallbacks
  ) {
    this.overlay = overlay;
    this.lastSolar = initialSolar;
    this.lastPalette = initialPalette;

    this.map = new MaplibreMap({
      container,
      style: OPENFREEMAP_STYLE,
      center: [78.462, 17.423],
      zoom: 13.4,
      pitch: 58,
      bearing: -18,
      minZoom: 9.8,
      maxZoom: 18.6,
      maxPitch: 75,
      attributionControl: false,
      canvasContextAttributes: {
        antialias: true,
        powerPreference: 'high-performance',
      },
      // Restrict loosely around Telangana metro corridor so users stay oriented
      maxBounds: [
        [77.85, 16.95],
        [79.35, 17.95],
      ],
    });

    this.map.addControl(
      new NavigationControl({
        showCompass: true,
        showZoom: true,
        visualizePitch: true,
      }),
      'top-right'
    );

    // Handle click vs drag cleanly for both mouse and touch
    const canvas = this.map.getCanvas();
    const onPointerDown = (e: PointerEvent) => {
      this.pointerDownPos = { x: e.clientX, y: e.clientY, type: e.pointerType };
    };
    const onPointerUp = (e: PointerEvent) => {
      if (!this.pointerDownPos) return;
      const dx = e.clientX - this.pointerDownPos.x;
      const dy = e.clientY - this.pointerDownPos.y;
      const pType = this.pointerDownPos.type;
      this.pointerDownPos = null;
      if (dx * dx + dy * dy <= 36) {
        const rect = canvas.getBoundingClientRect();
        callbacks.onClick(e.clientX - rect.left, e.clientY - rect.top, pType === 'touch');
      }
    };
    canvas.addEventListener('pointerdown', onPointerDown, { passive: true });
    canvas.addEventListener('pointerup', onPointerUp, { passive: true });

    // Cancel vehicle follow on user pan; pause center follow during zoom/rotate/pitch/ease transitions
    this.map.on('dragstart', (ev) => {
      if (ev.originalEvent) callbacks.onUserDrag();
    });
    this.map.on('zoomstart', () => {
      this.userZoomOrEase = true;
    });
    this.map.on('rotatestart', () => {
      this.userZoomOrEase = true;
    });
    this.map.on('pitchstart', () => {
      this.userZoomOrEase = true;
    });
    const clearZoomEase = () => {
      this.userZoomOrEase = false;
    };
    this.map.on('zoomend', clearZoomEase);
    this.map.on('rotateend', clearZoomEase);
    this.map.on('pitchend', clearZoomEase);
    this.map.on('moveend', clearZoomEase);

    this.map.on('style.load', () => {
      this.styleReady = true;
      this.prepareStyleLayers();
      this.applyAtmosphere(this.lastSolar!, this.lastPalette!);
      if (!this.map.getLayer(this.overlay.id)) {
        // Place 3D transit layer above buildings; labels sit cleanly beneath or above
        this.map.addLayer(this.overlay);
      }
      callbacks.onReady(this.map);
    });

    this.resizeObserver = new ResizeObserver(() => {
      this.map.resize();
    });
    this.resizeObserver.observe(container);
  }

  private prepareStyleLayers(): void {
    const style = this.map.getStyle() as StyleSpecification | undefined;
    if (!style || !style.layers) return;

    for (const layer of style.layers) {
      const id = layer.id;

      // Suppress noisy default POI / transit / highway shield clutter that competes with our 3D model
      if (
        id.startsWith('poi') ||
        id === 'airport' ||
        id.includes('shield') ||
        id.includes('one_way_arrow') ||
        id.includes('transit_rail') ||
        id.includes('major_rail')
      ) {
        try {
          this.map.setLayoutProperty(id, 'visibility', 'none');
        } catch {
          // ignore
        }
        continue;
      }

      // Ensure 3D buildings appear immediately at opening zoom 13.4 with sculpted relief
      if (id === 'building-3d') {
        try {
          this.map.setLayerZoomRange('building-3d', 12.0, 24);
          this.map.setPaintProperty('building-3d', 'fill-extrusion-vertical-gradient', true);
          this.map.setPaintProperty('building-3d', 'fill-extrusion-color-transition', {
            duration: 0,
            delay: 0,
          });
          this.map.setPaintProperty('building-3d', 'fill-extrusion-opacity-transition', {
            duration: 0,
            delay: 0,
          });
          this.map.setPaintProperty('building-3d', 'fill-extrusion-height', [
            'interpolate',
            ['linear'],
            ['zoom'],
            12.0,
            ['*', ['coalesce', ['get', 'render_height'], 9], 0.8],
            13.2,
            ['coalesce', ['get', 'render_height'], 9],
          ]);
          this.map.setPaintProperty('building-3d', 'fill-extrusion-base', [
            'coalesce',
            ['get', 'render_min_height'],
            0,
          ]);
        } catch {
          // ignore if schema differs
        }
      }

      // Hide flat building fill only at zoom >= 15.5? Leave subtle footprint underneath.
      if (id === 'building') {
        try {
          this.map.setLayerZoomRange('building', 12.0, 24);
        } catch {
          // ignore
        }
      }
    }
  }

  public applyAtmosphere(solar: SolarState, palette: CityPalette): void {
    this.lastSolar = solar;
    this.lastPalette = palette;
    if (!this.styleReady) return;

    const style = this.map.getStyle();
    if (!style || !style.layers) return;

    // 1. Solar directional lighting for 3D fill-extrusion buildings
    // MapLibre polar angle: 0 = straight down (zenith), 90 = horizon
    const polarDeg = Math.max(18, Math.min(82, 90 - Math.max(6, solar.altitudeDeg)));
    try {
      this.map.setLight({
        anchor: 'map',
        color: palette.lightColor,
        intensity: palette.lightIntensity,
        position: [1.35, solar.azimuthDeg, polarDeg],
      });
    } catch {
      // ignore
    }

    // 2. Sky & horizon atmosphere
    try {
      this.map.setSky({
        'sky-color': palette.skyColor,
        'horizon-color': palette.horizonColor,
        'fog-color': palette.fogColor,
        'fog-ground-blend': palette.fogBlend,
        'horizon-fog-blend': 0.55,
        'sky-horizon-blend': 0.45,
        'atmosphere-blend': 0.72,
      });
    } catch {
      // ignore if unsupported
    }

    // 3. Restyle EVERY base vector layer continuously (no glowing un-styled polygons at night)
    for (const layer of style.layers) {
      const id = layer.id;
      const type = layer.type;

      try {
        if (type === 'background') {
          this.map.setPaintProperty(id, 'background-color', palette.landBg);
        } else if (type === 'raster' && id === 'natural_earth') {
          this.map.setPaintProperty(id, 'raster-opacity', palette.isDarkUi ? 0.08 : 0.25);
        } else if (type === 'fill') {
          if (id === 'landcover_wetland') {
            this.map.setPaintProperty(id, 'fill-opacity', palette.isDarkUi ? 0 : 0.75);
          } else if (id === 'water' || id.startsWith('water_')) {
            this.map.setPaintProperty(id, 'fill-color', palette.water);
          } else if (
            id.includes('park') ||
            id.includes('landcover_wood') ||
            id.includes('landcover_grass') ||
            id === 'landuse_pitch' ||
            id === 'landuse_track' ||
            id === 'landuse_cemetery'
          ) {
            this.map.setPaintProperty(id, 'fill-color', palette.park);
            this.map.setPaintProperty(id, 'fill-opacity', palette.isDarkUi ? 0.65 : 0.8);
          } else if (id === 'building') {
            this.map.setPaintProperty(id, 'fill-color', palette.buildingLow);
            this.map.setPaintProperty(id, 'fill-outline-color', palette.roadCasing);
          } else if (id === 'road_area_pattern') {
            this.map.setPaintProperty(id, 'fill-opacity', palette.isDarkUi ? 0 : 0.35);
          } else if (
            id.includes('aeroway') ||
            id.includes('road_area')
          ) {
            this.map.setPaintProperty(id, 'fill-color', palette.roadMinor);
            this.map.setPaintProperty(id, 'fill-opacity', palette.isDarkUi ? 0.72 : 0.9);
          } else if (
            id === 'landuse_hospital' ||
            id === 'landuse_school' ||
            id === 'landuse_residential' ||
            id === 'landcover_sand' ||
            id === 'landcover_ice'
          ) {
            // Keep institutional/aerodrome/landuse pads quiet so transit owns the contrast
            this.map.setPaintProperty(id, 'fill-color', palette.landBg);
            this.map.setPaintProperty(id, 'fill-opacity', palette.isDarkUi ? 0.9 : 0.45);
          } else {
            this.map.setPaintProperty(id, 'fill-color', palette.landBg);
          }
        } else if (type === 'fill-extrusion' && id === 'building-3d') {
          this.map.setPaintProperty(id, 'fill-extrusion-color', [
            'interpolate',
            ['linear'],
            ['coalesce', ['get', 'render_height'], 8],
            0,
            palette.buildingLow,
            18,
            palette.buildingMid,
            55,
            palette.buildingHigh,
          ]);
          this.map.setPaintProperty(id, 'fill-extrusion-opacity', palette.buildingOpacity);
        } else if (type === 'line') {
          if (id.includes('waterway')) {
            this.map.setPaintProperty(id, 'line-color', palette.water);
          } else if (id.includes('aeroway')) {
            this.map.setPaintProperty(id, 'line-color', palette.roadCasing);
            this.map.setPaintProperty(id, 'line-opacity', palette.isDarkUi ? 0.45 : 0.7);
          } else if (id.includes('casing')) {
            this.map.setPaintProperty(id, 'line-color', palette.roadCasing);
          } else if (
            id.includes('road_motorway') ||
            id.includes('road_trunk') ||
            id.includes('road_primary') ||
            id.includes('bridge_motorway') ||
            id.includes('bridge_trunk') ||
            id.includes('bridge_primary')
          ) {
            this.map.setPaintProperty(id, 'line-color', palette.roadMajor);
          } else if (id.includes('road_') || id.includes('bridge_') || id.includes('tunnel_')) {
            if (!id.includes('rail')) {
              this.map.setPaintProperty(id, 'line-color', palette.roadMinor);
            }
          } else if (id.includes('park_outline')) {
            this.map.setPaintProperty(id, 'line-color', palette.park);
          } else if (id.includes('boundary')) {
            this.map.setPaintProperty(id, 'line-opacity', palette.isDarkUi ? 0.16 : 0.25);
          }
        } else if (type === 'symbol') {
          this.map.setPaintProperty(id, 'text-color', palette.labelText);
          this.map.setPaintProperty(id, 'text-halo-color', palette.labelHalo);
          this.map.setPaintProperty(id, 'text-halo-width', 1.2);
        }
      } catch {
        // skip layers without matching paint property
      }
    }
  }

  public focusOnVehicle(lng: number, lat: number, immediateZoom?: number): void {
    const targetZoom = immediateZoom ?? Math.max(this.map.getZoom(), 15.8);
    this.userZoomOrEase = true;
    this.map.easeTo({
      center: [lng, lat],
      zoom: targetZoom,
      pitch: Math.max(this.map.getPitch(), 56),
      duration: 650,
      easing: (t) => 1 - Math.pow(1 - t, 3),
    });
  }

  public followCenter(lng: number, lat: number): void {
    // Do not cancel in-progress user zoom/pitch/bearing animations
    if (this.map.isZooming() || this.map.isRotating() || this.userZoomOrEase) return;
    this.map.setCenter([lng, lat]);
  }

  public focusOnStation(lng: number, lat: number): void {
    this.userZoomOrEase = true;
    this.map.easeTo({
      center: [lng, lat],
      zoom: Math.max(this.map.getZoom(), 15.4),
      pitch: Math.max(this.map.getPitch(), 52),
      duration: 700,
    });
  }

  public triggerRepaint(): void {
    this.map.triggerRepaint();
  }

  public destroy(): void {
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.map.remove();
  }
}
