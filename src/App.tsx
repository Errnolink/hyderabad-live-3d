import React, { useCallback, useEffect, useRef, useState } from 'react';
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
import { HeaderMark } from './ui/HeaderMark';
import { LayerLedger } from './ui/LayerLedger';
import { VehiclePanel } from './ui/VehiclePanel';
import { StationPanel } from './ui/StationPanel';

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

interface HydDebugHandle {
  map: () => MapView['map'] | null;
  counts: () => { metro: number; bus: number; busMoving: number; mmts: number };
  setPreviewHour: (h: number | null) => void;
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

  const metroSimRef = useRef<MetroSim | null>(null);
  const busSimRef = useRef<BusSim | null>(null);
  const mmtsSimRef = useRef<MmtsSim | null>(null);

  const visibilityRef = useRef<LayerVisibility>({ metro: true, bus: true, mmts: true });
  const selectionRef = useRef<SelectedTarget | null>(null);
  const followingRef = useRef<boolean>(false);
  const previewHourRef = useRef<number | null>(null);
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
  const [previewHour, setPreviewHour] = useState<number | null>(null);
  const [solar, setSolar] = useState<SolarState>(() => computeHyderabadSolarState());
  const [counts, setCounts] = useState({ metro: 0, bus: 0, busMoving: 0, mmts: 0 });
  const [bootMessage, setBootMessage] = useState<string | null>('Loading city networks');

  const [busFeedDown, setBusFeedDown] = useState(false);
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
  const showPerf =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('perf') === '1';
  const [perfFps, setPerfFps] = useState<number | null>(null);

  // Sync refs with state
  useEffect(() => {
    visibilityRef.current = visibility;
    overlayRef.current?.setVisibility(visibility);
  }, [visibility]);

  useEffect(() => {
    previewHourRef.current = previewHour;
    const s = computeHyderabadSolarState(
      new Date(),
      previewHour !== null ? previewHour * 3600 : null
    );
    setSolar(s);
    const palette = buildCityPalette(s);
    applyCssTokens(palette);
    mapViewRef.current?.applyAtmosphere(s, palette);
    overlayRef.current?.applyLighting(s, palette);
    lastAtmosphereKeyRef.current = `${Math.round(s.istSeconds / 30)}-${previewHour ?? 'live'}`;
  }, [previewHour]);

  const applyCssTokens = (palette: ReturnType<typeof buildCityPalette>) => {
    const root = document.documentElement.style;
    root.setProperty('--surface', palette.uiSurface);
    root.setProperty('--ink', palette.uiInk);
    root.setProperty('--muted', palette.uiMuted);
    root.setProperty('--rule', palette.uiRule);
    root.setProperty('--accent', palette.uiAccent);
    document.documentElement.setAttribute('data-theme', palette.isDarkUi ? 'dark' : 'light');
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', palette.uiSurface);
  };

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

    const s = computeHyderabadSolarState(
      new Date(),
      previewHourRef.current !== null ? previewHourRef.current * 3600 : null
    );
    const nowMs = Date.now();

    if (target.type === 'vehicle') {
      followingRef.current = true;
      setFollowing(true);
      setSelectedStation(null);

      let details: VehicleDetails | null = null;
      if (target.kind === 'metro' && metroSimRef.current) {
        details = metroSimRef.current.getVehicleDetails(target.id, s.istSeconds, s.istDayOfWeek);
      } else if (target.kind === 'bus' && busSimRef.current) {
        details = busSimRef.current.getVehicleDetails(target.id, nowMs);
      } else if (target.kind === 'mmts' && mmtsSimRef.current) {
        details = mmtsSimRef.current.getVehicleDetails(target.id, s.istSeconds, s.istDayOfWeek);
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
            s.istSeconds,
            s.istDayOfWeek,
            5
          );
        }
      } else if (target.kind === 'mmts' && mmtsSimRef.current) {
        info = mmtsSimRef.current.getStations().find((st) => st.id === target.id);
        if (info) {
          departures = mmtsSimRef.current.getUpcomingDepartures(
            info.id,
            s.istSeconds,
            s.istDayOfWeek,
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

  // Keep a ref to latest selectTarget for MapView click listener
  const selectTargetRef = useRef(selectTarget);
  selectTargetRef.current = selectTarget;

  // Main lifecycle: mount MapLibre + ThreeOverlay, load prepared datasets, poll buses, run 60 FPS loop
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    let rafId = 0;
    let busPollTimer = 0;
    let lastUiSyncMs = 0;

    const initialSolar = computeHyderabadSolarState();
    const initialPalette = buildCityPalette(initialSolar);
    applyCssTokens(initialPalette);

    const overlay = new ThreeOverlay(initialSolar, initialPalette);
    overlayRef.current = overlay;

    const mapView = new MapView(container, overlay, initialSolar, initialPalette, {
      onReady: () => {
        if (metroSimRef.current) {
          overlay.setMetroData(
            metroSimRef.current.getShapes(),
            metroSimRef.current.getStations()
          );
        }
        if (mmtsSimRef.current) {
          overlay.setMmtsData(
            mmtsSimRef.current.getShapes(),
            mmtsSimRef.current.getStations()
          );
        }
        overlay.setVisibility(visibilityRef.current);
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

    // Fetch prepared datasets in parallel (cached at module level across StrictMode remounts)
    const loadDatasets = async () => {
      try {
        const metroData = await fetchMetroOnce();
        if (!cancelled) {
          const metroSim = new MetroSim(metroData);
          metroSimRef.current = metroSim;
          overlay.setMetroData(metroSim.getShapes(), metroSim.getStations());
          setBootMessage('Loading road & rail networks');
        }
      } catch (err) {
        console.warn('Failed to load metro.json', err);
      }

      // Load bus road graph + meta and MMTS in parallel
      const busLoad = Promise.all([fetchBusRoadsOnce(), fetchBusMetaOnce()])
        .then(([roadData, metaData]) => {
          if (cancelled) return;
          const graph = roadData ? new BusRoadGraph(roadData) : null;
          busSimRef.current = new BusSim(graph, metaData);
          void pollBusFeed();
        })
        .catch((err) => {
          console.warn('Failed to load bus static datasets', err);
          if (!cancelled) {
            busSimRef.current = new BusSim(null, null);
            void pollBusFeed();
          }
        });

      const mmtsLoad = fetchMmtsOnce()
        .then((mmtsData) => {
          if (cancelled || !mmtsData) return;
          const mmtsSim = new MmtsSim(mmtsData);
          mmtsSimRef.current = mmtsSim;
          overlay.setMmtsData(mmtsSim.getShapes(), mmtsSim.getStations());
        })
        .catch((err) => {
          console.warn('Failed to load mmts.json', err);
        });

      await Promise.all([busLoad, mmtsLoad]);
      if (!cancelled) setBootMessage(null);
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
          setBusFeedError(data.error || 'Upstream unreachable');
          if (busSimRef.current && Array.isArray(data.vehicles) && data.vehicles.length > 0) {
            busSimRef.current.applyFeed(data, Date.now());
          }
        } else {
          setBusFeedDown(false);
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

    // Animation loop: updates all active vehicle poses every frame for silky 60 FPS
    let perfFrames = 0;
    let perfStartMs = performance.now();
    const tick = () => {
      if (cancelled) return;
      const now = new Date();
      const nowMs = now.getTime();
      if (showPerf) {
        perfFrames++;
        const perfNow = performance.now();
        if (perfNow - perfStartMs >= 1000) {
          setPerfFps(Math.round((perfFrames * 1000) / (perfNow - perfStartMs)));
          perfFrames = 0;
          perfStartMs = perfNow;
        }
      }
      const overrideSec = previewHourRef.current !== null ? previewHourRef.current * 3600 : null;
      const s = computeHyderabadSolarState(now, overrideSec);

      // Update atmosphere every 30s of IST time (instant when scrubbed via previewHour effect)
      const atmKey = `${Math.round(s.istSeconds / 30)}-${previewHourRef.current ?? 'live'}`;
      if (atmKey !== lastAtmosphereKeyRef.current) {
        lastAtmosphereKeyRef.current = atmKey;
        const palette = buildCityPalette(s);
        applyCssTokens(palette);
        mapView.applyAtmosphere(s, palette);
        overlay.applyLighting(s, palette);
        setSolar(s);
      }

      const metroPoses =
        visibilityRef.current.metro && metroSimRef.current
          ? metroSimRef.current.getActiveVehicles(s.istSeconds, s.istDayOfWeek)
          : [];
      const busPoses =
        visibilityRef.current.bus && busSimRef.current
          ? busSimRef.current.getActiveVehicles(nowMs)
          : [];
      const mmtsPoses =
        visibilityRef.current.mmts && mmtsSimRef.current
          ? mmtsSimRef.current.getActiveVehicles(s.istSeconds, s.istDayOfWeek)
          : [];

      lastPosesRef.current = { metro: metroPoses, bus: busPoses, mmts: mmtsPoses };
      overlay.updateVehicles(metroPoses, busPoses, mmtsPoses);

      // Follow selected vehicle smoothly every frame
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

      // Periodically sync quiet React UI counters and selected detail panel
      if (nowMs - lastUiSyncMs >= UI_SYNC_INTERVAL_MS) {
        lastUiSyncMs = nowMs;
        const metroCount = metroSimRef.current
          ? metroSimRef.current.getActiveCount(s.istSeconds, s.istDayOfWeek)
          : 0;
        const mmtsCount = mmtsSimRef.current
          ? mmtsSimRef.current.getActiveCount(s.istSeconds, s.istDayOfWeek)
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
            details = metroSimRef.current.getVehicleDetails(sel.id, s.istSeconds, s.istDayOfWeek);
          } else if (sel.kind === 'bus' && busSimRef.current) {
            details = busSimRef.current.getVehicleDetails(sel.id, nowMs);
          } else if (sel.kind === 'mmts' && mmtsSimRef.current) {
            details = mmtsSimRef.current.getVehicleDetails(sel.id, s.istSeconds, s.istDayOfWeek);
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
                  s.istSeconds,
                  s.istDayOfWeek,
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
                  s.istSeconds,
                  s.istDayOfWeek,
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

    // Lightweight inspection handle for verification checks
    window.__hyd = {
      map: () => mapViewRef.current?.map ?? null,
      counts: () => {
        const s = computeHyderabadSolarState(
          new Date(),
          previewHourRef.current !== null ? previewHourRef.current * 3600 : null
        );
        return {
          metro: metroSimRef.current?.getActiveCount(s.istSeconds, s.istDayOfWeek) ?? 0,
          bus: busSimRef.current?.getCounts().total ?? 0,
          busMoving: busSimRef.current?.getCounts().moving ?? 0,
          mmts: mmtsSimRef.current?.getActiveCount(s.istSeconds, s.istDayOfWeek) ?? 0,
        };
      },
      setPreviewHour: (h) => setPreviewHour(h),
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
      delete window.__hyd;
      mapView.destroy();
      mapViewRef.current = null;
      overlayRef.current = null;
    };
  }, [clearSelection]);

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

  const hasSelection = Boolean(selectedVehicle || selectedStation);

  return (
    <main className="app-shell">
      <div ref={containerRef} className="map-container" />

      <HeaderMark
        solar={solar}
        previewHour={previewHour}
        onChangePreviewHour={setPreviewHour}
      />

      {bootMessage && <div className="boot-status">{bootMessage}</div>}
      {showPerf && perfFps !== null && (
        <div
          className="boot-status"
          style={bootMessage ? { top: 'max(46px, env(safe-area-inset-top))' } : undefined}
        >
          {perfFps} FPS
        </div>
      )}

      <LayerLedger
        visibility={visibility}
        onToggle={handleToggleLayer}
        counts={counts}
        busFeedDown={busFeedDown}
        busFeedError={busFeedError}
        busFeedAgeSec={busFeedAgeSec}
        busFeedLoading={busFeedLoading}
        hasSelection={hasSelection}
      />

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
    </main>
  );
}
