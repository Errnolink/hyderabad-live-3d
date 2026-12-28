import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import {
  Map as MaplibreMap,
  NavigationControl,
  setWorkerUrl,
} from 'maplibre-gl';
import { CityPalette } from './themePalette';
import {
  applyStyleLayerVisibility,
  buildCityStyle,
  setActiveRouteGeoJson,
  setNetworkGeoJson,
  updateStylePalette,
} from './cityStyle';
import type { RouteOption } from '../sim/routingTypes';
import {
  LayerVisibility,
  MetroShapeData,
  MmtsShapeData,
  SolarState,
  StationInfo,
} from '../sim/types';
import { ThreeOverlay } from '../three/ThreeOverlay';

// Trap #1: MapLibre GL JS v6 under Vite needs its worker URL set explicitly.
setWorkerUrl(maplibreWorkerUrl);

export interface MapViewCallbacks {
  onReady: (map: MaplibreMap) => void;
  onClick: (x: number, y: number, isTouch: boolean) => void;
  onUserDrag: () => void;
}

export class MapView {
  public readonly map: MaplibreMap;
  private overlay: ThreeOverlay;
  private styleReady = false;
  private lastPalette: CityPalette;
  private lastSolar: SolarState;
  private pointerDownPos: { x: number; y: number; type: string } | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private userZoomOrEase = false;
  private lastVisibility: LayerVisibility = { metro: true, bus: true, mmts: true };
  private selectedStationId: string | null = null;
  private activeRoute: RouteOption | null = null;
  private onPickCoord?: (lng: number, lat: number) => void;
  private pendingNetwork: {
    metroShapes: MetroShapeData[];
    metroStations: StationInfo[];
    mmtsShapes: MmtsShapeData[];
    mmtsStations: StationInfo[];
  } = {
    metroShapes: [],
    metroStations: [],
    mmtsShapes: [],
    mmtsStations: [],
  };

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

    const isPhone = container.clientWidth > 0 && container.clientWidth < 680;

    this.map = new MaplibreMap({
      container,
      style: buildCityStyle(initialSolar, initialPalette),
      // Opening view frames all three Metro lines, the MMTS loop, and bus corridors edge-to-edge
      center: isPhone ? [78.466, 17.418] : [78.473, 17.417],
      zoom: isPhone ? 10.65 : 11.78,
      pitch: isPhone ? 50 : 56,
      bearing: isPhone ? -6 : -10,
      minZoom: 9.6,
      maxZoom: 18.6,
      maxPitch: 75,
      attributionControl: false,
      canvasContextAttributes: {
        antialias: true,
        powerPreference: 'high-performance',
      },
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
        const cx = e.clientX - rect.left;
        const cy = e.clientY - rect.top;
        if (this.onPickCoord) {
          const ll = this.map.unproject([cx, cy]);
          this.onPickCoord(ll.lng, ll.lat);
          return;
        }
        callbacks.onClick(cx, cy, pType === 'touch');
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
      updateStylePalette(this.map, this.lastSolar, this.lastPalette);
      this.flushNetworkGeoJson();
      applyStyleLayerVisibility(this.map, this.lastVisibility.metro, this.lastVisibility.mmts);
      if (!this.map.getLayer(this.overlay.id)) {
        // Insert 3D vehicles & viaducts below symbol labels & route overlay
        const beforeId = this.map.getLayer('place') ? 'place' : undefined;
        this.map.addLayer(this.overlay, beforeId);
      }
      if (this.activeRoute) {
        setActiveRouteGeoJson(this.map, this.activeRoute, this.lastPalette.isDarkUi);
      }
      callbacks.onReady(this.map);
    });

    this.resizeObserver = new ResizeObserver(() => {
      this.map.resize();
    });
    this.resizeObserver.observe(container);
  }

  public setNetworkOverlay(data: Partial<typeof this.pendingNetwork>): void {
    this.pendingNetwork = { ...this.pendingNetwork, ...data };
    if (this.styleReady) {
      this.flushNetworkGeoJson();
    }
  }

  private flushNetworkGeoJson(): void {
    setNetworkGeoJson(
      this.map,
      this.pendingNetwork.metroShapes,
      this.pendingNetwork.metroStations,
      this.pendingNetwork.mmtsShapes,
      this.pendingNetwork.mmtsStations
    );
  }

  public setPickCoordHandler(cb?: (lng: number, lat: number) => void): void {
    this.onPickCoord = cb;
    this.map.getCanvas().style.cursor = cb ? 'crosshair' : '';
  }

  public setActiveRoute(route: RouteOption | null, shouldFit = true): void {
    this.activeRoute = route;
    if (!this.styleReady) return;
    setActiveRouteGeoJson(this.map, route, this.lastPalette.isDarkUi);
    if (route && shouldFit) {
      let minLng = Infinity;
      let maxLng = -Infinity;
      let minLat = Infinity;
      let maxLat = -Infinity;
      for (const leg of route.legs) {
        for (const [lng, lat] of leg.coords) {
          if (lng < minLng) minLng = lng;
          if (lng > maxLng) maxLng = lng;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
        }
      }
      if (Number.isFinite(minLng)) {
        this.userZoomOrEase = true;
        const isPhone = this.map.getContainer().clientWidth <= 760;
        const reducedMotion =
          typeof window !== 'undefined' &&
          window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        this.map.fitBounds(
          [
            [minLng, minLat],
            [maxLng, maxLat],
          ],
          {
            padding: isPhone
              ? { top: 290, bottom: 195, left: 44, right: 44 }
              : { top: 155, bottom: 225, left: 170, right: 170 },
            pitch: isPhone ? 24 : 36,
            maxZoom: 15.6,
            duration: reducedMotion ? 0 : 850,
          }
        );
      }
    }
  }

  public setLayerVisibility(vis: LayerVisibility): void {
    this.lastVisibility = vis;
    if (this.styleReady) {
      applyStyleLayerVisibility(this.map, vis.metro, vis.mmts, this.selectedStationId);
    }
  }

  public setSelectedStationId(id: string | null): void {
    this.selectedStationId = id;
    if (this.styleReady) {
      applyStyleLayerVisibility(
        this.map,
        this.lastVisibility.metro,
        this.lastVisibility.mmts,
        this.selectedStationId
      );
    }
  }

  public applyAtmosphere(solar: SolarState, palette: CityPalette): void {
    this.lastSolar = solar;
    this.lastPalette = palette;
    if (!this.styleReady) return;
    updateStylePalette(this.map, solar, palette);
  }

  public focusOnVehicle(lng: number, lat: number, immediateZoom?: number): void {
    const targetZoom = immediateZoom ?? Math.max(this.map.getZoom(), 15.6);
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
    if (this.map.isZooming() || this.map.isRotating() || this.userZoomOrEase) return;
    this.map.setCenter([lng, lat]);
  }

  public focusOnStation(lng: number, lat: number): void {
    this.userZoomOrEase = true;
    this.map.easeTo({
      center: [lng, lat],
      zoom: Math.max(this.map.getZoom(), 15.2),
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
