import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { BusFeedService } from './busFeed';
import { PlacesService } from './places';
import { TransitRouter } from './router';
import { GeminiAskService } from './geminiAsk';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const COMPRESSIBLE_EXTS = new Set(['.json', '.js', '.mjs', '.css', '.html', '.svg']);
const MAX_GZIP_FILE_BYTES = 6 * 1024 * 1024; // 6 MB cap for in-memory gzip cache

interface GzipCacheEntry {
  mtimeMs: number;
  size: number;
  compressed: Buffer;
}

const gzipCache = new Map<string, GzipCacheEntry>();

function parsePort(argv: string[]): number {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && i + 1 < argv.length) {
      const parsed = Number.parseInt(argv[i + 1], 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        return parsed;
      }
      throw new Error(`Invalid --port value: ${argv[i + 1]}`);
    }
    if (arg.startsWith('--port=')) {
      const raw = arg.slice('--port='.length);
      const parsed = Number.parseInt(raw, 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        return parsed;
      }
      throw new Error(`Invalid --port value: ${raw}`);
    }
  }

  if (process.env.PORT) {
    const parsed = Number.parseInt(process.env.PORT, 10);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      return parsed;
    }
  }

  return 4000;
}

function acceptsGzip(req: http.IncomingMessage): boolean {
  const header = req.headers['accept-encoding'];
  if (!header) return false;
  const value = Array.isArray(header) ? header.join(',') : header;
  return /\bgzip\b/i.test(value);
}

function sendJson(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  allowGzip = false,
): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const isHead = req.method === 'HEAD';

  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Accept-Encoding');

  if (allowGzip && body.byteLength > 1024 && acceptsGzip(req)) {
    zlib.gzip(body, (err, compressed) => {
      if (err) {
        res.setHeader('Content-Length', body.byteLength);
        res.end(isHead ? undefined : body);
        return;
      }
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', compressed.byteLength);
      res.end(isHead ? undefined : compressed);
    });
    return;
  }

  res.setHeader('Content-Length', body.byteLength);
  res.end(isHead ? undefined : body);
}

function getCacheControl(urlPath: string, filePath: string): string {
  if (urlPath.startsWith('/assets/')) {
    return 'public, max-age=31536000, immutable';
  }
  if (urlPath.startsWith('/data/') && urlPath.endsWith('.json')) {
    return 'public, max-age=300';
  }
  if (path.extname(filePath).toLowerCase() === '.html') {
    return 'no-cache';
  }
  return 'public, max-age=3600';
}

function resolveStaticFile(distDir: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }

  if (decoded.includes('\0')) {
    return null;
  }

  const relative = decoded.replace(/^[/\\]+/, '');
  const candidate = path.resolve(distDir, relative || 'index.html');
  const distPrefix = distDir.endsWith(path.sep) ? distDir : distDir + path.sep;

  if (candidate !== distDir && !candidate.startsWith(distPrefix)) {
    return null;
  }

  return candidate;
}

function sendRawFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  stat: fs.Stats,
  contentType: string,
  cacheControl: string,
): void {
  res.statusCode = 200;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', stat.size);
  res.setHeader('Cache-Control', cacheControl);

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Internal Server Error');
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

function sendGzipBuffer(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  contentType: string,
  cacheControl: string,
  compressed: Buffer,
): void {
  res.statusCode = 200;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Encoding', 'gzip');
  res.setHeader('Content-Length', compressed.byteLength);
  res.setHeader('Cache-Control', cacheControl);
  res.end(req.method === 'HEAD' ? undefined : compressed);
}

function serveFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  cacheControl: string,
): void {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(req.method === 'HEAD' ? undefined : 'Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const isCompressible = COMPRESSIBLE_EXTS.has(ext) && stat.size > 0 && stat.size <= MAX_GZIP_FILE_BYTES;

    if (isCompressible) {
      res.setHeader('Vary', 'Accept-Encoding');

      if (acceptsGzip(req)) {
        const cached = gzipCache.get(filePath);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          sendGzipBuffer(req, res, contentType, cacheControl, cached.compressed);
          return;
        }

        fs.readFile(filePath, (readErr, raw) => {
          if (readErr) {
            if (!res.headersSent) {
              res.statusCode = 500;
              res.setHeader('Content-Type', 'text/plain; charset=utf-8');
              res.end('Internal Server Error');
            }
            return;
          }

          zlib.gzip(raw, (gzErr, compressed) => {
            if (gzErr) {
              sendRawFile(req, res, filePath, stat, contentType, cacheControl);
              return;
            }
            gzipCache.set(filePath, {
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              compressed,
            });
            sendGzipBuffer(req, res, contentType, cacheControl, compressed);
          });
        });
        return;
      }
    }

    sendRawFile(req, res, filePath, stat, contentType, cacheControl);
  });
}

function serveStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  distDir: string,
  urlPath: string,
): void {
  const candidate = resolveStaticFile(distDir, urlPath);
  if (!candidate) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(req.method === 'HEAD' ? undefined : 'Bad Request');
    return;
  }

  fs.stat(candidate, (err, stat) => {
    if (!err && stat.isFile()) {
      serveFile(req, res, candidate, getCacheControl(urlPath, candidate));
      return;
    }

    // Check if directory contains index.html
    if (!err && stat.isDirectory()) {
      const dirIndex = path.join(candidate, 'index.html');
      fs.stat(dirIndex, (idxErr, idxStat) => {
        if (!idxErr && idxStat.isFile()) {
          serveFile(req, res, dirIndex, 'no-cache');
          return;
        }
        const fallback = path.join(distDir, 'index.html');
        serveFile(req, res, fallback, 'no-cache');
      });
      return;
    }

    // SPA fallback to dist/index.html for unknown non-/api paths
    const fallback = path.join(distDir, 'index.html');
    serveFile(req, res, fallback, 'no-cache');
  });
}

function startServer(): void {
  const port = parsePort(process.argv.slice(2));
  const distDir = path.resolve(__dirname, '..', 'dist');
  const busFeed = new BusFeedService();
  const places = new PlacesService();
  const router = new TransitRouter();
  const geminiAsk = new GeminiAskService(places, router);

  // Warm routing & places lazily in background right after listening so first user search is <200ms
  const warmTimer = setTimeout(() => {
    try {
      places.search('ameerpet', 1);
      router.findRoutes({
        from: { label: 'Ameerpet', lng: 78.44478, lat: 17.43529 },
        to: { label: 'Ameerpet', lng: 78.44478, lat: 17.43529 },
        requestedSec: 12 * 3600,
        dayOfWeek: 1,
      });
    } catch {
      // ignore warm errors
    }
  }, 500);
  warmTimer.unref();

  const server = http.createServer((req, res) => {
    const rawUrl = req.url || '/';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, `http://${req.headers.host || 'localhost'}`);
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Bad Request');
      return;
    }
    const pathname = parsedUrl.pathname;

    const method = req.method || 'GET';

    if (pathname === '/api/health') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      const health = busFeed.getHealth();
      const geminiStatus = geminiAsk.getStatus();
      sendJson(req, res, 200, {
        ok: true,
        uptimeSec: Math.round(process.uptime()),
        busFeedStatus: health.busFeedStatus,
        lastFetchAt: health.lastFetchAt,
        lastError: health.lastError,
        hasGeminiKey: geminiStatus.hasKey,
        gemini: geminiStatus,
      });
      return;
    }

    if (pathname === '/api/buses') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      // Always returns HTTP 200 with ok: false on upstream failure so browsers
      // do not emit noisy 503 console errors while displaying the feed-down notice.
      busFeed
        .getBuses()
        .then((payload) => {
          sendJson(req, res, 200, payload, true);
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(req, res, 200, {
            ok: false,
            error: message,
            feedTimestamp: 0,
            fetchedAt: 0,
            count: 0,
            movingCount: 0,
            routeTaggedCount: 0,
            vehicles: [],
          });
        });
      return;
    }

    if (pathname === '/api/config') {
      const geminiStatus = geminiAsk.getStatus();
      sendJson(req, res, 200, {
        ok: true,
        hasGeminiKey: geminiStatus.hasKey,
        gemini: geminiStatus,
      });
      return;
    }

    if (pathname === '/api/places') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      const q = parsedUrl.searchParams.get('q') || '';
      const limit = Math.max(1, Math.min(20, Number(parsedUrl.searchParams.get('limit')) || 8));
      try {
        const results = places.search(q, limit);
        sendJson(req, res, 200, { ok: true, results }, true);
      } catch (err) {
        sendJson(req, res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : 'Places search failed',
          results: [],
        });
      }
      return;
    }

    if (pathname === '/api/route') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      const sp = parsedUrl.searchParams;
      const fromLng = Number(sp.get('fromLng'));
      const fromLat = Number(sp.get('fromLat'));
      const toLng = Number(sp.get('toLng'));
      const toLat = Number(sp.get('toLat'));
      if (
        !Number.isFinite(fromLng) ||
        !Number.isFinite(fromLat) ||
        !Number.isFinite(toLng) ||
        !Number.isFinite(toLat)
      ) {
        sendJson(req, res, 400, { ok: false, error: 'Invalid from/to coordinates' });
        return;
      }
      const timeMode = sp.get('timeMode') === 'arriveBy' ? 'arriveBy' : 'departAt';
      const rawSec = sp.get('sec');
      const requestedSec =
        rawSec !== null && rawSec.trim() !== '' && Number.isFinite(Number(rawSec))
          ? Number(rawSec)
          : 9 * 3600;
      const rawDay = sp.get('day');
      const dayOfWeek =
        rawDay !== null && rawDay.trim() !== '' && Number.isFinite(Number(rawDay))
          ? ((Number(rawDay) % 7) + 7) % 7
          : 1;
      const rawPref = sp.get('preference');
      const preference =
        rawPref === 'fastest' ||
        rawPref === 'fewest_changes' ||
        rawPref === 'least_walking' ||
        rawPref === 'balanced'
          ? rawPref
          : 'balanced';

      const parseStops = (raw: string | null): number[] | undefined => {
        if (!raw || !raw.trim()) return undefined;
        const arr = raw
          .split(',')
          .map((s) => Number.parseInt(s.trim(), 10))
          .filter((n) => Number.isInteger(n) && n >= 0);
        return arr.length > 0 ? arr : undefined;
      };
      const approxDistM = (lng1: number, lat1: number, lng2: number, lat2: number) => {
        const dx = (lng2 - lng1) * 111319.49 * Math.cos((17.4 * Math.PI) / 180);
        const dy = (lat2 - lat1) * 110675;
        return Math.hypot(dx, dy);
      };
      const fromName = sp.get('fromName') || 'Origin';
      const toName = sp.get('toName') || 'Destination';
      let fromStops = parseStops(sp.get('fromStops'));
      let toStops = parseStops(sp.get('toStops'));
      if (!fromStops && sp.get('fromName')) {
        const hit = places.resolveBest(fromName);
        if (hit?.stopIndices && hit.stopIndices.length > 1 && approxDistM(fromLng, fromLat, hit.lng, hit.lat) <= 2600) {
          fromStops = hit.stopIndices;
        }
      }
      if (!toStops && sp.get('toName')) {
        const hit = places.resolveBest(toName);
        if (hit?.stopIndices && hit.stopIndices.length > 1 && approxDistM(toLng, toLat, hit.lng, hit.lat) <= 2600) {
          toStops = hit.stopIndices;
        }
      }

      try {
        const result = router.findRoutes({
          from: {
            label: fromName,
            lng: fromLng,
            lat: fromLat,
            stopIndices: fromStops,
          },
          to: {
            label: toName,
            lng: toLng,
            lat: toLat,
            stopIndices: toStops,
          },
          timeMode,
          requestedSec,
          dayOfWeek,
          preference,
        });
        sendJson(req, res, 200, result, true);
      } catch (err) {
        sendJson(req, res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : 'Route search failed',
        });
      }
      return;
    }

    if (pathname === '/api/ask') {
      if (method !== 'POST') {
        sendJson(req, res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let aborted = false;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > 8192) {
          aborted = true;
          sendJson(req, res, 413, { ok: false, error: 'Request too large' });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (aborted) return;
        let body: { query?: string; istSeconds?: number; dayOfWeek?: number } = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          sendJson(req, res, 400, { ok: false, error: 'Invalid JSON body' });
          return;
        }
        const fwd = req.headers['x-forwarded-for'];
        const clientIp =
          (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim() ||
          req.socket.remoteAddress ||
          'unknown';
        geminiAsk
          .ask({
            query: String(body.query || ''),
            ip: clientIp,
            istSec:
              typeof body.istSeconds === 'number' && Number.isFinite(body.istSeconds)
                ? body.istSeconds
                : undefined,
            dayOfWeek:
              typeof body.dayOfWeek === 'number' && Number.isFinite(body.dayOfWeek)
                ? body.dayOfWeek
                : undefined,
          })
          .then((result) => {
            sendJson(req, res, result.rateLimited ? 429 : 200, result, true);
          })
          .catch((err: unknown) => {
            sendJson(req, res, 500, {
              ok: false,
              error: err instanceof Error ? err.message : 'Search failed',
            });
          });
      });
      return;
    }

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      sendJson(req, res, 404, { ok: false, error: 'Not Found' });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.statusCode = 405;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Method Not Allowed');
      return;
    }

    serveStatic(req, res, distDir, pathname);
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`[server] listening on http://0.0.0.0:${port}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] received ${signal}, shutting down...`);
    busFeed.stop();

    const forceTimer = setTimeout(() => {
      process.exit(1);
    }, 5_000);
    forceTimer.unref();

    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer();
