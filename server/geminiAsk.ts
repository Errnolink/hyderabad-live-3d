import type {
  AskParsedIntent,
  AskResponse,
  RoutePreference,
  RouteResponse,
} from '../src/sim/routingTypes';
import type { PlacesService } from './places';
import type { TransitRouter } from './router';

const MAX_QUERY_LEN = 280;
const RATE_LIMIT_PER_MIN = 40;
const RATE_LIMIT_PER_HR = 1000;
const GLOBAL_RATE_LIMIT_PER_HR = 3000;
const GEMINI_TIMEOUT_MS = 8000;
const GEMINI_FIRST_TRY_CAP_MS = 5500;
const GEMINI_ATTEMPTS = [
  { model: 'gemini-4-hydrogen', thinkingLevel: 'low' as const },
  { model: 'gemini-4-helium', thinkingLevel: 'minimal' as const },
] as const;

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface GeminiStatus {
  hasKey: boolean;
  models: string[];
  lastCallOk: boolean | null;
  lastModel: string | null;
  lastCallAt: number | null;
  lastErrorStatus: number | null;
  lastErrorMessage: string | null;
}

interface RateBucket {
  hits: number[];
}

function getCurrentIst(): { sec: number; dayOfWeek: number } {
  const istMs = Date.now() + 5.5 * 3600 * 1000;
  const d = new Date(istMs);
  const sec = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
  return { sec, dayOfWeek: d.getUTCDay() };
}

function formatIstTimeContext(istSec: number, dayOfWeek: number): string {
  const wrapped = ((Math.round(istSec) % 86400) + 86400) % 86400;
  const hh = String(Math.floor(wrapped / 3600)).padStart(2, '0');
  const mm = String(Math.floor((wrapped % 3600) / 60)).padStart(2, '0');
  const dayName = DAY_NAMES[((dayOfWeek % 7) + 7) % 7] ?? 'Monday';
  return `${hh}:${mm} IST (${dayName})`;
}

function sanitizeErrorMessage(raw: string, apiKey?: string): string {
  let msg = raw.replace(/\s+/g, ' ').trim();
  if (apiKey && apiKey.length >= 6) {
    msg = msg.split(apiKey).join('[redacted]');
  }
  if (msg.length > 240) {
    msg = `${msg.slice(0, 237)}...`;
  }
  return msg || 'Unknown error';
}

function parseHHMMToSec(hhmm: string): number | null {
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number.parseInt(m[1], 10);
  const min = Number.parseInt(m[2], 10);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 3600 + min * 60;
}

function toHHMM(hour: number, minute: number, meridiem?: string, rawHour?: string): string {
  let h = hour;
  const mer = meridiem ? meridiem.toLowerCase() : '';
  if (mer === 'pm' && h < 12) h += 12;
  else if (mer === 'am' && h === 12) h = 0;
  else if (!mer) {
    // Keep explicit 24-hour leading-zero times like "01:30" in AM; treat bare "before 6" as PM.
    const isExplicit24h = Boolean(rawHour && rawHour.length === 2 && rawHour.startsWith('0'));
    if (!isExplicit24h && h >= 1 && h <= 6) h += 12;
  }
  h = Math.max(0, Math.min(23, h));
  const min = Math.max(0, Math.min(59, minute));
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function detectVehicleQuery(raw: string): AskParsedIntent | null {
  const q = raw.trim();

  // Registration plates like TS08Z0077, TG 09 Z 0049, AP28Z1234
  const plateMatch = q.match(/\b((?:TS|TG|AP)\s*\d{1,2}\s*[A-Z]{1,3}\s*\d{3,4})\b/i);
  if (plateMatch) {
    return {
      type: 'vehicle',
      vehicleQuery: plateMatch[1].replace(/\s+/g, '').toUpperCase(),
    };
  }

  // Explicit bus / route lookup (avoid matching "bus to Charminar" or "from X to Y")
  const hasTripPrep = /\b(to|from)\b|నుండి|నుంచి/i.test(q);
  if (!hasTripPrep) {
    const explicit = q.match(
      /^(?:find|track|locate|show|where\s+is|where'?s)?\s*(?:the\s+)?(?:bus|route|bus\s*no\.?|route\s*no\.?|number)\s+([A-Z0-9][A-Z0-9/-]{0,10})\s*\??$/i,
    );
    if (explicit) {
      return {
        type: 'vehicle',
        vehicleQuery: explicit[1].toUpperCase(),
      };
    }

    // Bare route code (e.g. "49M", "219", "10H", "H019")
    const bare = q.match(/^([A-Z]?\d{1,4}[A-Z]{0,2})$/i);
    if (bare) {
      return {
        type: 'vehicle',
        vehicleQuery: bare[1].toUpperCase(),
      };
    }
  }

  return null;
}

function cleanEndpointText(raw: string): string {
  return raw
    .replace(/^[,.\s-]+|[,.\s?!-]+$/g, '')
    .replace(/^(?:from|go\s+from|travel\s+from|start\s+at|starting\s+from|leave\s+from|depart\s+from)\s+/i, '')
    .replace(/\s+(?:కి|కు|వెళ్లాలి|వెళ్ళాలి|చేరుకోవాలి|చేరాలి)$/u, '')
    .replace(/\s+(?:please|pls|now|today|tomorrow|asap|quickly|fast)$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function fallbackParseIntent(query: string): AskParsedIntent {
  const vehicle = detectVehicleQuery(query);
  if (vehicle) return vehicle;

  let working = query.trim();
  let preference: RoutePreference | undefined;
  let timeMode: 'departAt' | 'arriveBy' | undefined;
  let timeHHMM: string | undefined;

  // 1. Extract preference hints
  const prefPatterns: Array<{ pref: RoutePreference; re: RegExp }> = [
    {
      pref: 'least_walking',
      re: /(?:with\s+)?(?:not\s+much\s+walk(?:ing)?|less\s+walk(?:ing)?|least\s+walk(?:ing)?|minimal\s+walk(?:ing)?|minimum\s+walk(?:ing)?|no\s+walk(?:ing)?|little\s+walk(?:ing)?|don'?t\s+want\s+to\s+walk(?:\s+much)?|తక్కువ\s+నడక|నడవకుండా)/giu,
    },
    {
      pref: 'fewest_changes',
      re: /(?:with\s+)?(?:fewest\s+changes?|less\s+changes?|fewer\s+changes?|no\s+changes?|no\s+transfers?|direct(?:\s+route|\s+train|\s+bus)?|single\s+(?:bus|train)|నేరుగా)/giu,
    },
    {
      pref: 'fastest',
      re: /(?:the\s+)?(?:fastest|quickest|asap|shortest\s+time|త్వరగా)/giu,
    },
  ];
  for (const item of prefPatterns) {
    if (item.re.test(working)) {
      preference = item.pref;
      working = working.replace(item.re, ' ');
    }
  }

  // 2. Extract time constraint (English + Telugu)
  const arriveRe =
    /\b(?:before|by|reach\s+by|arrive\s+by|be\s+there\s+by|prior\s+to)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i;
  const departRe =
    /\b(?:at|after|depart\s+at|leaving\s+at|leave\s+at|around|from)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i;
  const teluguTimeRe = /(\d{1,2})(?::(\d{2}))?\s*(?:గంటల|వరకు|లోపు|కు|కి)/u;

  const am = working.match(arriveRe);
  if (am) {
    timeMode = 'arriveBy';
    timeHHMM = toHHMM(Number.parseInt(am[1], 10), am[2] ? Number.parseInt(am[2], 10) : 0, am[3], am[1]);
    working = working.replace(am[0], ' ');
  } else {
    const dm = working.match(departRe);
    if (dm) {
      timeMode = 'departAt';
      timeHHMM = toHHMM(Number.parseInt(dm[1], 10), dm[2] ? Number.parseInt(dm[2], 10) : 0, dm[3], dm[1]);
      working = working.replace(dm[0], ' ');
    } else {
      const tm = working.match(teluguTimeRe);
      if (tm) {
        timeMode = /వరకు|లోపు/u.test(tm[0]) ? 'arriveBy' : 'departAt';
        timeHHMM = toHHMM(Number.parseInt(tm[1], 10), tm[2] ? Number.parseInt(tm[2], 10) : 0, undefined, tm[1]);
        working = working.replace(tm[0], ' ');
      }
    }
  }

  // Clean dangling separators & filler words
  working = working
    .replace(/\b(?:how\s+(?:do|can)\s+i\s+(?:go|get|reach|travel)|how\s+to\s+(?:go|get|reach|travel)|take\s+me|route|directions?|way|i\s+want\s+to\s+go|i\s+need\s+to\s+(?:go|reach)|need\s+to\s+(?:go|reach)|going|by\s+(?:bus|metro|train|mmts))\b/gi, ' ')
    .replace(/[,;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 3. Telugu "X నుండి Y" / "X నుంచి Y"
  const teMatch = working.match(/(.+?)\s+(?:నుండి|నుంచి)\s+(.+)/u);
  if (teMatch) {
    const fromQuery = cleanEndpointText(teMatch[1]);
    const toQuery = cleanEndpointText(teMatch[2]);
    if (fromQuery && toQuery) {
      return { type: 'route', fromQuery, toQuery, timeMode, timeHHMM, preference };
    }
  }

  // 4. Arrow "X -> Y" / "X → Y"
  const arrowMatch = working.match(/(.+?)\s*(?:->|→)\s*(.+)/);
  if (arrowMatch) {
    const fromQuery = cleanEndpointText(arrowMatch[1]);
    const toQuery = cleanEndpointText(arrowMatch[2]);
    if (fromQuery && toQuery) {
      return { type: 'route', fromQuery, toQuery, timeMode, timeHHMM, preference };
    }
  }

  // 5. Inverted English "to Y from X"
  const invMatch = working.match(/^(?:to\s+)?(.+?)\s+from\s+(.+)$/i);
  if (invMatch && !/^from\s+/i.test(working)) {
    const toQuery = cleanEndpointText(invMatch[1]);
    const fromQuery = cleanEndpointText(invMatch[2]);
    if (fromQuery && toQuery) {
      return { type: 'route', fromQuery, toQuery, timeMode, timeHHMM, preference };
    }
  }

  // 6. Standard English "[from] X to Y"
  const stdMatch = working.match(/^(?:from\s+)?(.+?)\s+to\s+(.+)$/i);
  if (stdMatch) {
    const fromQuery = cleanEndpointText(stdMatch[1]);
    const toQuery = cleanEndpointText(stdMatch[2]);
    if (fromQuery && toQuery) {
      return { type: 'route', fromQuery, toQuery, timeMode, timeHHMM, preference };
    }
  }

  return { type: 'unknown', preference, timeMode, timeHHMM };
}

function buildGroundedSummary(route: RouteResponse): string {
  if (route.samePlace) {
    return `${route.from.label} and ${route.to.label} are the same place.`;
  }
  if (route.noServiceAtRequestedTime && route.options.length > 0) {
    const first = route.options[0];
    return `No services run at that hour. Next option leaves at ${route.nextDepartureText ?? first.depText}: ${first.summary ?? `${first.depText}–${first.arrText}`}.`;
  }
  if (route.options.length === 0) {
    return route.message || `No transit option found between ${route.from.label} and ${route.to.label}.`;
  }
  const top = route.options[0];
  const mins = Math.max(1, Math.round(top.totalDurationSec / 60));
  const legs = top.legs.filter((l) => l.mode !== 'walk');
  const legText =
    legs.length > 0
      ? legs.map((l) => (l.mode === 'bus' ? `Bus ${l.routeName}` : l.routeName || l.mode.toUpperCase())).join(' → ')
      : 'Walk';
  const changeText =
    top.transfers === 0 ? 'direct' : top.transfers === 1 ? '1 change' : `${top.transfers} changes`;
  const fareText =
    top.fareInr !== undefined
      ? `, ₹${top.fareInr}`
      : top.metroFareInr !== undefined
        ? `, Metro ₹${top.metroFareInr}`
        : '';
  const mmtsNote = top.usesMmts2019 ? ' (uses 2019 MMTS timetable)' : '';
  return `${top.depText}–${top.arrText} (${mins} min, ${changeText}${fareText}): ${legText}${mmtsNote}.`;
}

export class GeminiAskService {
  private readonly places: PlacesService;
  private readonly router: TransitRouter;
  private readonly rateMap = new Map<string, RateBucket>();
  private globalHits: number[] = [];
  private lastCallOk: boolean | null = null;
  private lastModel: string | null = null;
  private lastCallAt: number | null = null;
  private lastErrorStatus: number | null = null;
  private lastErrorMessage: string | null = null;

  constructor(places: PlacesService, router: TransitRouter) {
    this.places = places;
    this.router = router;
  }

  public getStatus(): GeminiStatus {
    return {
      hasKey: Boolean(process.env.GEMINI_API_KEY),
      models: GEMINI_ATTEMPTS.map((a) => a.model),
      lastCallOk: this.lastCallOk,
      lastModel: this.lastModel,
      lastCallAt: this.lastCallAt,
      lastErrorStatus: this.lastErrorStatus,
      lastErrorMessage: this.lastErrorMessage,
    };
  }

  private recordGeminiFailure(model: string, status: number | null, message: string): void {
    this.lastCallOk = false;
    this.lastModel = model;
    this.lastCallAt = Date.now();
    this.lastErrorStatus = status;
    this.lastErrorMessage = message;
    if (status !== null) {
      console.error(`[gemini] ${model} failed: HTTP ${status} — ${message}`);
    } else {
      console.error(`[gemini] ${model} failed: ${message}`);
    }
  }

  private recordGeminiSuccess(model: string): void {
    this.lastCallOk = true;
    this.lastModel = model;
    this.lastCallAt = Date.now();
    this.lastErrorStatus = null;
    this.lastErrorMessage = null;
  }

  private checkRateLimit(ip: string): { allowed: boolean; error?: string } {
    const now = Date.now();
    const oneMinAgo = now - 60_000;
    const oneHrAgo = now - 3_600_000;

    // Whole-server hourly cap
    this.globalHits = this.globalHits.filter((ts) => ts >= oneHrAgo);
    if (this.globalHits.length >= GLOBAL_RATE_LIMIT_PER_HR) {
      return { allowed: false, error: 'Hourly server limit reached. Please try again later.' };
    }

    let bucket = this.rateMap.get(ip);
    if (!bucket) {
      bucket = { hits: [] };
      this.rateMap.set(ip, bucket);
    }

    // Prune timestamps older than 1 hour
    bucket.hits = bucket.hits.filter((ts) => ts >= oneHrAgo);

    const lastMinCount = bucket.hits.reduce((acc, ts) => (ts >= oneMinAgo ? acc + 1 : acc), 0);
    if (lastMinCount >= RATE_LIMIT_PER_MIN) {
      return { allowed: false, error: 'Too many requests. Please wait a minute and try again.' };
    }
    if (bucket.hits.length >= RATE_LIMIT_PER_HR) {
      return { allowed: false, error: 'Hourly limit reached. Please try again later.' };
    }

    bucket.hits.push(now);
    this.globalHits.push(now);

    // Opportunistically prune idle IPs if map grows large
    if (this.rateMap.size > 500) {
      for (const [k, b] of this.rateMap.entries()) {
        if (b.hits.length === 0 || b.hits[b.hits.length - 1] < oneHrAgo) {
          this.rateMap.delete(k);
        }
      }
    }

    return { allowed: true };
  }

  private async callGeminiExtract(
    query: string,
    istSec: number,
    dayOfWeek: number,
  ): Promise<AskParsedIntent | null> {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return null;

    const istContext = formatIstTimeContext(istSec, dayOfWeek);
    const systemPrompt =
      `Extract a Hyderabad public transit query into strict JSON. ` +
      `Current Hyderabad time: ${istContext}. ` +
      `Input may be English, Telugu script, or Telugu written in English letters (Tenglish). ` +
      `Output ONLY a JSON object with keys: ` +
      `{"type":"route"|"vehicle"|"unknown","fromQuery"?:string,"toQuery"?:string,"timeMode"?:"departAt"|"arriveBy","timeHHMM"?:string,"preference"?:"balanced"|"fastest"|"fewest_changes"|"least_walking","vehicleQuery"?:string}. ` +
      `Resolve relative or spoken times like "in an hour", "half past seven", "6 lopu", or "before 6" against the current Hyderabad time into 24-hour HH:MM. ` +
      `Do not invent stops, routes, times, or fares.`;

    const deadline = Date.now() + GEMINI_TIMEOUT_MS;
    const validPrefs: RoutePreference[] = ['balanced', 'fastest', 'fewest_changes', 'least_walking'];

    for (let i = 0; i < GEMINI_ATTEMPTS.length; i++) {
      const attempt = GEMINI_ATTEMPTS[i];
      const remaining = deadline - Date.now();
      if (remaining <= 250) {
        this.recordGeminiFailure(attempt.model, null, 'Shared 8s timeout exceeded');
        break;
      }

      const timeoutMs = i === 0 ? Math.min(GEMINI_FIRST_TRY_CAP_MS, remaining) : remaining;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${attempt.model}:generateContent`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [{ text: `${systemPrompt}\n\nQuery: ${query}` }],
              },
            ],
            generationConfig: {
              temperature: 0,
              responseMimeType: 'application/json',
              maxOutputTokens: 1024,
              thinkingConfig: { thinkingLevel: attempt.thinkingLevel },
            },
          }),
          signal: controller.signal,
        });

        if (!resp.ok) {
          let errMsg = resp.statusText || 'Request failed';
          try {
            const rawBody = await resp.text();
            if (rawBody) {
              try {
                const parsedErr = JSON.parse(rawBody) as { error?: { message?: string } };
                if (typeof parsedErr?.error?.message === 'string' && parsedErr.error.message.trim()) {
                  errMsg = parsedErr.error.message;
                } else {
                  errMsg = rawBody;
                }
              } catch {
                errMsg = rawBody;
              }
            }
          } catch {
            // keep statusText
          }
          this.recordGeminiFailure(attempt.model, resp.status, sanitizeErrorMessage(errMsg, apiKey));
          continue;
        }

        const data = (await resp.json()) as {
          candidates?: Array<{
            content?: {
              parts?: Array<{ text?: string; thought?: boolean }>;
            };
          }>;
        };
        const parts = data.candidates?.[0]?.content?.parts ?? [];
        const nonThoughtTexts = parts
          .filter((p) => !p.thought && typeof p.text === 'string' && p.text.trim().length > 0)
          .map((p) => p.text!.trim());
        const allTexts = parts
          .filter((p) => typeof p.text === 'string' && p.text.trim().length > 0)
          .map((p) => p.text!.trim());
        const rawText =
          nonThoughtTexts.length > 0
            ? nonThoughtTexts[nonThoughtTexts.length - 1]
            : allTexts.length > 0
              ? allTexts[allTexts.length - 1]
              : '';

        if (!rawText) {
          this.recordGeminiFailure(attempt.model, null, 'Empty response from model');
          continue;
        }

        const cleanedText = rawText.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
        let parsed: Partial<AskParsedIntent>;
        try {
          parsed = JSON.parse(cleanedText) as Partial<AskParsedIntent>;
        } catch {
          this.recordGeminiFailure(attempt.model, null, 'Invalid JSON response from model');
          continue;
        }

        if (parsed.type !== 'route' && parsed.type !== 'vehicle' && parsed.type !== 'unknown') {
          this.recordGeminiFailure(attempt.model, null, 'Unexpected intent type from model');
          continue;
        }

        const preference =
          parsed.preference && validPrefs.includes(parsed.preference) ? parsed.preference : undefined;
        const timeMode =
          parsed.timeMode === 'arriveBy' || parsed.timeMode === 'departAt' ? parsed.timeMode : undefined;
        const timeHHMM =
          typeof parsed.timeHHMM === 'string' && parseHHMMToSec(parsed.timeHHMM) !== null
            ? parsed.timeHHMM.trim()
            : undefined;

        this.recordGeminiSuccess(attempt.model);
        return {
          type: parsed.type,
          fromQuery: typeof parsed.fromQuery === 'string' ? parsed.fromQuery.trim() || undefined : undefined,
          toQuery: typeof parsed.toQuery === 'string' ? parsed.toQuery.trim() || undefined : undefined,
          timeMode,
          timeHHMM,
          preference,
          vehicleQuery:
            typeof parsed.vehicleQuery === 'string' ? parsed.vehicleQuery.trim() || undefined : undefined,
        };
      } catch (err) {
        const isAbort = err instanceof Error && err.name === 'AbortError';
        const reason = isAbort
          ? `Timeout after ${timeoutMs}ms`
          : sanitizeErrorMessage(err instanceof Error ? err.message : String(err), apiKey);
        this.recordGeminiFailure(attempt.model, null, reason);
      } finally {
        clearTimeout(timer);
      }
    }

    return null;
  }

  async ask(params: {
    query: string;
    ip?: string;
    istSec?: number;
    dayOfWeek?: number;
  }): Promise<AskResponse> {
    const ip = params.ip || 'local';
    const rl = this.checkRateLimit(ip);
    if (!rl.allowed) {
      return {
        ok: false,
        usedGemini: false,
        rateLimited: true,
        error: rl.error,
        intent: { type: 'unknown' },
      };
    }

    const query = (params.query || '').trim();
    if (!query) {
      return {
        ok: false,
        usedGemini: false,
        error: 'Please enter a trip or bus query.',
        intent: { type: 'unknown' },
      };
    }
    if (query.length > MAX_QUERY_LEN) {
      return {
        ok: false,
        usedGemini: false,
        error: `Query is too long (max ${MAX_QUERY_LEN} characters).`,
        intent: { type: 'unknown' },
      };
    }

    // 1. Check vehicle queries immediately (no Gemini call needed)
    const vehicleIntent = detectVehicleQuery(query);
    if (vehicleIntent) {
      return {
        ok: true,
        usedGemini: false,
        intent: vehicleIntent,
        summary: `Looking up vehicle or route ${vehicleIntent.vehicleQuery}.`,
      };
    }

    // 2. Parse natural-language trip via Gemini (if configured) or deterministic fallback
    const nowIst = getCurrentIst();
    const effectiveDay = params.dayOfWeek ?? nowIst.dayOfWeek;
    const effectiveSec = params.istSec ?? nowIst.sec;
    let usedGemini = false;
    let intent = await this.callGeminiExtract(query, effectiveSec, effectiveDay);
    if (intent) {
      usedGemini = true;
    } else {
      intent = fallbackParseIntent(query);
    }

    if (intent.type === 'vehicle' && intent.vehicleQuery) {
      return {
        ok: true,
        usedGemini,
        intent,
        summary: `Looking up vehicle or route ${intent.vehicleQuery}.`,
      };
    }

    if (intent.type !== 'route' || !intent.fromQuery || !intent.toQuery) {
      return {
        ok: false,
        usedGemini,
        intent,
        error: 'Could not understand the origin and destination. Try "Miyapur to LB Nagar" or "Hitec City to Charminar before 6".',
      };
    }

    // 3. Resolve origin and destination via PlacesService
    const resolvedFrom = this.places.resolveBest(intent.fromQuery);
    const resolvedTo = this.places.resolveBest(intent.toQuery);
    const fromSuggestions = resolvedFrom ? undefined : this.places.search(intent.fromQuery, 5);
    const toSuggestions = resolvedTo ? undefined : this.places.search(intent.toQuery, 5);

    if (!resolvedFrom || !resolvedTo) {
      const missing: string[] = [];
      if (!resolvedFrom) missing.push(`"${intent.fromQuery}"`);
      if (!resolvedTo) missing.push(`"${intent.toQuery}"`);
      return {
        ok: false,
        usedGemini,
        intent,
        resolvedFrom,
        resolvedTo,
        fromSuggestions,
        toSuggestions,
        error: `Could not find ${missing.join(' and ')} in Hyderabad.`,
      };
    }

    // 4. Compute real routes via TransitRouter
    const dayOfWeek = effectiveDay;
    const requestedFromHHMM = intent.timeHHMM ? parseHHMMToSec(intent.timeHHMM) : null;
    const requestedSec = requestedFromHHMM ?? effectiveSec;
    const timeMode = intent.timeMode ?? 'departAt';
    const preference = intent.preference ?? 'balanced';

    const route = this.router.findRoutes({
      from: {
        label: resolvedFrom.name,
        nameTe: resolvedFrom.nameTe,
        lng: resolvedFrom.lng,
        lat: resolvedFrom.lat,
        kind: resolvedFrom.kind,
        stopIndices: resolvedFrom.stopIndices,
      },
      to: {
        label: resolvedTo.name,
        nameTe: resolvedTo.nameTe,
        lng: resolvedTo.lng,
        lat: resolvedTo.lat,
        kind: resolvedTo.kind,
        stopIndices: resolvedTo.stopIndices,
      },
      timeMode,
      requestedSec,
      dayOfWeek,
      preference,
    });

    const summary = buildGroundedSummary(route);
    return {
      ok: true,
      usedGemini,
      intent,
      route,
      summary,
      resolvedFrom,
      resolvedTo,
    };
  }
}
