import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  BusFeedResponse,
  BusMetaDataset,
  BusRoadGraphData,
  LayerVisibility,
  MetroDataset,
  MmtsDataset,
  SelectedTarget,
  SolarState,
  StationDeparture,
  StationInfo,
  VehicleDetails,
  VehiclePose,
} from './sim/types';
import { computeHyderabadSolarState } from './sim/timeOfDay';
import { MetroSim } from './sim/metroSim';
import { BusRoadGraph } from './sim/busRoadGraph';
import { BusSim } from './sim/busSim';
import { MmtsSim } from './sim/mmtsSim';
import { buildCityPalette } from './map/themePalette';
import { MapView } from './map/MapView';
import { ThreeOverlay } from './three/ThreeOverlay';
import type { LandmarkRig } from './three/landmarks';
import { VehiclePanel } from './ui/VehiclePanel';
import { StationPanel } from './ui/StationPanel';
import { CinemaOpening, LightMode } from './ui/CinemaOpening';
import { CinemaTrip } from './ui/CinemaTrip';
import type { RouteEndpoint, RouteOption, RouteResponse } from './sim/routingTypes';

const TripPlanner = React.lazy(() =>
  import('./ui/TripPlanner').then((m) => ({ default: m.TripPlanner }))
);

const BUS_POLL_INTERVAL_MS = 15_000;
const UI_SYNC_INTERVAL_MS = 500;

// Module-level promise cache so React StrictMode dev double-mount fetches each JSON only once
let metroDataPromise: Promise<MetroDataset> | null = null;
let busRoadsPromise: Promise<BusRoadGraphData | null> | null = null;
let busMetaPromise: Promise<BusMetaDataset | null> | null = null;
let mmtsDataPromise: Promise<MmtsDataset | null> | null = null;

function fetchMetroOnce(): Promise<MetroDataset> {
  if (!metroDataPromise) {
    metroDataPromise = fetch('/data/metro.json').then((r) => {
      if (!r.ok) throw new Error(`metro.json HTTP ${r.status}`);
      return r.json() as Promise<MetroDataset>;
    });
  }
  return metroDataPromise;
}

function fetchBusRoadsOnce(): Promise<BusRoadGraphData | null> {
  if (!busRoadsPromise) {
    busRoadsPromise = fetch('/data/bus-roads.json').then((r) =>
      r.ok ? (r.json() as Promise<BusRoadGraphData>) : null
    );
  }
  return busRoadsPromise;
}

function fetchBusMetaOnce(): Promise<BusMetaDataset | null> {
  if (!busMetaPromise) {
    busMetaPromise = fetch('/data/bus-meta.json').then((r) =>
      r.ok ? (r.json() as Promise<BusMetaDataset>) : null
    );
  }
  return busMetaPromise;
}

function fetchMmtsOnce(): Promise<MmtsDataset | null> {
  if (!mmtsDataPromise) {
    mmtsDataPromise = fetch('/data/mmts.json').then((r) =>
      r.ok ? (r.json() as Promise<MmtsDataset>) : null
    );
  }
  return mmtsDataPromise;
}

/** Lighting-only solar state. Never used to position vehicles or departures. */
function computeLightSolar(
  now: Date,
  mode: LightMode,
  customHour: number
): SolarState {
  if (mode === 'night') return computeHyderabadSolarState(now, 21.5 * 3600);
  if (mode === 'day') return computeHyderabadSolarState(now, 12.5 * 3600);
  if (mode === 'custom') return computeHyderabadSolarState(now, customHour * 3600);
  return computeHyderabadSolarState(now, null);
}

interface HydDebugHandle {
  map: () => MapView['map'] | null;
  counts: () => { metro: number; bus: number; busMoving: number; mmts: number };
  setLightMode: (mode: LightMode, customHour?: number) => void;
  setVisibility: (v: Partial<LayerVisibility>) => void;
  selectVehicleByKind: (kind: 'metro' | 'bus' | 'mmts') => SelectedTarget | null;
  selectStationByKind: (kind: 'metro' | 'mmts') => SelectedTarget | null;
  clearSelection: () => void;
  measureFps: (durationMs?: number) => Promise<{ frames: number; avgFps: number; p95FrameMs: number }>;
  getCamera: () => { center: [number, number]; zoom: number; pitch: number; bearing: number } | null;
  flyTo: (opts: { center: [number, number]; zoom?: number; pitch?: number; bearing?: number }) => void;
}

declare global {
  interface Window {
    __hyd?: HydDebugHandle;
  }
}

export default function App() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapViewRef = useRef<MapView | null>(null);
  const overlayRef = useRef<ThreeOverlay | null>(null);
  const landmarksRef = useRef<LandmarkRig | null>(null);

  const metroSimRef = useRef<MetroSim | null>(null);
  const busSimRef = useRef<BusSim | null>(null);
  const mmtsSimRef = useRef<MmtsSim | null>(null);

  const visibilityRef = useRef<LayerVisibility>({ metro: true, bus: true, mmts: true });
  const selectionRef = useRef<SelectedTarget | null>(null);
  const followingRef = useRef<boolean>(false);
  const lightModeRef = useRef<LightMode>('night');
  const customLightHourRef = useRef<number>(21.5);
  const lastAtmosphereKeyRef = useRef<string>('');
  const lastPosesRef = useRef<{ metro: VehiclePose[]; bus: VehiclePose[]; mmts: VehiclePose[] }>({
    metro: [],
    bus: [],
    mmts: [],
  });

  const [visibility, setVisibility] = useState<LayerVisibility>({
    metro: true,
    bus: true,
    mmts: true,
  });
  // Opens in the night look at any hour; real time & day remain one click away (light only!)
  const [lightMode, setLightMode] = useState<LightMode>('night');
  const [customLightHour, setCustomLightHour] = useState<number>(21.5);
  const [realSolar, setRealSolar] = useState<SolarState>(() => computeHyderabadSolarState());
  const [lightSolar, setLightSolar] = useState<SolarState>(() =>
    computeLightSolar(new Date(), 'night', 21.5)
  );
  const [counts, setCounts] = useState({ metro: 0, bus: 0, busMoving: 0, mmts: 0 });
  const [bootMessage, setBootMessage] = useState<string | null>('Loading city networks');

  const [busFeedDown, setBusFeedDown] = useState(false);
  const [busFeedRecorded, setBusFeedRecorded] = useState(false);
  const [busFeedRecordedAt, setBusFeedRecordedAt] = useState<string | undefined>();
  const [busFeedError, setBusFeedError] = useState<string | undefined>();
  const [busFeedAgeSec, setBusFeedAgeSec] = useState<number | null>(null);
  const [busFeedLoading, setBusFeedLoading] = useState(true);

  const [selection, setSelection] = useState<SelectedTarget | null>(null);
  const [following, setFollowing] = useState(false);
  const [selectedVehicle, setSelectedVehicle] = useState<VehicleDetails | null>(null);
  const [selectedStation, setSelectedStation] = useState<{
    info: StationInfo;
    departures: StationDeparture[];
  } | null>(null);

  const [plannerOpen, setPlannerOpen] = useState(false);
  const [activeRoute, setActiveRoute] = useState<RouteOption | null>(null);
  const [activeTripResp, setActiveTripResp] = useState<RouteResponse | null>(null);
  const [activeTripEndpoints, setActiveTripEndpoints] = useState<{ from: RouteEndpoint; to: RouteEndpoint } | null>(null);
  const [savedQuery, setSavedQuery] = useState('');
  const [openEditorSignal, setOpenEditorSignal] = useState(0);
  const [pickMapMode, setPickMapMode] = useState<'from' | 'to' | null>(null);
  const [pickedEndpoint, setPickedEndpoint] = useState<{
    slot: 'from' | 'to';
    endpoint: RouteEndpoint;
    nonce: number;
  } | null>(null);
  const [liveBusLegIds, setLiveBusLegIds] = useState<Set<number>>(new Set());
  const pickNonceRef = useRef(0);
  const activeRouteRef = useRef<RouteOption | null>(null);
  const savedCameraRef = useRef<{ center: [number, number]; zoom: number; pitch: number; bearing: number } | null>(null);

  const showPerf =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('perf') === '1';
  const [perfFps, setPerfFps] = useState<number | null>(null);

  const applyCssTokens = useCallback((palette: ReturnType<typeof buildCityPalette>) => {
    const root = document.documentElement.style;
    root.setProperty('--surface', palette.uiSurface);
    root.setProperty('--ink', palette.uiInk);
    root.setProperty('--muted', palette.uiMuted);
    root.setProperty('--rule', palette.uiRule);
    root.setProperty('--accent', palette.uiAccent);
    document.documentElement.setAttribute('data-theme', palette.isDarkUi ? 'dark' : 'light');
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', palette.uiSurface);
  }, []);

  // Sync visibility to both Three.js and MapLibre GeoJSON rail/station layers
  useEffect(() => {
    visibilityRef.current = visibility;
    overlayRef.current?.setVisibility(visibility);
    mapViewRef.current?.setLayerVisibility(visibility);
  }, [visibility]);

  // Sync lighting ONLY (never moves Metro/MMTS/Buses!)
  useEffect(() => {
    lightModeRef.current = lightMode;
    customLightHourRef.current = customLightHour;
    const ls = computeLightSolar(new Date(), lightMode, customLightHour);
    setLightSolar(ls);
    const palette = buildCityPalette(ls);
    applyCssTokens(palette);
    mapViewRef.current?.applyAtmosphere(ls, palette);
    overlayRef.current?.applyLighting(ls, palette);
    landmarksRef.current?.updateLighting(ls.nightFactor);
    lastAtmosphereKeyRef.current = `${lightMode}-${Math.round(ls.istSeconds / 30)}`;
  }, [lightMode, customLightHour, applyCssTokens]);

  const handleChangeLightMode = useCallback((mode: LightMode, customHour?: number) => {
    setLightMode(mode);
    if (typeof customHour === 'number' && Number.isFinite(customHour)) {
      setCustomLightHour(customHour);
    }
  }, []);

  const clearSelection = useCallback(() => {
    selectionRef.current = null;
    followingRef.current = false;
    setSelection(null);
    setFollowing(false);
    setSelectedVehicle(null);
    setSelectedStation(null);
    overlayRef.current?.updateSelection(null, null);
  }, []);

  const selectTarget = useCallback((target: SelectedTarget | null, shouldFocus = true) => {
    if (!target) {
      clearSelection();
      return;
    }

    selectionRef.current = target;
    setSelection(target);

    // ALWAYS real current Hyderabad time for vehicles and departures
    const real = computeHyderabadSolarState(new Date(), null);
    const nowMs = Date.now();

    if (target.type === 'vehicle') {
      followingRef.current = true;
      setFollowing(true);
      setSelectedStation(null);

      let details: VehicleDetails | null = null;
      if (target.kind === 'metro' && metroSimRef.current) {
        details = metroSimRef.current.getVehicleDetails(target.id, real.istSeconds, real.istDayOfWeek);
      } else if (target.kind === 'bus' && busSimRef.current) {
        details = busSimRef.current.getVehicleDetails(target.id, nowMs);
      } else if (target.kind === 'mmts' && mmtsSimRef.current) {
        details = mmtsSimRef.current.getVehicleDetails(target.id, real.istSeconds, real.istDayOfWeek);
      }

      setSelectedVehicle(details);
      if (details && shouldFocus) {
        mapViewRef.current?.focusOnVehicle(details.lng, details.lat);
      }
      if (details) {
        const alt = target.kind === 'metro' ? 12 : target.kind === 'mmts' ? 0.5 : 0.2;
        overlayRef.current?.updateSelection(target, [details.lng, details.lat, alt]);
      }
    } else {
      followingRef.current = false;
      setFollowing(false);
      setSelectedVehicle(null);

      let info: StationInfo | undefined;
      let departures: StationDeparture[] = [];
      if (target.kind === 'metro' && metroSimRef.current) {
        info = metroSimRef.current.getStations().find((st) => st.id === target.id);
        if (info) {
          departures = metroSimRef.current.getUpcomingDepartures(
            info.id,
            real.istSeconds,
            real.istDayOfWeek,
            5
          );
        }
      } else if (target.kind === 'mmts' && mmtsSimRef.current) {
        info = mmtsSimRef.current.getStations().find((st) => st.id === target.id);
        if (info) {
          departures = mmtsSimRef.current.getUpcomingDepartures(
            info.id,
            real.istSeconds,
            real.istDayOfWeek,
            5
          );
        }
      }

      if (info) {
        setSelectedStation({ info, departures });
        const alt = target.kind === 'metro' ? 11.5 : 0.4;
        overlayRef.current?.updateSelection(target, [info.lng, info.lat, alt]);
        if (shouldFocus) mapViewRef.current?.focusOnStation(info.lng, info.lat);
      } else {
        clearSelection();
      }
    }
  }, [clearSelection]);

  const selectTargetRef = useRef(selectTarget);
  selectTargetRef.current = selectTarget;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    let rafId = 0;
    let busPollTimer = 0;
    let lastUiSyncMs = 0;

    const initialNow = new Date();
    const initialLight = computeLightSolar(initialNow, lightModeRef.current, customLightHourRef.current);
    const initialPalette = buildCityPalette(initialLight);
    applyCssTokens(initialPalette);

    const overlay = new ThreeOverlay(initialLight, initialPalette);
    overlayRef.current = overlay;

    // Lazy-load landmark geometry after initial map setup so first paint stays snappy
    let landmarkTimer = 0;
    let mountedLandmarks: LandmarkRig | null = null;
    landmarkTimer = window.setTimeout(() => {
      import('./three/landmarks')
        .then(({ createHyderabadLandmarks }) => {
          if (cancelled) return;
          const lm = createHyderabadLandmarks();
          lm.updateLighting(
            computeLightSolar(new Date(), lightModeRef.current, customLightHourRef.current)
              .nightFactor
          );
          overlay.setLandmarkGroup(lm.group);
          mountedLandmarks = lm;
          landmarksRef.current = lm;
        })
        .catch(() => {
          // non-critical
        });
    }, 350);

    const mapView = new MapView(container, overlay, initialLight, initialPalette, {
      onReady: () => {
        if (metroSimRef.current) {
          const ms = metroSimRef.current.getShapes();
          const mst = metroSimRef.current.getStations();
          overlay.setMetroData(ms, mst);
          mapView.setNetworkOverlay({ metroShapes: ms, metroStations: mst });
        }
        if (mmtsSimRef.current) {
          const rs = mmtsSimRef.current.getShapes();
          const rst = mmtsSimRef.current.getStations();
          overlay.setMmtsData(rs, rst);
          mapView.setNetworkOverlay({ mmtsShapes: rs, mmtsStations: rst });
        }
        overlay.setVisibility(visibilityRef.current);
        mapView.setLayerVisibility(visibilityRef.current);
      },
      onClick: (x, y, isTouch) => {
        if (!mapViewRef.current || !overlayRef.current) return;
        const picked = overlayRef.current.pickAtScreenPoint(x, y, mapViewRef.current.map, isTouch);
        if (picked) {
          selectTargetRef.current(picked, true);
        } else {
          clearSelection();
        }
      },
      onUserDrag: () => {
        if (followingRef.current) {
          followingRef.current = false;
          setFollowing(false);
        }
      },
    });
    mapViewRef.current = mapView;

    let deferredTimer = 0;
    const loadDatasets = async () => {
      // Immediate light payload: metro.json (~28 KB gz), mmts.json (~29 KB gz), and live buses (~92 KB gz)
      // Show map and all three moving networks fast before downloading road graph / stop metadata!
      busSimRef.current = new BusSim(null, null);
      const busImmediate = pollBusFeed();

      const metroLoad = fetchMetroOnce()
        .then((metroData) => {
          if (cancelled) return;
          const metroSim = new MetroSim(metroData);
          metroSimRef.current = metroSim;
          const ms = metroSim.getShapes();
          const mst = metroSim.getStations();
          overlay.setMetroData(ms, mst);
          mapView.setNetworkOverlay({ metroShapes: ms, metroStations: mst });
        })
        .catch((err) => {
          console.warn('Failed to load metro.json', err);
        });

      const mmtsLoad = fetchMmtsOnce()
        .then((mmtsData) => {
          if (cancelled || !mmtsData) return;
          const mmtsSim = new MmtsSim(mmtsData);
          mmtsSimRef.current = mmtsSim;
          const rs = mmtsSim.getShapes();
          const rst = mmtsSim.getStations();
          overlay.setMmtsData(rs, rst);
          mapView.setNetworkOverlay({ mmtsShapes: rs, mmtsStations: rst });
        })
        .catch((err) => {
          console.warn('Failed to load mmts.json', err);
        });

      await Promise.all([metroLoad, mmtsLoad, busImmediate]);
      if (!cancelled) setBootMessage(null);

      // Defer heavy road-snap graph (516 KB gz) + bus route/stop meta (166 KB gz) until after first vehicle render
      deferredTimer = window.setTimeout(() => {
        if (cancelled) return;
        fetchBusMetaOnce()
          .then((metaData) => {
            if (!cancelled && metaData && busSimRef.current) {
              busSimRef.current.attachMeta(metaData);
            }
          })
          .catch(() => {
            // non-critical
          });
        fetchBusRoadsOnce()
          .then((roadData) => {
            if (!cancelled && roadData && busSimRef.current) {
              busSimRef.current.attachRoadGraph(new BusRoadGraph(roadData));
            }
          })
          .catch(() => {
            // non-critical
          });
      }, 900);
    };

    const pollBusFeed = async () => {
      if (cancelled) return;
      try {
        const res = await fetch('/api/buses', { cache: 'no-store' });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = (await res.json()) as BusFeedResponse;
        if (cancelled) return;

        setBusFeedLoading(false);
        if (!data.ok) {
          setBusFeedDown(true);
          setBusFeedRecorded(Boolean(data.recorded));
          setBusFeedRecordedAt(data.recordedAt);
          setBusFeedError(data.error || 'Upstream unreachable');
          if (busSimRef.current && Array.isArray(data.vehicles) && data.vehicles.length > 0) {
            busSimRef.current.applyFeed(data, Date.now());
          }
        } else {
          setBusFeedDown(false);
          setBusFeedRecorded(false);
          setBusFeedRecordedAt(undefined);
          setBusFeedError(undefined);
          if (busSimRef.current) {
            busSimRef.current.applyFeed(data, Date.now());
            setBusFeedAgeSec(busSimRef.current.getMedianAgeSec());
          }
        }
      } catch (err) {
        if (cancelled) return;
        setBusFeedLoading(false);
        setBusFeedDown(true);
        setBusFeedError(err instanceof Error ? err.message : 'Network error');
      }
    };

    void loadDatasets();
    busPollTimer = window.setInterval(() => {
      void pollBusFeed();
    }, BUS_POLL_INTERVAL_MS);

    // Rolling FPS tracker ignoring >250ms background-tab/screenshot stalls
    let lastRafMs = performance.now();
    let perfSumMs = 0;
    let perfCount = 0;
    let perfReportMs = lastRafMs;

    const tick = (rafMs: number) => {
      if (cancelled) return;
      const dt = rafMs - lastRafMs;
      lastRafMs = rafMs;

      if (showPerf && dt > 0 && dt < 250) {
        perfSumMs += dt;
        perfCount++;
        if (rafMs - perfReportMs >= 800 && perfCount > 0) {
          setPerfFps(Math.round((perfCount * 1000) / perfSumMs));
          perfSumMs = 0;
          perfCount = 0;
          perfReportMs = rafMs;
        }
      }

      const now = new Date();
      const nowMs = now.getTime();
      // REAL present time ALWAYS drives vehicles and departures
      const real = computeHyderabadSolarState(now, null);

      // Update live solar lighting only when in 'live' mode (every 30s)
      if (lightModeRef.current === 'live') {
        const atmKey = `live-${Math.round(real.istSeconds / 30)}`;
        if (atmKey !== lastAtmosphereKeyRef.current) {
          lastAtmosphereKeyRef.current = atmKey;
          const palette = buildCityPalette(real);
          applyCssTokens(palette);
          mapView.applyAtmosphere(real, palette);
          overlay.applyLighting(real, palette);
          landmarksRef.current?.updateLighting(real.nightFactor);
          setLightSolar(real);
        }
      }

      const metroPoses =
        visibilityRef.current.metro && metroSimRef.current
          ? metroSimRef.current.getActiveVehicles(real.istSeconds, real.istDayOfWeek)
          : [];
      const busPoses =
        visibilityRef.current.bus && busSimRef.current
          ? busSimRef.current.getActiveVehicles(nowMs)
          : [];
      const mmtsPoses =
        visibilityRef.current.mmts && mmtsSimRef.current
          ? mmtsSimRef.current.getActiveVehicles(real.istSeconds, real.istDayOfWeek)
          : [];

      lastPosesRef.current = { metro: metroPoses, bus: busPoses, mmts: mmtsPoses };
      overlay.updateVehicles(metroPoses, busPoses, mmtsPoses);

      const sel = selectionRef.current;
      if (sel && sel.type === 'vehicle') {
        const list =
          sel.kind === 'metro' ? metroPoses : sel.kind === 'bus' ? busPoses : mmtsPoses;
        const found = list.find((v) => v.id === sel.id);
        if (found) {
          overlay.updateSelection(sel, [found.lng, found.lat, found.altitudeM + 0.5]);
          if (followingRef.current) {
            mapView.followCenter(found.lng, found.lat);
          }
        }
      }

      if (nowMs - lastUiSyncMs >= UI_SYNC_INTERVAL_MS) {
        lastUiSyncMs = nowMs;
        setRealSolar(real);
        const metroCount = metroSimRef.current
          ? metroSimRef.current.getActiveCount(real.istSeconds, real.istDayOfWeek)
          : 0;
        const mmtsCount = mmtsSimRef.current
          ? mmtsSimRef.current.getActiveCount(real.istSeconds, real.istDayOfWeek)
          : 0;
        const busCounts = busSimRef.current
          ? busSimRef.current.getCounts()
          : { total: 0, moving: 0 };
        setCounts({
          metro: metroCount,
          bus: busCounts.total,
          busMoving: busCounts.moving,
          mmts: mmtsCount,
        });

        if (sel && sel.type === 'vehicle') {
          let details: VehicleDetails | null = null;
          if (sel.kind === 'metro' && metroSimRef.current) {
            details = metroSimRef.current.getVehicleDetails(sel.id, real.istSeconds, real.istDayOfWeek);
          } else if (sel.kind === 'bus' && busSimRef.current) {
            details = busSimRef.current.getVehicleDetails(sel.id, nowMs);
          } else if (sel.kind === 'mmts' && mmtsSimRef.current) {
            details = mmtsSimRef.current.getVehicleDetails(sel.id, real.istSeconds, real.istDayOfWeek);
          }
          if (details) setSelectedVehicle(details);
        } else if (sel && sel.type === 'station') {
          if (sel.kind === 'metro' && metroSimRef.current) {
            const info = metroSimRef.current.getStations().find((st) => st.id === sel.id);
            if (info) {
              setSelectedStation({
                info,
                departures: metroSimRef.current.getUpcomingDepartures(
                  info.id,
                  real.istSeconds,
                  real.istDayOfWeek,
                  5
                ),
              });
            }
          } else if (sel.kind === 'mmts' && mmtsSimRef.current) {
            const info = mmtsSimRef.current.getStations().find((st) => st.id === sel.id);
            if (info) {
              setSelectedStation({
                info,
                departures: mmtsSimRef.current.getUpcomingDepartures(
                  info.id,
                  real.istSeconds,
                  real.istDayOfWeek,
                  5
                ),
              });
            }
          }
        }
      }

      mapView.triggerRepaint();
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);

    window.__hyd = {
      map: () => mapViewRef.current?.map ?? null,
      counts: () => {
        const real = computeHyderabadSolarState(new Date(), null);
        return {
          metro: metroSimRef.current?.getActiveCount(real.istSeconds, real.istDayOfWeek) ?? 0,
          bus: busSimRef.current?.getCounts().total ?? 0,
          busMoving: busSimRef.current?.getCounts().moving ?? 0,
          mmts: mmtsSimRef.current?.getActiveCount(real.istSeconds, real.istDayOfWeek) ?? 0,
        };
      },
      setLightMode: (mode, hour) => handleChangeLightMode(mode, hour),
      setVisibility: (v) => setVisibility((prev) => ({ ...prev, ...v })),
      selectVehicleByKind: (kind) => {
        const list =
          kind === 'metro'
            ? lastPosesRef.current.metro
            : kind === 'bus'
              ? lastPosesRef.current.bus.filter((b) => b.moving)
              : lastPosesRef.current.mmts;
        const pick = list[0];
        if (!pick) return null;
        const t: SelectedTarget = { type: 'vehicle', kind, id: pick.id };
        selectTargetRef.current(t, true);
        return t;
      },
      selectStationByKind: (kind) => {
        const st =
          kind === 'metro'
            ? metroSimRef.current?.getStations().find((s) => s.id === 'ameerpet') ??
              metroSimRef.current?.getStations()[0]
            : mmtsSimRef.current?.getStations().find((s) => s.id === 'BMT') ??
              mmtsSimRef.current?.getStations()[0];
        if (!st) return null;
        const t: SelectedTarget = { type: 'station', kind, id: st.id };
        selectTargetRef.current(t, true);
        return t;
      },
      clearSelection: () => clearSelection(),
      measureFps: (durationMs = 2000) =>
        new Promise((resolve) => {
          const deltas: number[] = [];
          let last = performance.now();
          const start = last;
          const sample = (t: number) => {
            deltas.push(t - last);
            last = t;
            if (t - start < durationMs) {
              requestAnimationFrame(sample);
            } else {
              deltas.sort((a, b) => a - b);
              const avgMs = deltas.reduce((a, b) => a + b, 0) / Math.max(1, deltas.length);
              const p95FrameMs = deltas[Math.floor(deltas.length * 0.95)] ?? avgMs;
              resolve({
                frames: deltas.length,
                avgFps: +(1000 / Math.max(0.1, avgMs)).toFixed(1),
                p95FrameMs: +p95FrameMs.toFixed(1),
              });
            }
          };
          requestAnimationFrame(sample);
        }),
      getCamera: () => {
        const m = mapViewRef.current?.map;
        if (!m) return null;
        const c = m.getCenter();
        return {
          center: [c.lng, c.lat],
          zoom: m.getZoom(),
          pitch: m.getPitch(),
          bearing: m.getBearing(),
        };
      },
      flyTo: (opts) => {
        mapViewRef.current?.map.jumpTo({
          center: opts.center,
          zoom: opts.zoom ?? mapViewRef.current.map.getZoom(),
          pitch: opts.pitch ?? mapViewRef.current.map.getPitch(),
          bearing: opts.bearing ?? mapViewRef.current.map.getBearing(),
        });
      },
    };

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      window.clearInterval(busPollTimer);
      window.clearTimeout(landmarkTimer);
      window.clearTimeout(deferredTimer);
      delete window.__hyd;
      overlay.setLandmarkGroup(null);
      if (mountedLandmarks) mountedLandmarks.dispose();
      landmarksRef.current = null;
      mapView.destroy();
      mapViewRef.current = null;
      overlayRef.current = null;
    };
  }, [applyCssTokens, clearSelection, handleChangeLightMode, showPerf]);

  const handleToggleLayer = useCallback((kind: keyof LayerVisibility) => {
    setVisibility((prev) => ({ ...prev, [kind]: !prev[kind] }));
  }, []);

  const handleResumeFollow = useCallback(() => {
    followingRef.current = true;
    setFollowing(true);
    if (selectedVehicle) {
      mapViewRef.current?.focusOnVehicle(selectedVehicle.lng, selectedVehicle.lat);
    }
  }, [selectedVehicle]);

  const handleSelectRoute = useCallback((route: RouteOption | null) => {
    activeRouteRef.current = route;
    setActiveRoute(route);
    mapViewRef.current?.setActiveRoute(route, Boolean(route));
    if (route) {
      // Check if any live bus reporting that route is near its boarding stop
      const ids = new Set<number>();
      if (busSimRef.current) {
        route.legs.forEach((leg, idx) => {
          if (leg.mode === 'bus' && (leg.routeName || leg.routeId)) {
            const hit = busSimRef.current!.findLiveBusNearStop(
              leg.routeName || '',
              leg.from.lng,
              leg.from.lat,
              1600,
              leg.routeId
            );
            if (hit) ids.add(idx);
          }
        });
      }
      setLiveBusLegIds(ids);
      overlayRef.current?.setRouteDimming(true);
    } else {
      setLiveBusLegIds(new Set());
      overlayRef.current?.setRouteDimming(false);
    }
  }, []);

  // Wire map-click coordinate picker mode
  useEffect(() => {
    const mv = mapViewRef.current;
    if (!mv) return;
    if (!pickMapMode) {
      mv.setPickCoordHandler(undefined);
      return;
    }
    mv.setPickCoordHandler((lng, lat) => {
      pickNonceRef.current += 1;
      setPickedEndpoint({
        slot: pickMapMode,
        endpoint: {
          label: `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
          lng,
          lat,
          kind: 'pin',
        },
        nonce: pickNonceRef.current,
      });
      setPickMapMode(null);
    });
  }, [pickMapMode]);

  const handleSearchVehicles = useCallback((query: string) => {
    if (!busSimRef.current) return null;
    return busSimRef.current.searchLiveVehicles(query, 8);
  }, []);

  const handleSelectVehicleMatch = useCallback(
    (busId: string) => {
      selectTarget({ type: 'vehicle', kind: 'bus', id: busId }, true);
    },
    [selectTarget]
  );

  const handleTripLoaded = useCallback(
    (resp: RouteResponse, from: RouteEndpoint, to: RouteEndpoint, query: string) => {
      const m = mapViewRef.current?.map;
      if (m && !savedCameraRef.current) {
        const c = m.getCenter();
        savedCameraRef.current = {
          center: [c.lng, c.lat],
          zoom: m.getZoom(),
          pitch: m.getPitch(),
          bearing: m.getBearing(),
        };
      }
      setSavedQuery(query);
      setActiveTripEndpoints({ from, to });
      setActiveTripResp(resp);
      setPlannerOpen(false);
      if (resp.options && resp.options.length > 0) {
        handleSelectRoute(resp.options[0]);
      } else {
        handleSelectRoute(null);
      }
    },
    [handleSelectRoute]
  );

  const handleCloseTrip = useCallback((clearQuery = false) => {
    setActiveTripResp(null);
    setActiveTripEndpoints(null);
    setPlannerOpen(false);
    handleSelectRoute(null);
    if (clearQuery) setSavedQuery('');
    const cam = savedCameraRef.current;
    savedCameraRef.current = null;
    if (cam && mapViewRef.current) {
      const reducedMotion =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      mapViewRef.current.map.easeTo({ ...cam, duration: reducedMotion ? 0 : 650 });
    }
  }, [handleSelectRoute]);

  const rerunTrip = useCallback(
    async (
      from: RouteEndpoint,
      to: RouteEndpoint,
      mode: 'departAt' | 'arriveBy',
      reqSec: number
    ) => {
      try {
        const params = new URLSearchParams({
          fromLng: String(from.lng),
          fromLat: String(from.lat),
          fromName: from.label,
          toLng: String(to.lng),
          toLat: String(to.lat),
          toName: to.label,
          timeMode: mode,
          sec: String(Math.round(reqSec)),
          day: String(realSolar.istDayOfWeek),
        });
        if (from.stopIndices && from.stopIndices.length > 0) {
          params.set('fromStops', from.stopIndices.join(','));
        }
        if (to.stopIndices && to.stopIndices.length > 0) {
          params.set('toStops', to.stopIndices.join(','));
        }
        const res = await fetch(`/api/route?${params.toString()}`);
        const data = (await res.json()) as RouteResponse;
        if (res.ok && data.ok) {
          handleTripLoaded(data, from, to, `${from.label} to ${to.label}`);
        }
      } catch {
        // leave current trip displayed on network failure
      }
    },
    [handleTripLoaded, realSolar.istDayOfWeek]
  );

  const hasSelection = Boolean(selectedVehicle || selectedStation);
  const showOpening = !hasSelection && !activeTripResp && !plannerOpen;

  return (
    <main className="app-shell">
      <div ref={containerRef} className="map-container" />

      <CinemaOpening
        visible={showOpening}
        realSolar={realSolar}
        lightSolar={lightSolar}
        lightMode={lightMode}
        onChangeLightMode={handleChangeLightMode}
        visibility={visibility}
        onToggleLayer={handleToggleLayer}
        counts={counts}
        busFeedDown={busFeedDown}
        busFeedRecorded={busFeedRecorded}
        busFeedRecordedAt={busFeedRecordedAt}
        busFeedAgeSec={busFeedAgeSec}
        busFeedLoading={busFeedLoading}
        bootMessage={bootMessage}
        onSearchVehicles={handleSearchVehicles}
        onSelectVehicleMatch={handleSelectVehicleMatch}
        onTripLoaded={handleTripLoaded}
        pickMapMode={pickMapMode}
        onSetPickMapMode={setPickMapMode}
        pickedEndpoint={pickedEndpoint}
        savedQuery={savedQuery}
        onSavedQueryChange={setSavedQuery}
        openEditorSignal={openEditorSignal}
      />

      {!hasSelection && activeTripResp && activeTripEndpoints && (
        <CinemaTrip
          map={mapViewRef.current?.map ?? null}
          tripResp={activeTripResp}
          activeRoute={activeRoute}
          liveBusLegIds={liveBusLegIds}
          onSelectRoute={handleSelectRoute}
          onBack={() => handleCloseTrip(false)}
          onEdit={() => {
            setActiveTripResp(null);
            setActiveTripEndpoints(null);
            handleSelectRoute(null);
            setOpenEditorSignal((n) => n + 1);
          }}
          onSwap={() => {
            void rerunTrip(
              activeTripEndpoints.to,
              activeTripEndpoints.from,
              activeTripResp.timeMode,
              activeTripResp.requestedSec
            );
          }}
          onClear={() => handleCloseTrip(true)}
          onChangeTime={(mode, sec) => {
            void rerunTrip(activeTripEndpoints.from, activeTripEndpoints.to, mode, sec);
          }}
          isNight={lightSolar.nightFactor >= 0.45}
          from={activeTripEndpoints.from}
          to={activeTripEndpoints.to}
        />
      )}

      {plannerOpen && (
        <Suspense fallback={null}>
          <TripPlanner
            open={plannerOpen}
            onToggleOpen={(next) => {
              setPlannerOpen(next);
              if (!next) {
                setActiveTripResp(null);
                handleSelectRoute(null);
                const cam = savedCameraRef.current;
                savedCameraRef.current = null;
                if (cam && mapViewRef.current) {
                  mapViewRef.current.map.easeTo({ ...cam, duration: 650 });
                }
              }
            }}
            realIstSeconds={realSolar.istSeconds}
            realDayOfWeek={realSolar.istDayOfWeek}
            pickMapMode={pickMapMode}
            onSetPickMapMode={setPickMapMode}
            pickedEndpoint={pickedEndpoint}
            activeRoute={activeRoute}
            onSelectRoute={handleSelectRoute}
            liveBusLegIds={liveBusLegIds}
            onSearchVehicles={handleSearchVehicles}
            onSelectVehicleMatch={handleSelectVehicleMatch}
            onRouteResultsChange={() => {}}
          />
        </Suspense>
      )}

      {showPerf && perfFps !== null && (
        <div
          className="boot-status"
          style={bootMessage ? { top: 'max(46px, env(safe-area-inset-top))' } : undefined}
        >
          {perfFps} FPS
        </div>
      )}

      {selection?.type === 'vehicle' && selectedVehicle && (
        <VehiclePanel
          vehicle={selectedVehicle}
          following={following}
          onClose={clearSelection}
          onResumeFollow={handleResumeFollow}
        />
      )}

      {selection?.type === 'station' && selectedStation && (
        <StationPanel
          station={selectedStation.info}
          departures={selectedStation.departures}
          onClose={clearSelection}
        />
      )}

      <footer className="cinema-footer">
        <a href="https://reclaim.city" target="_blank" rel="noreferrer">
          reclaim.city (ODbL)
        </a>
        <span aria-hidden="true">·</span>
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
          OpenStreetMap
        </a>
        <span aria-hidden="true">·</span>
        <a href="https://openfreemap.org" target="_blank" rel="noreferrer">
          OpenFreeMap
        </a>
      </footer>
    </main>
  );
}
