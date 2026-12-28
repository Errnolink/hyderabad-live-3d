# Plan — Hyderabad 3D Live Transit

## The Look
Deccan limestone and twilight brass: a warm, architectural relief model of Hyderabad where sculpted buildings, Hussain Sagar's ink-still water, and elevated rail viaducts shift with the real Deccan sun while luminous transit carriages trace the city's living pulse.

## First 30 Seconds
The page opens straight onto the live 3D city — no landing screen, no splash, no clutter. The camera hovers at a pitched architectural angle (`center [78.462, 17.423]`, `zoom 13.4`, `pitch 58°`, `bearing -18°`) over Hussain Sagar, Necklace Road, and the Ameerpet interchange. Sculpted 3D buildings catch the real Hyderabad sun. Glowing Red, Blue, and Green elevated Metro trains glide in opposite directions along viaducts; saffron-vermilion buses weave along real city avenues; steel-and-teal MMTS trains trace the ground-level rail loop along the lakefront. A small bilingual title (`హైదరాబాద్ · Hyderabad`) sits quietly top-left with the live IST time; a minimal hairline ledger bottom-left toggles each network and credits `reclaim.city (ODbL) · OpenStreetMap`.

Typography pairs **`Anek Telugu`** (Latin + Telugu UI) with **`Noto Serif Telugu`** (title). Surfaces are sharp matte Deccan paper by day and charcoal ink by night — no glass blur, no purple gradients, no pills, no monospace, no emoji, no usage instructions.

## Honesty Rule
Every vehicle panel and station panel states its data source plainly:
- Bus: `Live GPS · reclaim.city · Xm ago` (and warns clearly if stale or if the feed is down)
- Metro: `Scheduled · HMR timetable`
- MMTS: `Scheduled · 2019 MMTS timetable`

## Files
```
scripts/
  prepare-data.mjs         Builds small committed JSON files in public/data/
  build-server.mjs         Bundles server/index.ts -> dist-server/index.cjs (CJS, no TLA)
public/data/
  metro.json               3 lines, 6 shapes, stations (with Telugu), expanded MF/SA/SU trips
  bus-roads.json           Compact city/arterial road graph for snapping & A* gliding
  bus-meta.json            tgsrtc route names, stop names, city stops for nearest-stop lookup
  mmts.json                54 stations, OSM railway=rail polylines, 2019 weekday trips
server/
  busFeed.ts               GTFS-RT protobuf decoder, bbox filter, 15s cache, 60s idle sleep
  index.ts                 Node HTTP server on 0.0.0.0:PORT serving dist/ and /api/*
src/
  sim/types.ts             Shared vehicle, station, departure, and solar state types
  sim/timeOfDay.ts         Real IST clock and solar altitude/azimuth for Hyderabad
  sim/metroSim.ts          Metro timetable + 3-car articulated positioning + station departures
  sim/busRoadGraph.ts      Spatial grid snap + bounded A* pathing + road dead-reckoning
  sim/busSim.ts            Polls /api/buses every 15s, glides buses along road polylines
  sim/mmtsSim.ts           MMTS 2019 weekday timetable + 4-car OSM-rail positioning
  three/mercator.ts        Hyderabad-origin local-meter projection for jitter-free WebGL
  three/geometries.ts      Low-poly sculpted Bus, Metro car, MMTS car, and station markers
  three/ThreeOverlay.ts    MapLibre CustomLayer with InstancedMeshes, viaducts, tracks, picking
  map/themePalette.ts      Continuous day/golden/dusk/night palette driven by solar elevation
  map/MapView.ts           MapLibre 6 (manual worker URL), OpenFreeMap style, 3D buildings, follow
  ui/HeaderMark.tsx        Bilingual title, IST time, subtle solar dot
  ui/LayerLedger.tsx       Toggle Metro / Buses / MMTS, counts, feed-down alert, ODbL credit
  ui/VehiclePanel.tsx      Follow card with route, direction, next stop, speed, honesty source
  ui/StationPanel.tsx      Station card (English + Telugu) with next 5 departures
  App.tsx, main.tsx, styles.css
```

## Build Order
1. Setup, `RESEARCH.md`, `PLAN.md`, `prepare-data.mjs` (data files), and Node server (`/api/buses`).
2. 3D city map with elevated viaducts and moving scheduled Metro trains. Verify at `1440×860` and `390×844` (far + close).
3. Live TGSRTC buses gliding along real road graphs. Verify close-up road alignment and feed-down state.
4. MMTS suburban trains routed along OSM `railway=rail`. Verify track alignment at lakefront/Secunderabad.
5. Vehicle clicking/follow camera and station next-departure panels with honest source labels.
6. Real-time Hyderabad solar lighting and atmosphere (day, golden hour, dusk, night).
7. Phone polish, 60 FPS check, production `npm run build` + `npm start` verification, feed-down test.
