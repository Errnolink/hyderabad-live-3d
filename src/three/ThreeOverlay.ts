import type { CustomLayerInterface, CustomRenderMethodInput, Map as MaplibreMap } from 'maplibre-gl';
import * as THREE from 'three';
import {
  LayerVisibility,
  MetroShapeData,
  MetroStationData,
  MmtsShapeData,
  MmtsStationData,
  SelectedTarget,
  SolarState,
  StationInfo,
  TransitKind,
  VehiclePose,
} from '../sim/types';
import { CityPalette } from '../map/themePalette';
import {
  createBusGeometry,
  createHeadlightGeometry,
  createMetroCarGeometry,
  createMmtsCarGeometry,
  createRibbonGeometry,
  createSelectionRingGeometry,
  createStationPylonGeometry,
  createViaductPierGeometry,
} from './geometries';
import {
  bearingDegToLocalYaw,
  computeLocalClipMatrix,
  enuDirToLocal,
  latToLocalZ,
  lngToLocalX,
} from './mercator';

const MAX_METRO_CARS = 600;
const MAX_BUSES = 5000;
const MAX_MMTS_CARS = 400;
const MAX_HEADLIGHTS = 5800;
const MAX_STATIONS_STD = 220;
const MAX_STATIONS_INT = 60;
const MAX_VIADUCT_PIERS = 2800;

export const METRO_DECK_TOP_M = 10.6;
export const METRO_DECK_BOTTOM_M = 9.0;
export const MMTS_RAIL_TOP_M = 0.32;

const DEFAULT_BUS_MOVING_COLOR = '#E86A24';
const DEFAULT_BUS_STOPPED_COLOR = '#B57852';
const DEFAULT_MMTS_COLOR = '#1F7A8C';

const METRO_LINE_FALLBACK_COLORS: Record<string, string> = {
  RED: '#E31E24',
  R: '#E31E24',
  C1: '#E31E24',
  BLUE: '#0066B3',
  B: '#0066B3',
  C3: '#0066B3',
  GREEN: '#009B4D',
  G: '#009B4D',
  C2: '#009B4D',
};

function resolveMetroLineColor(routeId: string, overrideMap?: Record<string, string>): string {
  if (overrideMap && overrideMap[routeId]) return overrideMap[routeId];
  const upper = routeId.toUpperCase();
  if (METRO_LINE_FALLBACK_COLORS[upper]) return METRO_LINE_FALLBACK_COLORS[upper];
  if (upper.includes('RED') || upper.includes('L1') || upper.includes('C1')) return '#E31E24';
  if (upper.includes('BLUE') || upper.includes('L3') || upper.includes('C3')) return '#0066B3';
  if (upper.includes('GREEN') || upper.includes('L2') || upper.includes('C2')) return '#009B4D';
  return '#E31E24';
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

interface StoredStation {
  id: string;
  kind: 'metro' | 'mmts';
  x: number;
  y: number;
  z: number;
  isInterchange: boolean;
  color: string;
}

interface PickPoint {
  type: 'vehicle' | 'station';
  kind: TransitKind;
  id: string;
  x: number;
  y: number;
  z: number;
}

/**
 * High-performance Three.js CustomLayerInterface overlay for MapLibre GL JS v6.
 * Renders Hyderabad's elevated Metro viaducts, MMTS ground tracks, architectural station
 * plinths, and ~4,000+ instanced vehicles with zero per-frame geometry allocation.
 */
export class ThreeOverlay implements CustomLayerInterface {
  public readonly id = 'hyd-transit-3d';
  public readonly type = 'custom' as const;
  public readonly renderingMode = '3d' as const;

  private map: MaplibreMap | null = null;
  private renderer: THREE.WebGLRenderer | null = null;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.Camera();

  // Lighting
  private readonly sunLight = new THREE.DirectionalLight(0xfff3dc, 1.55);
  private readonly hemiLight = new THREE.HemisphereLight(0xdceaf2, 0xa99c87, 0.95);

  // Scene groups
  private readonly metroInfraGroup = new THREE.Group();
  private readonly mmtsInfraGroup = new THREE.Group();

  // Materials (kept references for continuous day/dusk/night updates)
  private readonly metroMat: THREE.MeshLambertMaterial;
  private readonly busMat: THREE.MeshLambertMaterial;
  private readonly mmtsMat: THREE.MeshLambertMaterial;
  private readonly viaductDeckMat: THREE.MeshLambertMaterial;
  private readonly viaductPierMat: THREE.MeshLambertMaterial;
  private readonly railBedMat: THREE.MeshLambertMaterial;
  private readonly mmtsStripeMat: THREE.MeshBasicMaterial;
  private readonly stationMat: THREE.MeshLambertMaterial;
  private readonly headlightMat: THREE.MeshBasicMaterial;
  private readonly selectionRingMat: THREE.MeshBasicMaterial;
  private readonly metroStripeMats: THREE.MeshBasicMaterial[] = [];

  // Shared geometries
  private readonly metroCarGeom = createMetroCarGeometry();
  private readonly busGeom = createBusGeometry();
  private readonly mmtsCarGeom = createMmtsCarGeometry();
  private readonly stationStdGeom = createStationPylonGeometry(false);
  private readonly stationIntGeom = createStationPylonGeometry(true);
  private readonly headlightGeom = createHeadlightGeometry();
  private readonly selectionRingGeom = createSelectionRingGeometry(0.76, 1.0, 48);
  private readonly viaductPierGeom = createViaductPierGeometry();

  // Pre-allocated InstancedMeshes
  private readonly metroCarsMesh: THREE.InstancedMesh;
  private readonly busesMesh: THREE.InstancedMesh;
  private readonly mmtsCarsMesh: THREE.InstancedMesh;
  private readonly metroStationsStdMesh: THREE.InstancedMesh;
  private readonly metroStationsIntMesh: THREE.InstancedMesh;
  private readonly mmtsStationsMesh: THREE.InstancedMesh;
  private readonly headlightsMesh: THREE.InstancedMesh;
  private readonly viaductPiersMesh: THREE.InstancedMesh;
  private readonly selectionRingMesh: THREE.Mesh;

  // Dynamic data caches for zoom-adaptive rescaling and fast picking
  private visibility: LayerVisibility = { metro: true, bus: true, mmts: true };
  private metroPoses: VehiclePose[] = [];
  private busPoses: VehiclePose[] = [];
  private mmtsPoses: VehiclePose[] = [];

  private metroShapes: MetroShapeData[] = [];
  private metroLineColors: Record<string, string> = {};
  private metroStations: StoredStation[] = [];
  private mmtsShapes: MmtsShapeData[] = [];
  private mmtsStations: StoredStation[] = [];

  private selectedTarget: SelectedTarget | null = null;
  private selectedPosLocal: THREE.Vector3 | null = null;

  private lastZoom = -1;
  private vehiclesDirty = false;
  private stationsDirty = false;
  private windowGlow = 0.2;
  private lastClipMatrix = new THREE.Matrix4();
  private hasClipMatrix = false;

  // Track active counts for fast picking without scanning unused slots
  private readonly pickPoints: PickPoint[] = [];

  // Track drawing buffer size so window resizes keep Three.js viewport in sync
  private lastBufW = 0;
  private lastBufH = 0;

  // Color cache to avoid parsing hex strings 4,000x per frame
  private readonly colorCache = new Map<string, THREE.Color>();

  // Scratch math objects (zero allocations in hot loops)
  private readonly _mat = new THREE.Matrix4();
  private readonly _pos = new THREE.Vector3();
  private readonly _scale = new THREE.Vector3();
  private readonly _quat = new THREE.Quaternion();
  private readonly _yAxis = new THREE.Vector3(0, 1, 0);
  private readonly _projVec = new THREE.Vector4();
  private readonly _sunVec = new THREE.Vector3();

  // Dynamic infrastructure geometries tracked separately for clean disposal on rebuild/remove
  private metroInfraGeoms: THREE.BufferGeometry[] = [];
  private mmtsInfraGeoms: THREE.BufferGeometry[] = [];

  constructor(initialSolar?: SolarState, initialPalette?: CityPalette) {
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorld.identity();
    this.camera.matrixWorldInverse.identity();

    this.sunLight.position.set(120, 260, 80);
    this.scene.add(this.sunLight);
    this.scene.add(this.hemiLight);
    this.scene.add(this.metroInfraGroup);
    this.scene.add(this.mmtsInfraGroup);

    // Materials: Lambert gives crisp architectural shading at minimum shader cost for 4,000+ instances
    this.metroMat = new THREE.MeshLambertMaterial({ vertexColors: true, color: 0xffffff });
    this.busMat = new THREE.MeshLambertMaterial({ vertexColors: true, color: 0xffffff });
    this.mmtsMat = new THREE.MeshLambertMaterial({ vertexColors: true, color: 0xffffff });
    this.stationMat = new THREE.MeshLambertMaterial({ vertexColors: true, color: 0xffffff });

    this.viaductDeckMat = new THREE.MeshLambertMaterial({
      color: 0x8b8173,
      transparent: true,
      opacity: 0.82,
    });
    this.viaductPierMat = new THREE.MeshLambertMaterial({
      color: 0x7c7366,
      transparent: true,
      opacity: 0.78,
    });
    this.railBedMat = new THREE.MeshLambertMaterial({
      color: 0x4e5a63,
      transparent: true,
      opacity: 0.72,
    });
    this.mmtsStripeMat = new THREE.MeshBasicMaterial({
      color: 0x165563,
      transparent: true,
      opacity: 0.78,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    this.headlightMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    this.selectionRingMat = new THREE.MeshBasicMaterial({
      color: 0xf4c44e,
      transparent: true,
      opacity: 0.94,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
    });

    // Helper to build pre-allocated dynamic InstancedMeshes
    const makeInst = (
      geom: THREE.BufferGeometry,
      mat: THREE.Material,
      maxCount: number,
      dynamic = true
    ): THREE.InstancedMesh => {
      const m = new THREE.InstancedMesh(geom, mat, maxCount);
      m.count = 0;
      m.frustumCulled = false;
      if (dynamic) {
        m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      }
      return m;
    };

    this.metroCarsMesh = makeInst(this.metroCarGeom, this.metroMat, MAX_METRO_CARS);
    this.busesMesh = makeInst(this.busGeom, this.busMat, MAX_BUSES);
    this.mmtsCarsMesh = makeInst(this.mmtsCarGeom, this.mmtsMat, MAX_MMTS_CARS);
    this.headlightsMesh = makeInst(this.headlightGeom, this.headlightMat, MAX_HEADLIGHTS);
    this.headlightsMesh.renderOrder = 4;
    this.headlightsMesh.visible = false;

    this.metroStationsStdMesh = makeInst(this.stationStdGeom, this.stationMat, MAX_STATIONS_STD, false);
    this.metroStationsIntMesh = makeInst(this.stationIntGeom, this.stationMat, MAX_STATIONS_INT, false);
    this.mmtsStationsMesh = makeInst(this.stationStdGeom, this.stationMat, MAX_STATIONS_STD, false);
    this.viaductPiersMesh = makeInst(this.viaductPierGeom, this.viaductPierMat, MAX_VIADUCT_PIERS, false);

    // Ensure instanceColor buffers exist upfront with correct usage
    const initColors = (mesh: THREE.InstancedMesh, count: number) => {
      const c = new THREE.Color(0xffffff);
      for (let i = 0; i < count; i++) {
        mesh.setColorAt(i, c);
      }
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    };
    initColors(this.metroCarsMesh, 1);
    initColors(this.busesMesh, 1);
    initColors(this.mmtsCarsMesh, 1);
    initColors(this.metroStationsStdMesh, 1);
    initColors(this.metroStationsIntMesh, 1);
    initColors(this.mmtsStationsMesh, 1);

    this.selectionRingMesh = new THREE.Mesh(this.selectionRingGeom, this.selectionRingMat);
    this.selectionRingMesh.visible = false;
    this.selectionRingMesh.frustumCulled = false;
    this.selectionRingMesh.renderOrder = 10;

    this.metroInfraGroup.add(this.viaductPiersMesh);
    this.scene.add(
      this.metroCarsMesh,
      this.busesMesh,
      this.mmtsCarsMesh,
      this.metroStationsStdMesh,
      this.metroStationsIntMesh,
      this.mmtsStationsMesh,
      this.headlightsMesh,
      this.selectionRingMesh
    );

    // Pre-seed common palette colors
    [
      DEFAULT_BUS_MOVING_COLOR,
      DEFAULT_BUS_STOPPED_COLOR,
      DEFAULT_MMTS_COLOR,
      '#E31E24',
      '#0066B3',
      '#009B4D',
      '#FFFFFF',
    ].forEach((hex) => this.getColor(hex));

    if (initialSolar && initialPalette) {
      this.applyLighting(initialSolar, initialPalette);
    }
  }

  private getColor(hex: string): THREE.Color {
    let col = this.colorCache.get(hex);
    if (!col) {
      col = new THREE.Color(hex);
      this.colorCache.set(hex, col);
    }
    return col;
  }

  public onAdd(map: MaplibreMap, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({
      canvas: map.getCanvas(),
      context: gl,
      antialias: true,
    });
    this.renderer.autoClear = false;
    this.renderer.toneMapping = THREE.NoToneMapping;

    // Rebuild any data supplied before MapLibre finished mounting the layer
    if (this.metroShapes.length > 0) this.rebuildMetroInfra();
    if (this.mmtsShapes.length > 0) this.rebuildMmtsInfra();
    this.stationsDirty = true;
    this.vehiclesDirty = true;
    this.applyVisibility();
  }

  public onRemove(): void {
    for (const g of this.metroInfraGeoms) g.dispose();
    this.metroInfraGeoms = [];
    for (const g of this.mmtsInfraGeoms) g.dispose();
    this.mmtsInfraGeoms = [];
    for (const m of this.metroStripeMats) m.dispose();
    this.metroStripeMats.length = 0;

    this.metroCarGeom.dispose();
    this.busGeom.dispose();
    this.mmtsCarGeom.dispose();
    this.stationStdGeom.dispose();
    this.stationIntGeom.dispose();
    this.headlightGeom.dispose();
    this.selectionRingGeom.dispose();
    this.viaductPierGeom.dispose();

    this.metroMat.dispose();
    this.busMat.dispose();
    this.mmtsMat.dispose();
    this.viaductDeckMat.dispose();
    this.viaductPierMat.dispose();
    this.railBedMat.dispose();
    this.mmtsStripeMat.dispose();
    this.stationMat.dispose();
    this.headlightMat.dispose();
    this.selectionRingMat.dispose();

    this.renderer?.dispose();
    this.renderer = null;
    this.map = null;
  }

  public setMetroData(
    shapes: MetroShapeData[],
    stations: Array<MetroStationData | StationInfo>,
    lineColors?: Record<string, string>
  ): void {
    this.metroShapes = shapes;
    if (lineColors) this.metroLineColors = { ...lineColors };
    const snapToMetro = (x: number, z: number): [number, number] => {
      let bestDistSq = Infinity;
      let bx = x;
      let bz = z;
      for (let si = 0; si < shapes.length; si++) {
        const coords = shapes[si].coords;
        for (let ci = 0; ci < coords.length - 1; ci++) {
          const ax = lngToLocalX(coords[ci][0]);
          const az = latToLocalZ(coords[ci][1]);
          const cx = lngToLocalX(coords[ci + 1][0]);
          const cz = latToLocalZ(coords[ci + 1][1]);
          const vx = cx - ax;
          const vz = cz - az;
          const lenSq = vx * vx + vz * vz;
          const t = lenSq > 1e-6 ? clamp01(((x - ax) * vx + (z - az) * vz) / lenSq) : 0;
          const px = ax + vx * t;
          const pz = az + vz * t;
          const dSq = (x - px) * (x - px) + (z - pz) * (z - pz);
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bx = px;
            bz = pz;
          }
        }
      }
      return bestDistSq <= 60 * 60 ? [bx, bz] : [x, z];
    };
    this.metroStations = stations.map((s) => {
      const firstLine = s.lines[0];
      const lineColor =
        typeof firstLine === 'string'
          ? resolveMetroLineColor(firstLine, this.metroLineColors)
          : firstLine?.color || resolveMetroLineColor(firstLine?.id ?? '', this.metroLineColors);
      const isInterchange = Boolean(s.isInterchange) || s.lines.length > 1;
      const [sx, sz] = snapToMetro(lngToLocalX(s.lng), latToLocalZ(s.lat));
      return {
        id: s.id,
        kind: 'metro' as const,
        x: sx,
        y: METRO_DECK_TOP_M + 0.05,
        z: sz,
        isInterchange,
        color: isInterchange ? '#F4F1EA' : lineColor,
      };
    });

    this.rebuildMetroInfra();
    this.stationsDirty = true;
    this.map?.triggerRepaint();
  }

  public setMmtsData(
    shapes: MmtsShapeData[],
    stations: Array<MmtsStationData | StationInfo>
  ): void {
    this.mmtsShapes = shapes;
    // Project each MMTS station puck onto the nearest OSM rail track segment so it sits dead-center
    const snapToShapes = (x: number, z: number): [number, number] => {
      let bestDistSq = Infinity;
      let bx = x;
      let bz = z;
      for (let si = 0; si < shapes.length; si++) {
        const coords = shapes[si].coords;
        for (let ci = 0; ci < coords.length - 1; ci++) {
          const ax = lngToLocalX(coords[ci][0]);
          const az = latToLocalZ(coords[ci][1]);
          const cx = lngToLocalX(coords[ci + 1][0]);
          const cz = latToLocalZ(coords[ci + 1][1]);
          const vx = cx - ax;
          const vz = cz - az;
          const lenSq = vx * vx + vz * vz;
          const t = lenSq > 1e-6 ? clamp01(((x - ax) * vx + (z - az) * vz) / lenSq) : 0;
          const px = ax + vx * t;
          const pz = az + vz * t;
          const dSq = (x - px) * (x - px) + (z - pz) * (z - pz);
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bx = px;
            bz = pz;
          }
        }
      }
      // Only snap within 450m so genuine stations never jump to an unrelated branch
      return bestDistSq <= 450 * 450 ? [bx, bz] : [x, z];
    };

    this.mmtsStations = stations.map((s) => {
      const [sx, sz] = snapToShapes(lngToLocalX(s.lng), latToLocalZ(s.lat));
      return {
        id: s.id,
        kind: 'mmts' as const,
        x: sx,
        y: MMTS_RAIL_TOP_M + 0.04,
        z: sz,
        isInterchange: false,
        color: DEFAULT_MMTS_COLOR,
      };
    });

    this.rebuildMmtsInfra();
    this.stationsDirty = true;
    this.map?.triggerRepaint();
  }

  public setVisibility(vis: LayerVisibility): void {
    this.visibility = { ...vis };
    this.applyVisibility();
    this.vehiclesDirty = true;
    this.map?.triggerRepaint();
  }

  public updateVehicles(metro: VehiclePose[], buses: VehiclePose[], mmts: VehiclePose[]): void {
    this.metroPoses = metro;
    this.busPoses = buses;
    this.mmtsPoses = mmts;
    this.vehiclesDirty = true;
  }

  public updateSelection(
    target: SelectedTarget | null,
    posLngLatAlt: [number, number, number] | null
  ): void {
    this.selectedTarget = target;
    if (target && posLngLatAlt) {
      if (!this.selectedPosLocal) this.selectedPosLocal = new THREE.Vector3();
      const [lng, lat, alt] = posLngLatAlt;
      const y =
        alt > 0
          ? alt
          : target.kind === 'metro'
            ? METRO_DECK_TOP_M + 0.35
            : target.kind === 'mmts'
              ? MMTS_RAIL_TOP_M + 0.35
              : 0.45;
      this.selectedPosLocal.set(lngToLocalX(lng), y, latToLocalZ(lat));
      this.selectionRingMesh.visible = true;
      this.selectionRingMat.color.set(
        target.kind === 'metro'
          ? '#FFD166'
          : target.kind === 'mmts'
            ? '#6EE7F0'
            : '#FFA15C'
      );
    } else {
      this.selectedPosLocal = null;
      this.selectionRingMesh.visible = false;
    }
  }

  public applyLighting(solar: SolarState, palette: CityPalette): void {
    enuDirToLocal(solar.sunDir, this._sunVec);
    // Keep a soft moonlight angle when the sun is far below the horizon so 3D volumes remain crisp
    if (this._sunVec.y < 0.22) {
      this._sunVec.set(0.35, 0.72, -0.58).normalize();
    } else {
      this._sunVec.normalize();
    }
    this.sunLight.position.copy(this._sunVec).multiplyScalar(400);
    this.sunLight.color.setHex(palette.threeSunColor);
    // Keep Three.js vehicle lighting rich at night so instanced transit colors glow cleanly against dark buildings
    const nightBoost = clamp01((palette.windowGlow - 0.2) / 0.8);
    this.sunLight.intensity = palette.threeSunIntensity + nightBoost * 0.65;

    this.hemiLight.color.setHex(palette.threeHemiSky);
    this.hemiLight.groundColor.setHex(palette.threeHemiGround);
    this.hemiLight.intensity = Math.max(palette.threeHemiIntensity, 0.95 + nightBoost * 0.95);

    this.viaductDeckMat.color.setHex(palette.viaductDeckColor);
    this.viaductDeckMat.opacity = palette.viaductOpacity;
    this.viaductPierMat.color.setHex(palette.viaductDeckColor).multiplyScalar(0.88);
    this.viaductPierMat.opacity = palette.viaductOpacity * 0.96;

    this.railBedMat.color.setHex(palette.railColor);
    this.railBedMat.opacity = palette.railOpacity;

    this.windowGlow = palette.windowGlow;

    // Brighten luminous Metro guideway strips & MMTS rails as night falls
    const stripeOpacity = lerp(0.88, 1.0, clamp01((palette.windowGlow - 0.15) / 0.85));
    for (const m of this.metroStripeMats) m.opacity = stripeOpacity;
    this.mmtsStripeMat.opacity = lerp(0.82, 0.98, clamp01((palette.windowGlow - 0.15) / 0.85));

    // Keep emissive strictly subtle so instance colors (Red/Blue/Green/Saffron/Teal) never wash out to white
    this.metroMat.emissive.setRGB(nightBoost * 0.05, nightBoost * 0.05, nightBoost * 0.06);
    this.busMat.emissive.setRGB(0.05 + nightBoost * 0.08, 0.02 + nightBoost * 0.03, 0.01);
    this.mmtsMat.emissive.setRGB(0.03 + nightBoost * 0.08, 0.14 + nightBoost * 0.22, 0.17 + nightBoost * 0.26);
    this.stationMat.emissive.setRGB(nightBoost * 0.06, nightBoost * 0.06, nightBoost * 0.06);

    // Headlight glow pools fade smoothly in from golden hour/dusk into night
    const hlAlpha = clamp01((palette.windowGlow - 0.3) / 0.45) * 0.95;
    this.headlightMat.opacity = hlAlpha;
    this.headlightsMesh.visible = hlAlpha > 0.01;
  }

  public pickAtScreenPoint(
    x: number,
    y: number,
    map: MaplibreMap,
    isTouch = false
  ): SelectedTarget | null {
    const hitRadius = isTouch ? 38 : 30;
    const hitRadiusSq = hitRadius * hitRadius;
    const container = map.getContainer();
    const width = container.clientWidth || 1;
    const height = container.clientHeight || 1;

    let bestTarget: SelectedTarget | null = null;
    let bestScoreSq = hitRadiusSq;

    const testCandidate = (
      type: 'vehicle' | 'station',
      kind: TransitKind,
      id: string,
      lx: number,
      ly: number,
      lz: number
    ) => {
      if (!this.hasClipMatrix) return;
      this._projVec.set(lx, ly, lz, 1).applyMatrix4(this.lastClipMatrix);
      if (this._projVec.w <= 0) return;
      const ndcX = this._projVec.x / this._projVec.w;
      const ndcY = this._projVec.y / this._projVec.w;
      if (ndcX < -1.1 || ndcX > 1.1 || ndcY < -1.1 || ndcY > 1.1) return;
      const sx = (ndcX * 0.5 + 0.5) * width;
      const sy = (-ndcY * 0.5 + 0.5) * height;
      const dx = sx - x;
      const dy = sy - y;
      let distSq = dx * dx + dy * dy;
      if (distSq > hitRadiusSq) return;

      // Slight priority preference for moving vehicles over fixed station discs when close
      if (type === 'vehicle') distSq *= 0.85;
      if (distSq < bestScoreSq) {
        bestScoreSq = distSq;
        bestTarget = { type, kind, id };
      }
    };

    for (let i = 0; i < this.pickPoints.length; i++) {
      const p = this.pickPoints[i];
      testCandidate(p.type, p.kind, p.id, p.x, p.y, p.z);
    }

    if (this.visibility.metro) {
      for (let i = 0; i < this.metroStations.length; i++) {
        const s = this.metroStations[i];
        testCandidate('station', 'metro', s.id, s.x, s.y + 0.6, s.z);
      }
    }

    if (this.visibility.mmts) {
      for (let i = 0; i < this.mmtsStations.length; i++) {
        const s = this.mmtsStations[i];
        testCandidate('station', 'mmts', s.id, s.x, s.y + 0.6, s.z);
      }
    }

    return bestTarget;
  }

  private applyVisibility(): void {
    this.metroInfraGroup.visible = this.visibility.metro;
    this.metroCarsMesh.visible = this.visibility.metro;
    this.metroStationsStdMesh.visible = this.visibility.metro;
    this.metroStationsIntMesh.visible = this.visibility.metro;

    this.busesMesh.visible = this.visibility.bus;

    this.mmtsInfraGroup.visible = this.visibility.mmts;
    this.mmtsCarsMesh.visible = this.visibility.mmts;
    this.mmtsStationsMesh.visible = this.visibility.mmts;
  }

  private rebuildMetroInfra(): void {
    // Clear previous dynamic children (keep viaductPiersMesh)
    const toRemove = this.metroInfraGroup.children.filter((c) => c !== this.viaductPiersMesh);
    for (const c of toRemove) this.metroInfraGroup.remove(c);
    for (const g of this.metroInfraGeoms) g.dispose();
    this.metroInfraGeoms = [];
    for (const m of this.metroStripeMats) m.dispose();
    this.metroStripeMats.length = 0;

    if (this.metroShapes.length === 0) {
      this.viaductPiersMesh.count = 0;
      return;
    }

    // Group polylines by routeId so each line gets one combined guideway mesh
    const allPolylines: Array<Array<[number, number]>> = [];
    const byRoute = new Map<string, Array<Array<[number, number]>>>();

    // Spatial hash to deduplicate viaduct piers where inbound & outbound shapes overlap
    const pierCells = new Set<string>();
    const pierStepM = 58;
    let pierIdx = 0;

    for (const shape of this.metroShapes) {
      if (shape.coords.length < 2) continue;
      const pts: Array<[number, number]> = new Array(shape.coords.length);
      for (let i = 0; i < shape.coords.length; i++) {
        pts[i] = [lngToLocalX(shape.coords[i][0]), latToLocalZ(shape.coords[i][1])];
      }
      allPolylines.push(pts);

      let list = byRoute.get(shape.routeId);
      if (!list) {
        list = [];
        byRoute.set(shape.routeId, list);
      }
      list.push(pts);

      // Sample piers evenly along this shape
      let accum = 24;
      for (let i = 0; i < pts.length - 1 && pierIdx < MAX_VIADUCT_PIERS; i++) {
        const ax = pts[i][0];
        const az = pts[i][1];
        const bx = pts[i + 1][0];
        const bz = pts[i + 1][1];
        const segLen = Math.hypot(bx - ax, bz - az);
        if (segLen < 1) continue;
        while (accum <= segLen && pierIdx < MAX_VIADUCT_PIERS) {
          const t = accum / segLen;
          const px = ax + (bx - ax) * t;
          const pz = az + (bz - az) * t;
          const cellKey = `${Math.round(px / 28)},${Math.round(pz / 28)}`;
          if (!pierCells.has(cellKey)) {
            pierCells.add(cellKey);
            const yaw = -Math.atan2(bx - ax, -(bz - az));
            this._pos.set(px, 0, pz);
            this._quat.setFromAxisAngle(this._yAxis, yaw);
            this._scale.set(1, METRO_DECK_BOTTOM_M + 0.12, 1);
            this._mat.compose(this._pos, this._quat, this._scale);
            this.viaductPiersMesh.setMatrixAt(pierIdx++, this._mat);
          }
          accum += pierStepM;
        }
        accum -= segLen;
      }
    }

    this.viaductPiersMesh.count = pierIdx;
    this.viaductPiersMesh.instanceMatrix.needsUpdate = true;

    // One architectural box-girder viaduct ribbon with raised parapets
    const deckGeom = createRibbonGeometry(
      allPolylines,
      8.4,
      METRO_DECK_BOTTOM_M,
      METRO_DECK_TOP_M,
      0.85,
      0.42
    );
    this.metroInfraGeoms.push(deckGeom);
    const deckMesh = new THREE.Mesh(deckGeom, this.viaductDeckMat);
    deckMesh.frustumCulled = false;
    this.metroInfraGroup.add(deckMesh);

    // One luminous colored guideway strip per Metro line
    let lineOffsetIdx = 0;
    for (const [routeId, lines] of byRoute.entries()) {
      const hex = resolveMetroLineColor(routeId, this.metroLineColors);
      const yEps = lineOffsetIdx * 0.05;
      const stripeGeom = createRibbonGeometry(
        lines,
        4.6,
        METRO_DECK_TOP_M + 0.02 + yEps,
        METRO_DECK_TOP_M + 0.24 + yEps,
        0
      );
      this.metroInfraGeoms.push(stripeGeom);
      const stripeMat = new THREE.MeshBasicMaterial({
        color: hex,
        transparent: true,
        opacity: 0.85,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      this.metroStripeMats.push(stripeMat);
      const stripeMesh = new THREE.Mesh(stripeGeom, stripeMat);
      stripeMesh.frustumCulled = false;
      this.metroInfraGroup.add(stripeMesh);
      lineOffsetIdx++;
    }
  }

  private rebuildMmtsInfra(): void {
    while (this.mmtsInfraGroup.children.length > 0) {
      this.mmtsInfraGroup.remove(this.mmtsInfraGroup.children[0]);
    }
    for (const g of this.mmtsInfraGeoms) g.dispose();
    this.mmtsInfraGeoms = [];
    if (this.mmtsShapes.length === 0) return;

    const polylines: Array<Array<[number, number]>> = [];
    for (const shape of this.mmtsShapes) {
      if (shape.coords.length < 2) continue;
      const pts: Array<[number, number]> = new Array(shape.coords.length);
      for (let i = 0; i < shape.coords.length; i++) {
        pts[i] = [lngToLocalX(shape.coords[i][0]), latToLocalZ(shape.coords[i][1])];
      }
      polylines.push(pts);
    }

    const bedGeom = createRibbonGeometry(polylines, 5.4, 0.04, MMTS_RAIL_TOP_M, 0);
    this.mmtsInfraGeoms.push(bedGeom);
    const bedMesh = new THREE.Mesh(bedGeom, this.railBedMat);
    bedMesh.frustumCulled = false;
    this.mmtsInfraGroup.add(bedMesh);

    const stripeGeom = createRibbonGeometry(
      polylines,
      3.4,
      MMTS_RAIL_TOP_M + 0.02,
      MMTS_RAIL_TOP_M + 0.16,
      0
    );
    this.mmtsInfraGeoms.push(stripeGeom);
    const stripeMesh = new THREE.Mesh(stripeGeom, this.mmtsStripeMat);
    stripeMesh.frustumCulled = false;
    this.mmtsInfraGroup.add(stripeMesh);
  }

  private getZoomScales(zoom: number): {
    busScale: number;
    trainWidthScale: number;
    trainLengthScale: number;
    stationScale: number;
  } {
    // 0 at zoom >= 16.5 (true 1:1 physical meters inside road lanes/tracks), 1 at zoom <= 11.8 (city pulse overview)
    const t = clamp01((16.5 - zoom) / (16.5 - 11.8));
    const smooth = t * t * (3 - 2 * t);
    return {
      busScale: lerp(1.0, 5.2, smooth),
      trainWidthScale: lerp(1.0, 3.8, smooth),
      trainLengthScale: lerp(1.0, 1.85, smooth),
      stationScale: lerp(1.0, 2.35, smooth),
    };
  }

  private flushStations(stationScale: number): void {
    let mStd = 0;
    let mInt = 0;
    for (let i = 0; i < this.metroStations.length; i++) {
      const s = this.metroStations[i];
      this._pos.set(s.x, s.y, s.z);
      this._quat.identity();
      this._scale.set(stationScale, lerp(1.0, 1.45, clamp01(stationScale - 1)), stationScale);
      this._mat.compose(this._pos, this._quat, this._scale);
      const col = this.getColor(s.color);
      if (s.isInterchange) {
        if (mInt >= MAX_STATIONS_INT) continue;
        this.metroStationsIntMesh.setMatrixAt(mInt, this._mat);
        this.metroStationsIntMesh.setColorAt(mInt, col);
        mInt++;
      } else {
        if (mStd >= MAX_STATIONS_STD) continue;
        this.metroStationsStdMesh.setMatrixAt(mStd, this._mat);
        this.metroStationsStdMesh.setColorAt(mStd, col);
        mStd++;
      }
    }
    this.metroStationsStdMesh.count = mStd;
    this.metroStationsStdMesh.instanceMatrix.needsUpdate = true;
    if (this.metroStationsStdMesh.instanceColor) this.metroStationsStdMesh.instanceColor.needsUpdate = true;

    this.metroStationsIntMesh.count = mInt;
    this.metroStationsIntMesh.instanceMatrix.needsUpdate = true;
    if (this.metroStationsIntMesh.instanceColor) this.metroStationsIntMesh.instanceColor.needsUpdate = true;

    let mmCount = 0;
    for (let i = 0; i < this.mmtsStations.length && mmCount < MAX_STATIONS_STD; i++) {
      const s = this.mmtsStations[i];
      this._pos.set(s.x, s.y, s.z);
      this._quat.identity();
      this._scale.set(stationScale * 0.85, 1.0, stationScale * 0.85);
      this._mat.compose(this._pos, this._quat, this._scale);
      this.mmtsStationsMesh.setMatrixAt(mmCount, this._mat);
      this.mmtsStationsMesh.setColorAt(mmCount, this.getColor(s.color));
      mmCount++;
    }
    this.mmtsStationsMesh.count = mmCount;
    this.mmtsStationsMesh.instanceMatrix.needsUpdate = true;
    if (this.mmtsStationsMesh.instanceColor) this.mmtsStationsMesh.instanceColor.needsUpdate = true;

    this.stationsDirty = false;
  }

  private flushVehicles(scales: {
    busScale: number;
    trainWidthScale: number;
    trainLengthScale: number;
  }): void {
    this.pickPoints.length = 0;
    const emitHeadlights = this.windowGlow > 0.35;
    let hlIdx = 0;

    // --- Metro articulated trains ---
    let metroIdx = 0;
    if (this.visibility.metro) {
      for (let i = 0; i < this.metroPoses.length; i++) {
        const pose = this.metroPoses[i];
        const baseY = pose.altitudeM > 0 ? pose.altitudeM : METRO_DECK_TOP_M + 0.1;
        const col = this.getColor(pose.color || '#E31E24');
        const cars = pose.cars;

        if (cars && cars.length > 0) {
          for (let c = 0; c < cars.length && metroIdx < MAX_METRO_CARS; c++) {
            const [clng, clat, cbearing] = cars[c];
            const lx = lngToLocalX(clng);
            const lz = latToLocalZ(clat);
            this._pos.set(lx, baseY, lz);
            this._quat.setFromAxisAngle(this._yAxis, bearingDegToLocalYaw(cbearing));
            this._scale.set(
              scales.trainWidthScale,
              lerp(1.0, 2.2, clamp01((scales.trainWidthScale - 1) / 2.8)),
              scales.trainLengthScale
            );
            this._mat.compose(this._pos, this._quat, this._scale);
            this.metroCarsMesh.setMatrixAt(metroIdx, this._mat);
            this.metroCarsMesh.setColorAt(metroIdx, col);
            metroIdx++;

            this.pickPoints.push({
              type: 'vehicle',
              kind: 'metro',
              id: pose.id,
              x: lx,
              y: baseY + 1.8,
              z: lz,
            });

            if (c === 0 && emitHeadlights && hlIdx < MAX_HEADLIGHTS) {
              this.headlightsMesh.setMatrixAt(hlIdx++, this._mat);
            }
          }
        } else if (metroIdx < MAX_METRO_CARS) {
          const lx = lngToLocalX(pose.lng);
          const lz = latToLocalZ(pose.lat);
          this._pos.set(lx, baseY, lz);
          this._quat.setFromAxisAngle(this._yAxis, bearingDegToLocalYaw(pose.bearing));
          this._scale.set(scales.trainWidthScale, scales.trainWidthScale * 0.85, scales.trainLengthScale);
          this._mat.compose(this._pos, this._quat, this._scale);
          this.metroCarsMesh.setMatrixAt(metroIdx, this._mat);
          this.metroCarsMesh.setColorAt(metroIdx, col);
          metroIdx++;

          this.pickPoints.push({
            type: 'vehicle',
            kind: 'metro',
            id: pose.id,
            x: lx,
            y: baseY + 1.8,
            z: lz,
          });
          if (emitHeadlights && hlIdx < MAX_HEADLIGHTS) {
            this.headlightsMesh.setMatrixAt(hlIdx++, this._mat);
          }
        }
      }
    }
    this.metroCarsMesh.count = metroIdx;
    this.metroCarsMesh.instanceMatrix.needsUpdate = true;
    if (this.metroCarsMesh.instanceColor) this.metroCarsMesh.instanceColor.needsUpdate = true;

    // --- TGSRTC live buses ---
    let busIdx = 0;
    if (this.visibility.bus) {
      const busYScale = lerp(1.0, 2.8, clamp01((scales.busScale - 1) / 4.2));
      for (let i = 0; i < this.busPoses.length && busIdx < MAX_BUSES; i++) {
        const pose = this.busPoses[i];
        const baseY = pose.altitudeM > 0 ? pose.altitudeM : 0.05;
        const lx = lngToLocalX(pose.lng);
        const lz = latToLocalZ(pose.lat);
        const hex = pose.color || (pose.moving ? DEFAULT_BUS_MOVING_COLOR : DEFAULT_BUS_STOPPED_COLOR);
        const col = this.getColor(hex);

        this._pos.set(lx, baseY, lz);
        this._quat.setFromAxisAngle(this._yAxis, bearingDegToLocalYaw(pose.bearing));
        this._scale.set(scales.busScale, busYScale, scales.busScale);
        this._mat.compose(this._pos, this._quat, this._scale);
        this.busesMesh.setMatrixAt(busIdx, this._mat);
        this.busesMesh.setColorAt(busIdx, col);
        busIdx++;

        this.pickPoints.push({
          type: 'vehicle',
          kind: 'bus',
          id: pose.id,
          x: lx,
          y: baseY + 1.6,
          z: lz,
        });

        if (pose.moving && emitHeadlights && hlIdx < MAX_HEADLIGHTS) {
          this.headlightsMesh.setMatrixAt(hlIdx++, this._mat);
        }
      }
    }
    this.busesMesh.count = busIdx;
    this.busesMesh.instanceMatrix.needsUpdate = true;
    if (this.busesMesh.instanceColor) this.busesMesh.instanceColor.needsUpdate = true;

    // --- MMTS suburban rail ---
    let mmtsIdx = 0;
    if (this.visibility.mmts) {
      for (let i = 0; i < this.mmtsPoses.length; i++) {
        const pose = this.mmtsPoses[i];
        const baseY = pose.altitudeM > 0 ? pose.altitudeM : MMTS_RAIL_TOP_M + 0.05;
        const col = this.getColor(pose.color || DEFAULT_MMTS_COLOR);
        const cars = pose.cars;

        if (cars && cars.length > 0) {
          for (let c = 0; c < cars.length && mmtsIdx < MAX_MMTS_CARS; c++) {
            const [clng, clat, cbearing] = cars[c];
            const lx = lngToLocalX(clng);
            const lz = latToLocalZ(clat);
            this._pos.set(lx, baseY, lz);
            this._quat.setFromAxisAngle(this._yAxis, bearingDegToLocalYaw(cbearing));
            this._scale.set(
              scales.trainWidthScale * 1.4,
              lerp(1.3, 2.8, clamp01((scales.trainWidthScale - 1) / 2.8)),
              scales.trainLengthScale * 1.08
            );
            this._mat.compose(this._pos, this._quat, this._scale);
            this.mmtsCarsMesh.setMatrixAt(mmtsIdx, this._mat);
            this.mmtsCarsMesh.setColorAt(mmtsIdx, col);
            mmtsIdx++;

            this.pickPoints.push({
              type: 'vehicle',
              kind: 'mmts',
              id: pose.id,
              x: lx,
              y: baseY + 2.0,
              z: lz,
            });
            if (c === 0 && emitHeadlights && hlIdx < MAX_HEADLIGHTS) {
              this.headlightsMesh.setMatrixAt(hlIdx++, this._mat);
            }
          }
        } else if (mmtsIdx < MAX_MMTS_CARS) {
          const lx = lngToLocalX(pose.lng);
          const lz = latToLocalZ(pose.lat);
          this._pos.set(lx, baseY, lz);
          this._quat.setFromAxisAngle(this._yAxis, bearingDegToLocalYaw(pose.bearing));
          this._scale.set(scales.trainWidthScale, scales.trainWidthScale * 0.85, scales.trainLengthScale);
          this._mat.compose(this._pos, this._quat, this._scale);
          this.mmtsCarsMesh.setMatrixAt(mmtsIdx, this._mat);
          this.mmtsCarsMesh.setColorAt(mmtsIdx, col);
          mmtsIdx++;

          this.pickPoints.push({
            type: 'vehicle',
            kind: 'mmts',
            id: pose.id,
            x: lx,
            y: baseY + 2.0,
            z: lz,
          });
          if (emitHeadlights && hlIdx < MAX_HEADLIGHTS) {
            this.headlightsMesh.setMatrixAt(hlIdx++, this._mat);
          }
        }
      }
    }
    this.mmtsCarsMesh.count = mmtsIdx;
    this.mmtsCarsMesh.instanceMatrix.needsUpdate = true;
    if (this.mmtsCarsMesh.instanceColor) this.mmtsCarsMesh.instanceColor.needsUpdate = true;

    this.headlightsMesh.count = hlIdx;
    this.headlightsMesh.instanceMatrix.needsUpdate = true;
    this.vehiclesDirty = false;
  }

  public render(gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer || !this.map || gl.isContextLost()) return;

    const mainMatrix = options.defaultProjectionData.mainMatrix;
    computeLocalClipMatrix(mainMatrix, this.camera.projectionMatrix);
    this.lastClipMatrix.copy(this.camera.projectionMatrix);
    this.hasClipMatrix = true;

    const zoom = this.map.getZoom();
    const zoomChanged = Math.abs(zoom - this.lastZoom) > 0.015;
    if (zoomChanged || this.stationsDirty || this.vehiclesDirty) {
      const scales = this.getZoomScales(zoom);
      if (zoomChanged || this.stationsDirty) {
        this.flushStations(scales.stationScale);
      }
      if (zoomChanged || this.vehiclesDirty) {
        this.flushVehicles(scales);
      }
      this.lastZoom = zoom;
    }

    // Gentle animated selection pulse
    if (this.selectionRingMesh.visible && this.selectedTarget && this.selectedPosLocal) {
      const pulse = 1 + 0.14 * Math.sin(performance.now() * 0.0055);
      const baseR =
        this.selectedTarget.type === 'station'
          ? 21
          : this.selectedTarget.kind === 'mmts'
            ? 31
            : this.selectedTarget.kind === 'metro'
              ? 25
              : 10;
      const scales = this.getZoomScales(zoom);
      const zoomFactor =
        this.selectedTarget.type === 'station'
          ? scales.stationScale
          : this.selectedTarget.kind === 'bus'
            ? scales.busScale
            : scales.trainWidthScale * 0.85;
      const r = baseR * zoomFactor * pulse;
      this.selectionRingMesh.position.copy(this.selectedPosLocal);
      this.selectionRingMesh.scale.set(r, 1, r);
      this.selectionRingMat.opacity = 0.65 + 0.3 * Math.sin(performance.now() * 0.0055);
    }

    this.renderer.resetState();
    const bw = gl.drawingBufferWidth;
    const bh = gl.drawingBufferHeight;
    if (bw !== this.lastBufW || bh !== this.lastBufH) {
      this.lastBufW = bw;
      this.lastBufH = bh;
      this.renderer.setViewport(0, 0, bw, bh);
    }
    this.renderer.render(this.scene, this.camera);
    gl.bindVertexArray(null);
  }
}
