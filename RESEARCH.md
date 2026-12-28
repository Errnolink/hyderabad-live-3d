# Research Notes — Hyderabad Live 3D Transit

Checked live on 28 Dec 2026 (~12:04 IST). All raw feeds were downloaded to a temporary folder outside the repo and inspected row-by-row.

## 1. Live Buses (`maps.reclaim.city/tgsrtc/rt/vehicle_positions.pb`)
- GTFS-Realtime v2.0 protobuf (`774,628` bytes), `8,812` entities across Telangana.
- **`3,449` vehicles** fall inside `17.15–17.65 N, 78.15–78.75 E`; **`1,985` moving** (`speed > 0.5 m/s`).
- Field coverage inside the Hyderabad box:
  - `vehicle.label` (registration plate, e.g. `TS32Z0026`): `3,449 / 3,449` (100%)
  - `speed` (m/s): `3,449 / 3,449` (100%)
  - `bearing` (non-zero): `3,273 / 3,449` (94.9%)
  - `trip.route_id` & `trip.trip_id`: `367 / 3,449` (**10.6%**)
  - `stop_id`: `307 / 3,449` (8.9%)
  - `direction_id`: **`0 / 3,449` (0%)**
- Freshness: header timestamp age was `64 s`; per-vehicle report age had **median `165 s` (~2.8 min)**, P90 `498 s` (~8.3 min), min `3 s`, max `2,672 s`.
- **Correction to prompt assumption**: `309 / 309` live `route_id` values (`tgc-*`, e.g. `tgc-h019-express`) match `tgsrtc.zip/routes.txt`, and **`0 / 309`** match `bus.zip/routes.txt`. Live `stop_id` values (`tgc-*`) also live in `tgsrtc.zip/stops.txt` (`9,634` `tgc-*` stops out of `14,811`). Many route-tagged buses are regional express services entering/leaving MGBS (e.g. Narayanpet, Zahirabad, Parigi).

## 2. Bus Road Network (`bus.zip` + `tgsrtc.zip`)
- `bus.zip` (`12.0 MB` zip): **`981` unique shapes** (prompt noted 982), `188,339` shape points, `5,028` city stops (`stops.txt`), `1,031` routes. Good coverage of inner Hyderabad city roads.
- `tgsrtc.zip` (`25.8 MB` zip): `7,881` routes (`3,748` `tgc-*`), `1,534,112` shape points across Telangana. Clipping its shapes to the Hyderabad box alongside `bus.zip` fills in expressways and radial corridors for road-snapped gliding.

## 3. Hyderabad Metro (`metro.zip`)
- `508 KB` zip, valid `20261207–20271207` with calendars `MF`, `SA`, `SU`.
- Three lines: Red (`#E31E24`, 27 stops, Miyapur–LB Nagar), Blue (`#007ABB`, 23 stops, Nagole–Raidurg), Green (`#1F9A48`, 10 stops, JBS Parade Ground–MGBS). Six directed shapes (`726` points).
- `63` stop rows including **`3` parent interchange stations** (`location_type=1`): `ameerpet` (Red/Blue), `mgbs` (Red/Green), `parade_ground` (Blue/Green). `stop_times.txt` references platform IDs (`ameerpet:red`, etc.), so station panels must group by `parent_station`.
- **Frequencies**: Green Line has `28` trips; **`22` use `frequencies.txt`** (`480 s` peak / `720 s` off-peak, `06:00–23:25`). All must be expanded into concrete departures.
- **Bonus**: `translations.txt` includes official **Telugu (`te`)** names for Metro stations (e.g. `అమీర్‌పేట్`), plus Hindi and Malayalam.

## 4. MMTS (2019–2020 Open GTFS + OSM Rail)
- Drive ZIP (`20.3 KB`): valid `20190401–20200401`, **no `shapes.txt`**, `4` weekday-pattern service IDs (`cal_MoTuWeThFrSaSu`, `cal_MoTuWeThFrSa`, `cal_MoTuWeFrSaSu`, `cal_MoTuWeThFrSu`). Match by IST weekday only and label honestly as **2019 timetable**.
- **Correction / scope note**: `142` trips across `54` stops — `121` core urban MMTS trips (`HYB-LPI`, `LPI-FM`, `FM-SC`, `FM-HYB`, etc.) plus `21` regional MEMU/DEMU services reaching outside the Hyderabad box (east to Jangaon `79.15°E`, north to Medchal, south to Umdanagar).
- Overpass API (`User-Agent` required) serves `689` `railway=rail` ways inside central Hyderabad (`17.28–17.56 N, 78.28–78.60 E`). Expanding the Overpass query to `17.20–17.76 N, 78.20–79.20 E` covers all 54 stations for shortest-path track routing.

## 5. Basemap Tiles (OpenFreeMap)
- `https://tiles.openfreemap.org/styles/liberty` uses `https://tiles.openfreemap.org/planet` (no key).
- Provides `building` (zoom `>=13`) and `building-3d` `fill-extrusion` (zoom `>=14`) layers with `render_height` and `render_min_height`.
- Attribution required: `reclaim.city` (ODbL) and `OpenStreetMap`.
