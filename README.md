# Hyderabad Live 3D

City buses, metro and MMTS trains of Hyderabad, moving on one 3D map.

**Live app:** https://hyderabad-live-3d.ai.studio

![The opening view: Hyderabad at night, lit by its moving buses](docs/screenshot-opening.png)

- **Buses:** live positions from [reclaim.city](https://github.com/reclaimchennai/tgsrtc), usually about 3 minutes old.
- **Metro:** placed by the current timetable. There is no public live feed.
- **MMTS:** placed by the 2019 to 2020 timetable, the newest one that is openly available. Times may be off.

Click a vehicle to follow it, or a station to see what comes next. There are no floating panels: type directly on the underlined question on the map to plan a trip across walking, bus, metro and MMTS (in English, Telugu script, or Telugu typed in English letters) or to find a live bus by route number or plate, and tap the three live counts to show or hide each network. Setting `GEMINI_API_KEY` on the server is optional: when set, natural-language queries use `gemini-4-hydrogen` (low thinking) and fall back to `gemini-4-helium` (minimal thinking) before dropping to the built-in keyword parser. The map opens in a night look (with warm glow from moving buses, metro corridors, Charminar, the Buddha statue, and the Secretariat); tap the IST clock to switch between Night, Real time, and Day lighting without moving the vehicles. Every view says where its information comes from, the bus count shows moving vehicles only, and if the live bus feed goes down the server replays a clearly labeled recorded backup.

## Run it

Needs Node.js 22 or newer. The map and the trip planner work without any key.

```sh
npm install
npm run dev      # http://localhost:3000
```

To let Gemini read full sentences, set `GEMINI_API_KEY` in your shell before starting. Get a key from [Google AI Studio](https://aistudio.google.com/api-keys), and never commit it.

```sh
export GEMINI_API_KEY=your-key          # macOS, Linux
$env:GEMINI_API_KEY = "your-key"        # Windows PowerShell
```

For production: `npm run build`, then `npm start`. The server listens on `PORT`.

## How it works

![Architecture diagram](docs/architecture.png)

## Built with

React, Three.js, MapLibre and a small Node.js server. Made with Gemini in Google Antigravity for Gemini 4 Sprints, Hyderabad.

## Data and credits

- Bus positions, bus routes and metro timetable: [reclaim.city](https://github.com/reclaimchennai/India_GTFS), ODbL
- City bus routes: Open Data Telangana
- Map, rails and stations: © OpenStreetMap contributors, ODbL
- Map tiles: [OpenFreeMap](https://openfreemap.org), © OpenMapTiles

The code is MIT licensed. The data keeps its own licences.
