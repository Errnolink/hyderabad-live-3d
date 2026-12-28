import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

// Bundle server/places.ts, server/router.ts, and server/geminiAsk.ts in-memory (CJS, node20)
function loadModules() {
  const virtualEntry = `
    export { PlacesService } from './server/places.ts';
    export { TransitRouter, serviceRunsOnDay } from './server/router.ts';
    export { GeminiAskService, fallbackParseIntent } from './server/geminiAsk.ts';
  `;

  const result = esbuild.buildSync({
    stdin: {
      contents: virtualEntry,
      resolveDir: root,
      loader: 'ts',
      sourcefile: 'router-test-entry.ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    supported: { 'top-level-await': false },
  });

  const code = result.outputFiles[0].text;
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
  fn(require, mod, mod.exports, path.join(root, 'server', 'index.ts'), path.join(root, 'server'));
  return mod.exports;
}

function sameStopBuffer(prevMode, nextMode) {
  if (prevMode === 'metro' && nextMode === 'metro') return 240;
  if (prevMode === 'mmts' && nextMode === 'mmts') return 180;
  if (prevMode === 'bus' && nextMode === 'bus') return 60;
  return 150;
}

function assertRouteInvariants(label, resp) {
  assert.equal(resp.ok, true, `${label}: ok should be true`);
  assert.ok(resp.searchMs < 1000, `${label}: searchMs=${resp.searchMs}ms exceeded 1000ms limit`);

  for (const opt of resp.options) {
    assert.ok(opt.legs.length >= 1, `${label} [${opt.tag}]: option has no legs`);
    assert.ok(opt.arrSec >= opt.depSec, `${label} [${opt.tag}]: arrSec < depSec`);

    const transitLegs = opt.legs.filter((l) => l.mode !== 'walk');
    const allMetro = transitLegs.length > 0 && transitLegs.every((l) => l.mode === 'metro');

    // Never invent bus or MMTS fares
    for (let i = 0; i < opt.legs.length; i++) {
      const leg = opt.legs[i];
      assert.ok(Array.isArray(leg.coords) && leg.coords.length >= 2, `${label} [${opt.tag}] leg ${i}: invalid coords`);
      assert.ok(leg.arrSec >= leg.depSec, `${label} [${opt.tag}] leg ${i}: arrSec < depSec`);

      if (leg.mode === 'bus' || leg.mode === 'mmts' || leg.mode === 'walk') {
        assert.equal(leg.fareInr, undefined, `${label} [${opt.tag}] leg ${i}: invented ${leg.mode} fare ₹${leg.fareInr}`);
      }
      if (leg.mode === 'mmts') {
        assert.equal(opt.usesMmts2019, true, `${label} [${opt.tag}]: missing usesMmts2019=true`);
        assert.equal(leg.source, 'mmts-2019', `${label} [${opt.tag}]: bad mmts source`);
      }

      if (i > 0) {
        const prev = opt.legs[i - 1];
        if (prev.mode === 'walk' || leg.mode === 'walk') {
          assert.ok(
            leg.depSec >= prev.arrSec,
            `${label} [${opt.tag}]: leg ${i} depSec (${leg.depSec}) < prev arrSec (${prev.arrSec})`,
          );
        } else {
          const buf = sameStopBuffer(prev.mode, leg.mode);
          assert.ok(
            leg.depSec >= prev.arrSec + buf,
            `${label} [${opt.tag}]: direct transfer leg ${i} depSec (${leg.depSec}) < prev arrSec (${prev.arrSec}) + buf (${buf})`,
          );
        }
      }
    }

    if (!allMetro) {
      assert.equal(opt.fareInr, undefined, `${label} [${opt.tag}]: mixed/non-metro option must not set fareInr`);
    }
  }
}

function summarizeOption(opt) {
  const chain = opt.legs
    .filter((l) => l.mode !== 'walk')
    .map((l) => `${l.mode}:${l.routeName}`)
    .join(' -> ');
  const fare = opt.fareInr !== undefined ? `₹${opt.fareInr}` : opt.metroFareInr !== undefined ? `metro₹${opt.metroFareInr}` : 'no-fare';
  return `[${opt.tag}] ${opt.depText}-${opt.arrText} (${Math.round(opt.totalDurationSec / 60)}m, ${opt.transfers}ch, ${opt.walkMeters}m walk, ${fare}) ${chain}`;
}

function endpointFromPlace(p) {
  return { label: p.name, nameTe: p.nameTe, lng: p.lng, lat: p.lat, kind: p.kind };
}

async function run() {
  const { PlacesService, TransitRouter, GeminiAskService, fallbackParseIntent, serviceRunsOnDay } = loadModules();

  // Verify serviceRunsOnDay mapping: 0=Sun..6=Sat -> "MTWTFSS"
  assert.equal(serviceRunsOnDay('1111100', 1), true, 'Mon should run on MF');
  assert.equal(serviceRunsOnDay('1111100', 5), true, 'Fri should run on MF');
  assert.equal(serviceRunsOnDay('1111100', 6), false, 'Sat should not run on MF');
  assert.equal(serviceRunsOnDay('1111100', 0), false, 'Sun should not run on MF');
  assert.equal(serviceRunsOnDay('0000010', 6), true, 'Sat should run on SA');
  assert.equal(serviceRunsOnDay('0000001', 0), true, 'Sun should run on SU');

  const places = new PlacesService();
  const router = new TransitRouter();
  const ask = new GeminiAskService(places, router);

  console.log(`Loaded places: ${places.getCount()}`);

  // Places Telugu lookup tests
  const teChecks = [
    ['చార్మినార్', 'Charminar'],
    ['హైటెక్ సిటీ', 'HITEC'],
    ['అమీర్‌పేట్', 'Ameerpet'],
    ['mgbs', 'MG'],
    ['lpi', 'Lingampalli'],
  ];
  for (const [q, expectedSub] of teChecks) {
    const res = places.resolveBest(q);
    assert.ok(res, `PlacesService failed to resolve "${q}"`);
    assert.ok(
      res.name.toLowerCase().includes(expectedSub.toLowerCase()),
      `PlacesService("${q}") resolved "${res.name}", expected to include "${expectedSub}"`,
    );
    console.log(`  Place "${q}" -> ${res.name} (${res.kind})`);
  }

  // Monday 09:00 IST = 32400s, dayOfWeek = 1
  const MON = 1;
  const NINE_AM = 9 * 3600;
  const ONE_THIRTY_AM = 1 * 3600 + 30 * 60;

  const miyapur = places.resolveBest('Miyapur');
  const lbNagar = places.resolveBest('LB Nagar');
  const raidurg = places.resolveBest('Raidurg');
  const mgbs = places.resolveBest('MGBS');
  const charminar = places.resolveBest('Charminar');
  const mehdipatnam = places.resolveBest('Mehdipatnam');
  const lingampalli = places.resolveBest('Lingampalli');
  const secunderabad = places.resolveBest('Secunderabad');
  const ameerpet = places.resolveBest('Ameerpet');

  assert.ok(miyapur && lbNagar && raidurg && mgbs && charminar && mehdipatnam && lingampalli && secunderabad && ameerpet);

  // Warm up router lazy load once before timing individual queries (and also verify cold load works cleanly)
  const tWarm0 = performance.now();
  const t1 = router.findRoutes({
    from: endpointFromPlace(miyapur),
    to: endpointFromPlace(lbNagar),
    requestedSec: NINE_AM,
    dayOfWeek: MON,
  });
  const warmMs = Math.round(performance.now() - tWarm0);
  console.log(`\n[Cold load + Trip 1] Miyapur -> LB Nagar (${warmMs}ms incl load, searchMs=${t1.searchMs}ms)`);

  // Trip 1: Miyapur -> LB Nagar (direct Red Line, 0 changes, real ₹ fare)
  const trip1 = router.findRoutes({
    from: endpointFromPlace(miyapur),
    to: endpointFromPlace(lbNagar),
    requestedSec: NINE_AM,
    dayOfWeek: MON,
  });
  assertRouteInvariants('Trip 1 (Miyapur -> LB Nagar)', trip1);
  assert.ok(trip1.options.length > 0, 'Trip 1: no options found');
  const directRed = trip1.options.find(
    (o) =>
      o.transfers === 0 &&
      o.legs.some((l) => l.mode === 'metro' && l.routeId === 'red') &&
      o.fareInr === 69,
  );
  assert.ok(directRed, `Trip 1: expected direct Red Line option with ₹69 fare, got: ${trip1.options.map(summarizeOption).join(' | ')}`);
  console.log(`1. Miyapur -> LB Nagar (${trip1.searchMs}ms):`);
  trip1.options.forEach((o) => console.log('   ' + summarizeOption(o)));

  // Trip 2: Raidurg -> MGBS (change at Ameerpet or Parade Ground, real ₹ fare)
  const trip2 = router.findRoutes({
    from: endpointFromPlace(raidurg),
    to: endpointFromPlace(mgbs),
    requestedSec: NINE_AM,
    dayOfWeek: MON,
  });
  assertRouteInvariants('Trip 2 (Raidurg -> MGBS)', trip2);
  assert.ok(trip2.options.length > 0, 'Trip 2: no options found');
  const metroChange = trip2.options.find(
    (o) =>
      o.transfers >= 1 &&
      o.fareInr !== undefined &&
      o.legs.filter((l) => l.mode === 'metro').length >= 2,
  );
  assert.ok(metroChange, `Trip 2: expected Metro interchange option with official fare, got: ${trip2.options.map(summarizeOption).join(' | ')}`);
  console.log(`2. Raidurg -> MGBS (${trip2.searchMs}ms):`);
  trip2.options.forEach((o) => console.log('   ' + summarizeOption(o)));

  // Trip 3: Bus-only trip (Charminar -> Mehdipatnam, real bus timetable, NO invented fare)
  const trip3 = router.findRoutes({
    from: endpointFromPlace(charminar),
    to: endpointFromPlace(mehdipatnam),
    requestedSec: NINE_AM,
    dayOfWeek: MON,
  });
  assertRouteInvariants('Trip 3 (Charminar -> Mehdipatnam)', trip3);
  assert.ok(trip3.options.length > 0, 'Trip 3: no options found');
  const busOpt = trip3.options.find(
    (o) => o.legs.some((l) => l.mode === 'bus') && o.fareInr === undefined,
  );
  assert.ok(busOpt, `Trip 3: expected bus option without invented fare, got: ${trip3.options.map(summarizeOption).join(' | ')}`);
  const busLeg = busOpt.legs.find((l) => l.mode === 'bus');
  assert.ok(busLeg.coords.length >= 2, 'Trip 3: bus leg missing coords');
  console.log(`3. Charminar -> Mehdipatnam (${trip3.searchMs}ms, bus coords=${busLeg.coords.length}):`);
  trip3.options.forEach((o) => console.log('   ' + summarizeOption(o)));

  // Trip 4: MMTS trip (Lingampalli -> Secunderabad, usesMmts2019: true)
  const trip4 = router.findRoutes({
    from: endpointFromPlace(lingampalli),
    to: endpointFromPlace(secunderabad),
    requestedSec: 8 * 3600,
    dayOfWeek: MON,
  });
  assertRouteInvariants('Trip 4 (Lingampalli -> Secunderabad)', trip4);
  assert.ok(trip4.options.length > 0, 'Trip 4: no options found');
  const mmtsOpt = trip4.options.find((o) => o.usesMmts2019 === true);
  assert.ok(mmtsOpt, `Trip 4: expected option with usesMmts2019=true, got: ${trip4.options.map(summarizeOption).join(' | ')}`);
  console.log(`4. Lingampalli -> Secunderabad (${trip4.searchMs}ms):`);
  trip4.options.forEach((o) => console.log('   ' + summarizeOption(o)));

  // Trip 5: After last train (01:30 Miyapur -> LB Nagar -> noServiceAtRequestedTime + next morning)
  const trip5 = router.findRoutes({
    from: endpointFromPlace(miyapur),
    to: endpointFromPlace(lbNagar),
    requestedSec: ONE_THIRTY_AM,
    dayOfWeek: MON,
  });
  assertRouteInvariants('Trip 5 (01:30 Miyapur -> LB Nagar)', trip5);
  assert.equal(trip5.noServiceAtRequestedTime, true, 'Trip 5: expected noServiceAtRequestedTime=true');
  assert.ok(trip5.nextDepartureSec > ONE_THIRTY_AM, 'Trip 5: expected nextDepartureSec > 01:30');
  assert.ok(trip5.nextDepartureText && /^\d{2}:\d{2}$/.test(trip5.nextDepartureText), 'Trip 5: expected valid nextDepartureText');
  assert.ok(trip5.options.length > 0, 'Trip 5: expected next morning options');
  console.log(`5. 01:30 Miyapur -> LB Nagar (${trip5.searchMs}ms): noService=${trip5.noServiceAtRequestedTime}, next=${trip5.nextDepartureText}, options=${trip5.options.length}`);
  trip5.options.forEach((o) => console.log('   ' + summarizeOption(o)));

  // Trip 6: Same place twice (Ameerpet -> Ameerpet -> samePlace: true)
  const trip6 = router.findRoutes({
    from: endpointFromPlace(ameerpet),
    to: endpointFromPlace(ameerpet),
    requestedSec: NINE_AM,
    dayOfWeek: MON,
  });
  assertRouteInvariants('Trip 6 (Ameerpet -> Ameerpet)', trip6);
  assert.equal(trip6.samePlace, true, 'Trip 6: expected samePlace=true');
  assert.equal(trip6.options.length, 0, 'Trip 6: expected empty options');
  console.log(`6. Ameerpet -> Ameerpet (${trip6.searchMs}ms): samePlace=${trip6.samePlace}, msg="${trip6.message}"`);

  // GeminiAskService fallback parser tests (ensure GEMINI_API_KEY unset during deterministic test)
  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const parsedVeh = fallbackParseIntent('TS08Z0077');
    assert.equal(parsedVeh.type, 'vehicle');
    assert.equal(parsedVeh.vehicleQuery, 'TS08Z0077');

    const parsedBus = fallbackParseIntent('find bus 10H');
    assert.equal(parsedBus.type, 'vehicle');
    assert.equal(parsedBus.vehicleQuery, '10H');

    const parsedTe = fallbackParseIntent('చార్మినార్ నుండి సికింద్రాబాద్');
    assert.equal(parsedTe.type, 'route');
    assert.ok(parsedTe.fromQuery?.includes('చార్మినార్'));
    assert.ok(parsedTe.toQuery?.includes('సికింద్రాబాద్'));

    const askRes1 = await ask.ask({
      query: 'Hitec City to Charminar before 6, not much walking',
      ip: 'test-1',
      istSec: NINE_AM,
      dayOfWeek: MON,
    });
    assert.equal(askRes1.ok, true, `Ask trip failed: ${askRes1.error}`);
    assert.equal(askRes1.usedGemini, false);
    assert.equal(askRes1.intent.type, 'route');
    assert.equal(askRes1.intent.timeMode, 'arriveBy');
    assert.equal(askRes1.intent.timeHHMM, '18:00');
    assert.equal(askRes1.intent.preference, 'least_walking');
    assert.ok(askRes1.route && askRes1.route.options.length > 0, 'Ask trip should return computed routes');
    assertRouteInvariants('Ask (Hitec City -> Charminar before 6)', askRes1.route);
    console.log(`\nAsk 1: "${askRes1.summary}" (searchMs=${askRes1.route.searchMs}ms)`);

    const askRes2 = await ask.ask({ query: 'TS08Z0077', ip: 'test-2' });
    assert.equal(askRes2.ok, true);
    assert.equal(askRes2.intent.type, 'vehicle');
    assert.equal(askRes2.intent.vehicleQuery, 'TS08Z0077');
    console.log(`Ask 2: type=${askRes2.intent.type}, vehicle=${askRes2.intent.vehicleQuery}`);
  } finally {
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
  }

  console.log('\nALL ROUTING TESTS PASSED');
}

run().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
