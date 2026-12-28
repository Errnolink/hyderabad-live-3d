import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const tmpOut = path.join(os.tmpdir(), `hyd-gemini-test-${Date.now()}.cjs`);
await esbuild.build({
  entryPoints: [path.join(root, 'server/geminiAsk.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: tmpOut,
});

const { GeminiAskService } = require(tmpOut);
fs.unlinkSync(tmpOut);

function makeStubPlaces() {
  const map = new Map([
    [
      'hitec city',
      { id: 'm1', name: 'HITEC City', kind: 'metro', lng: 78.38, lat: 17.45 },
    ],
    [
      'charminar',
      { id: 'b1', name: 'Charminar', kind: 'landmark', lng: 78.4747, lat: 17.3616 },
    ],
    [
      'ameerpet',
      { id: 'm2', name: 'Ameerpet', kind: 'metro', lng: 78.4448, lat: 17.4353 },
    ],
    [
      'secunderabad',
      { id: 'm3', name: 'Secunderabad', kind: 'metro', lng: 78.5015, lat: 17.4399 },
    ],
  ]);
  return {
    resolveBest(q) {
      const k = String(q || '').trim().toLowerCase();
      for (const [key, val] of map.entries()) {
        if (k.includes(key)) return val;
      }
      return null;
    },
    search() {
      return [];
    },
  };
}

function makeStubRouter() {
  return {
    findRoutes({ from, to, timeMode, requestedSec, dayOfWeek }) {
      return {
        ok: true,
        from,
        to,
        timeMode,
        requestedSec,
        dayOfWeek,
        searchMs: 1,
        options: [
          {
            id: 'opt-1',
            tag: 'Fastest',
            depSec: requestedSec,
            arrSec: requestedSec + 1800,
            depText: '15:00',
            arrText: '15:30',
            totalDurationSec: 1800,
            walkMeters: 100,
            walkDurationSec: 80,
            transfers: 0,
            usesMmts2019: false,
            legs: [],
          },
        ],
      };
    },
  };
}

const origFetch = globalThis.fetch;
const origConsoleError = console.error;
const origKey = process.env.GEMINI_API_KEY;

async function runTests() {
  const testKey = 'TEST-SECRET-KEY-987654';
  process.env.GEMINI_API_KEY = testKey;

  // 1. Hydrogen succeeds: checks model, thinkingLevel=low, maxOutputTokens=1024, IST time in prompt, LAST non-thought part
  {
    const seen = [];
    const logged = [];
    console.error = (...args) => logged.push(args.join(' '));
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push({ url: String(url), body, headers: init.headers });
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: '{"wrong":true}', thought: true },
                  {
                    text: JSON.stringify({
                      type: 'route',
                      fromQuery: 'Ameerpet',
                      toQuery: 'Secunderabad',
                      timeMode: 'arriveBy',
                      timeHHMM: '19:30',
                      preference: 'fastest',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const svc = new GeminiAskService(makeStubPlaces(), makeStubRouter());
    const res = await svc.ask({
      query: 'i am at ameerpet and my train is from secunderabad at half past seven',
      ip: '10.0.0.1',
      istSec: 15 * 3600 + 30 * 60,
      dayOfWeek: 1,
    });
    assert.equal(res.ok, true);
    assert.equal(res.usedGemini, true);
    assert.equal(res.route.requestedSec, 19 * 3600 + 30 * 60);
    assert.equal(res.route.timeMode, 'arriveBy');
    assert.equal(seen.length, 1);
    assert.ok(seen[0].url.includes('/gemini-4-hydrogen:generateContent'));
    assert.equal(seen[0].body.generationConfig.maxOutputTokens, 1024);
    assert.deepEqual(seen[0].body.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
    assert.ok(seen[0].body.contents[0].parts[0].text.includes('15:30 IST (Monday)'));
    const st = svc.getStatus();
    assert.equal(st.hasKey, true);
    assert.equal(st.lastCallOk, true);
    assert.equal(st.lastModel, 'gemini-4-hydrogen');
    assert.equal(logged.length, 0);
    console.log('1. Hydrogen primary call + last part + IST context: PASS');
  }

  // 2. Hydrogen 404 -> falls back to Helium with thinkingLevel=minimal
  {
    const seen = [];
    const logged = [];
    console.error = (...args) => logged.push(args.join(' '));
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push({ url: String(url), body });
      if (String(url).includes('gemini-4-hydrogen')) {
        return new Response(
          JSON.stringify({ error: { message: 'Model not available for key' } }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'thinking scratchpad', thought: true },
                  {
                    text: JSON.stringify({
                      type: 'route',
                      fromQuery: 'HITEC City',
                      toQuery: 'Charminar',
                      timeMode: 'arriveBy',
                      timeHHMM: '18:00',
                      preference: 'least_walking',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const svc = new GeminiAskService(makeStubPlaces(), makeStubRouter());
    const userQuery = 'hitec city nunchi charminar ki 6 lopu vellali, ekkuva nadavakunda';
    const res = await svc.ask({ query: userQuery, ip: '10.0.0.2', istSec: 15 * 3600, dayOfWeek: 1 });
    assert.equal(res.ok, true);
    assert.equal(res.usedGemini, true);
    assert.equal(seen.length, 2);
    assert.ok(seen[1].url.includes('/gemini-4-helium:generateContent'));
    assert.deepEqual(seen[1].body.generationConfig.thinkingConfig, { thinkingLevel: 'minimal' });
    assert.equal(seen[1].body.generationConfig.maxOutputTokens, 1024);
    assert.equal(logged.length, 1);
    assert.ok(logged[0].includes('HTTP 404'));
    assert.ok(logged[0].includes('Model not available for key'));
    assert.ok(!logged[0].includes(testKey), 'must never log API key');
    assert.ok(!logged[0].includes(userQuery), 'must never log visitor query');
    const st = svc.getStatus();
    assert.equal(st.lastCallOk, true);
    assert.equal(st.lastModel, 'gemini-4-helium');
    console.log('2. Hydrogen -> Helium fallback + safe error logging: PASS');
  }

  // 3. Both models fail -> keyword fallback, usedGemini=false, error logged safely, status reports failure
  {
    const logged = [];
    console.error = (...args) => logged.push(args.join(' '));
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ error: { message: `API key not valid: ${testKey}` } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );

    const svc = new GeminiAskService(makeStubPlaces(), makeStubRouter());
    const userQuery = 'Hitec City to Charminar before 6, not much walking';
    const res = await svc.ask({ query: userQuery, ip: '10.0.0.3', istSec: 15 * 3600, dayOfWeek: 1 });
    assert.equal(res.ok, true);
    assert.equal(res.usedGemini, false);
    assert.equal(logged.length, 2);
    for (const line of logged) {
      assert.ok(line.includes('HTTP 400'));
      assert.ok(!line.includes(testKey), 'must redact API key if echoed by API');
      assert.ok(!line.includes(userQuery), 'must never log visitor query');
    }
    const st = svc.getStatus();
    assert.equal(st.hasKey, true);
    assert.equal(st.lastCallOk, false);
    assert.equal(st.lastErrorStatus, 400);
    assert.ok(st.lastErrorMessage && !st.lastErrorMessage.includes(testKey));
    console.log('3. Both fail -> keyword fallback + key redaction + status telemetry: PASS');
  }

  // 4. Rate limits: 40/min per IP (41st blocked), different IP still allowed
  {
    delete process.env.GEMINI_API_KEY;
    const svc = new GeminiAskService(makeStubPlaces(), makeStubRouter());
    for (let i = 0; i < 40; i++) {
      const r = await svc.ask({ query: '49M', ip: '20.0.0.1' });
      assert.equal(r.rateLimited, undefined, `request ${i + 1} should pass`);
    }
    const blocked = await svc.ask({ query: '49M', ip: '20.0.0.1' });
    assert.equal(blocked.rateLimited, true);
    const otherIp = await svc.ask({ query: '49M', ip: '20.0.0.2' });
    assert.equal(otherIp.ok, true);
    assert.equal(svc.getStatus().hasKey, false);
    console.log('4. Per-IP 40/min rate limit: PASS');
  }

  // 5. Whole-server 3000/hr cap
  {
    delete process.env.GEMINI_API_KEY;
    const svc = new GeminiAskService(makeStubPlaces(), makeStubRouter());
    for (let i = 0; i < 3000; i++) {
      const ip = `30.${Math.floor(i / 250)}.${i % 250}.1`;
      const r = await svc.ask({ query: '49M', ip });
      assert.equal(r.rateLimited, undefined, `global request ${i + 1} should pass`);
    }
    const globalBlocked = await svc.ask({ query: '49M', ip: '40.0.0.1' });
    assert.equal(globalBlocked.rateLimited, true);
    console.log('5. Whole-server 3000/hr rate limit: PASS');
  }

  console.log('ALL GEMINI ASK TESTS PASSED');
}

try {
  await runTests();
} finally {
  globalThis.fetch = origFetch;
  console.error = origConsoleError;
  if (origKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = origKey;
}
