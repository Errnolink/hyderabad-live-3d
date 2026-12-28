import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AskResponse,
  PlaceResult,
  RouteEndpoint,
  RouteResponse,
} from '../sim/routingTypes';
import type { LayerVisibility, SolarState } from '../sim/types';
import { formatClockHHMM } from '../sim/timeOfDay';

export type LightMode = 'night' | 'live' | 'day' | 'custom';

export interface LiveVehicleMatch {
  id: string;
  label: string;
  routeShort?: string;
  routeLong?: string;
  moving: boolean;
  speedKmh: number;
  lng: number;
  lat: number;
}

export interface VehicleSearchResult {
  query: string;
  matches: LiveVehicleMatch[];
  knownRouteName?: string;
  noLiveMatchMessage?: string;
}

interface CinemaOpeningProps {
  visible: boolean;
  realSolar: SolarState;
  lightSolar: SolarState;
  lightMode: LightMode;
  onChangeLightMode: (mode: LightMode, customHour?: number) => void;
  visibility: LayerVisibility;
  onToggleLayer: (kind: keyof LayerVisibility) => void;
  counts: { metro: number; bus: number; busMoving: number; mmts: number };
  busFeedDown: boolean;
  busFeedRecorded: boolean;
  busFeedRecordedAt?: string;
  busFeedAgeSec: number | null;
  busFeedLoading: boolean;
  bootMessage: string | null;
  onSearchVehicles: (query: string) => VehicleSearchResult | null;
  onSelectVehicleMatch: (busId: string) => void;
  onTripLoaded: (
    resp: RouteResponse,
    from: RouteEndpoint,
    to: RouteEndpoint,
    query: string,
    usedGemini?: boolean
  ) => void;
  pickMapMode: 'from' | 'to' | null;
  onSetPickMapMode: (mode: 'from' | 'to' | null) => void;
  pickedEndpoint: { slot: 'from' | 'to'; endpoint: RouteEndpoint; nonce: number } | null;
  savedQuery: string;
  onSavedQueryChange: (q: string) => void;
  openEditorSignal?: number;
}

const QUICK_EXAMPLES: Array<{ label: string; kind: string; query: string }> = [
  { label: 'Hitec City to Charminar', kind: 'Trip', query: 'Hitec City to Charminar' },
  { label: 'Miyapur to LB Nagar', kind: 'Trip', query: 'Miyapur to LB Nagar' },
  { label: 'Lingampalli to Secunderabad', kind: 'Trip', query: 'Lingampalli to Secunderabad' },
];

function formatAgeShort(ageSec: number | null): string {
  if (ageSec === null || !Number.isFinite(ageSec)) return 'Live';
  if (ageSec < 60) return `Live · ${Math.max(1, Math.round(ageSec))} s ago`;
  return `Live · ${Math.floor(ageSec / 60)} min ago`;
}

function timeInputToSec(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 3600 + min * 60;
}

function hourLabel(h: number): string {
  const clamped = ((h % 24) + 24) % 24;
  const hh = Math.floor(clamped);
  const mm = Math.round((clamped - hh) * 60) % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export const CinemaOpening: React.FC<CinemaOpeningProps> = ({
  visible,
  realSolar,
  lightSolar,
  lightMode,
  onChangeLightMode,
  visibility,
  onToggleLayer,
  counts,
  busFeedDown,
  busFeedRecorded,
  busFeedRecordedAt,
  busFeedAgeSec,
  busFeedLoading,
  bootMessage,
  onSearchVehicles,
  onSelectVehicleMatch,
  onTripLoaded,
  pickMapMode,
  onSetPickMapMode,
  pickedEndpoint,
  savedQuery,
  onSavedQueryChange,
  openEditorSignal = 0,
}) => {
  const formRef = useRef<HTMLFormElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const fromInputRef = useRef<HTMLInputElement | null>(null);
  const lightRef = useRef<HTMLDivElement | null>(null);
  const lastPickedNonceRef = useRef<number>(-1);
  const placeAbortRef = useRef<AbortController | null>(null);

  const [lightOpen, setLightOpen] = useState(false);
  const [matchesOpen, setMatchesOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const [placeMatches, setPlaceMatches] = useState<PlaceResult[]>([]);
  const [vehicleMatches, setVehicleMatches] = useState<LiveVehicleMatch[]>([]);

  // Inline endpoint/time composer revealed only when needed (incomplete query / pick on map / time)
  const [editorOpen, setEditorOpen] = useState(false);
  const [fromText, setFromText] = useState('');
  const [toText, setToText] = useState('');
  const [fromEp, setFromEp] = useState<RouteEndpoint | null>(null);
  const [toEp, setToEp] = useState<RouteEndpoint | null>(null);
  const toEpRef = useRef<RouteEndpoint | null>(null);
  toEpRef.current = toEp;
  const [activeSlot, setActiveSlot] = useState<'from' | 'to' | null>(null);
  const [slotSuggestions, setSlotSuggestions] = useState<PlaceResult[]>([]);
  const [timeMode, setTimeMode] = useState<'now' | 'departAt' | 'arriveBy'>('now');
  const [timeValue, setTimeValue] = useState(() => formatClockHHMM(realSolar.istSeconds));
  const [locLoading, setLocLoading] = useState(false);

  const openWithDestination = useCallback((p: PlaceResult) => {
    const dest: RouteEndpoint = {
      label: p.name,
      nameTe: p.nameTe,
      lng: p.lng,
      lat: p.lat,
      kind: p.kind,
      stopIndices: p.stopIndices,
    };
    setToEp(dest);
    setToText(p.name);
    setFromEp(null);
    setFromText('');
    setActiveSlot('from');
    setSlotSuggestions([]);
    setEditorOpen(true);
    setMatchesOpen(false);
    setStatusNote('Where are you starting from?');
    window.setTimeout(() => fromInputRef.current?.focus(), 0);
  }, []);

  const isDayUi = lightSolar.nightFactor < 0.45;
  const lightHour = lightSolar.istSeconds / 3600;

  useEffect(() => {
    if (openEditorSignal > 0) {
      setEditorOpen(true);
      setMatchesOpen(false);
    }
  }, [openEditorSignal]);

  // Sync map-picked coordinate into From or To
  useEffect(() => {
    if (!pickedEndpoint || pickedEndpoint.nonce === lastPickedNonceRef.current) return;
    lastPickedNonceRef.current = pickedEndpoint.nonce;
    setEditorOpen(true);
    setMatchesOpen(false);
    if (pickedEndpoint.slot === 'from') {
      setFromEp(pickedEndpoint.endpoint);
      setFromText(pickedEndpoint.endpoint.label);
    } else {
      setToEp(pickedEndpoint.endpoint);
      setToText(pickedEndpoint.endpoint.label);
    }
    setActiveSlot(null);
    setSlotSuggestions([]);
  }, [pickedEndpoint]);

  // Close light picker on outside click or Escape
  useEffect(() => {
    if (!lightOpen) return;
    const onDown = (e: PointerEvent) => {
      if (lightRef.current && !lightRef.current.contains(e.target as Node)) {
        setLightOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightOpen(false);
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [lightOpen]);

  const fetchPlaces = useCallback((q: string, forSlot = false) => {
    if (placeAbortRef.current) placeAbortRef.current.abort();
    const trimmed = q.trim();
    if (!trimmed) {
      if (forSlot) setSlotSuggestions([]);
      else setPlaceMatches([]);
      return;
    }
    const ctrl = new AbortController();
    placeAbortRef.current = ctrl;
    fetch(`/api/places?q=${encodeURIComponent(trimmed)}&limit=${forSlot ? 6 : 4}`, {
      signal: ctrl.signal,
    })
      .then((r) => (r.ok ? r.json() : { results: [] }))
      .then((data) => {
        if (!ctrl.signal.aborted && Array.isArray(data.results)) {
          if (forSlot) setSlotSuggestions(data.results as PlaceResult[]);
          else setPlaceMatches(data.results as PlaceResult[]);
        }
      })
      .catch(() => {
        // ignore abort
      });
  }, []);

  const updateMatches = useCallback(
    (q: string) => {
      const trimmed = q.trim();
      setStatusNote(null);
      if (!trimmed) {
        setPlaceMatches([]);
        setVehicleMatches([]);
        return;
      }
      // 1. Live bus plates / routes (sync, instant)
      const vr = onSearchVehicles(trimmed);
      setVehicleMatches(vr ? vr.matches.slice(0, 3) : []);
      // 2. Places (async English + Telugu)
      if (!/\bto\b|నుండి|నుంచి|->|→/i.test(trimmed)) {
        fetchPlaces(trimmed, false);
      } else {
        setPlaceMatches([]);
      }
    },
    [fetchPlaces, onSearchVehicles]
  );

  const executeRouteSearch = useCallback(
    async (
      from: RouteEndpoint,
      to: RouteEndpoint,
      mode: 'departAt' | 'arriveBy',
      reqSec: number,
      labelQuery: string
    ) => {
      setLoading(true);
      setStatusNote(null);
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
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        setMatchesOpen(false);
        setEditorOpen(false);
        onSetPickMapMode(null);
        onTripLoaded(data, from, to, labelQuery, false);
      } catch (err) {
        setStatusNote(err instanceof Error ? err.message : 'Route search failed.');
        setMatchesOpen(true);
      } finally {
        setLoading(false);
      }
    },
    [onSetPickMapMode, onTripLoaded, realSolar.istDayOfWeek]
  );

  const runAskQuery = useCallback(
    async (raw: string) => {
      const q = raw.trim();
      if (!q) {
        inputRef.current?.focus();
        setMatchesOpen(true);
        return;
      }
      onSavedQueryChange(q);

      // Direct vehicle plate or explicit route code first
      const looksLikeVehicleOrRoute =
        /^(find\s+)?(bus|route)\s+/i.test(q) ||
        (/^[A-Za-z0-9/]{1,14}$/.test(q) && /\d/.test(q) && !/\bto\b/i.test(q));
      const directVeh = onSearchVehicles(q);
      if (directVeh && directVeh.matches.length > 0 && looksLikeVehicleOrRoute) {
        setMatchesOpen(false);
        setStatusNote(null);
        onSelectVehicleMatch(directVeh.matches[0].id);
        return;
      }
      if (looksLikeVehicleOrRoute && directVeh) {
        setStatusNote(
          directVeh.noLiveMatchMessage ||
            `No live bus is reporting "${directVeh.query}" right now.`
        );
        setMatchesOpen(true);
        return;
      }

      setLoading(true);
      setStatusNote(null);
      try {
        const res = await fetch('/api/ask', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: q,
            istSeconds: Math.round(realSolar.istSeconds),
            dayOfWeek: realSolar.istDayOfWeek,
          }),
        });
        const data = (await res.json()) as AskResponse;
        if (!data.ok) {
          // If it looks like a single place name, set it as destination (To) and ask where starting from
          if (!/\bto\b|నుండి|నుంచి|->|→/i.test(q)) {
            if (placeMatches.length > 0) {
              openWithDestination(placeMatches[0]);
              return;
            }
            try {
              const pRes = await fetch(`/api/places?q=${encodeURIComponent(q)}&limit=1`);
              if (pRes.ok) {
                const pData = (await pRes.json()) as { results?: PlaceResult[] };
                if (Array.isArray(pData.results) && pData.results.length > 0) {
                  openWithDestination(pData.results[0]);
                  return;
                }
              }
            } catch {
              // fall through to generic status note
            }
          }
          setStatusNote(
            data.error || 'Try "Hitec City to Charminar" or a bus plate like TS08Z0077.'
          );
          setMatchesOpen(true);
          return;
        }
        if (data.intent?.type === 'vehicle' && data.intent.vehicleQuery) {
          const vr = onSearchVehicles(data.intent.vehicleQuery);
          if (vr && vr.matches.length > 0) {
            setMatchesOpen(false);
            onSelectVehicleMatch(vr.matches[0].id);
          } else {
            setStatusNote(
              vr?.noLiveMatchMessage ||
                `No live bus is reporting "${data.intent.vehicleQuery}" right now.`
            );
            setMatchesOpen(true);
          }
          return;
        }
        if (data.route && data.resolvedFrom && data.resolvedTo) {
          const fromEndpoint: RouteEndpoint = {
            label: data.resolvedFrom.name,
            nameTe: data.resolvedFrom.nameTe,
            lng: data.resolvedFrom.lng,
            lat: data.resolvedFrom.lat,
            kind: data.resolvedFrom.kind,
            stopIndices: data.resolvedFrom.stopIndices,
          };
          const toEndpoint: RouteEndpoint = {
            label: data.resolvedTo.name,
            nameTe: data.resolvedTo.nameTe,
            lng: data.resolvedTo.lng,
            lat: data.resolvedTo.lat,
            kind: data.resolvedTo.kind,
            stopIndices: data.resolvedTo.stopIndices,
          };
          setFromEp(fromEndpoint);
          setFromText(fromEndpoint.label);
          setToEp(toEndpoint);
          setToText(toEndpoint.label);
          setMatchesOpen(false);
          setEditorOpen(false);
          onTripLoaded(data.route, fromEndpoint, toEndpoint, q, Boolean(data.usedGemini));
        } else {
          setStatusNote('Pick a starting place and destination.');
          setEditorOpen(true);
          setMatchesOpen(false);
        }
      } catch {
        setStatusNote('Search failed. Try again or use From / To.');
        setMatchesOpen(true);
      } finally {
        setLoading(false);
      }
    },
    [
      onSavedQueryChange,
      onSearchVehicles,
      onSelectVehicleMatch,
      onTripLoaded,
      openWithDestination,
      placeMatches,
      realSolar.istDayOfWeek,
      realSolar.istSeconds,
    ]
  );

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void runAskQuery(savedQuery);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLFormElement>) => {
    if (e.key === 'Escape') {
      if (editorOpen) {
        setEditorOpen(false);
        onSetPickMapMode(null);
      } else {
        setMatchesOpen(false);
      }
      inputRef.current?.focus();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    if (!matchesOpen) setMatchesOpen(true);
    const form = formRef.current;
    if (!form) return;
    const focusables = Array.from(
      form.querySelectorAll<HTMLElement>('#cinema-query, .matches button:not([hidden])')
    );
    if (focusables.length <= 1) return;
    e.preventDefault();
    const idx = focusables.indexOf(document.activeElement as HTMLElement);
    const next = (idx + (e.key === 'ArrowDown' ? 1 : -1) + focusables.length) % focusables.length;
    focusables[next]?.focus();
  };

  const handleChooseSlotPlace = (place: PlaceResult, slot: 'from' | 'to') => {
    const ep: RouteEndpoint = {
      label: place.name,
      nameTe: place.nameTe,
      lng: place.lng,
      lat: place.lat,
      kind: place.kind,
      stopIndices: place.stopIndices,
    };
    if (slot === 'from') {
      setFromEp(ep);
      setFromText(place.name);
      if (toEp) setStatusNote(null);
    } else {
      setToEp(ep);
      setToText(place.name);
    }
    setActiveSlot(null);
    setSlotSuggestions([]);
  };

  const handleMyLocation = (slot: 'from' | 'to') => {
    if (!navigator.geolocation) {
      setStatusNote('Location is not available in this browser.');
      return;
    }
    setLocLoading(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocLoading(false);
        const ep: RouteEndpoint = {
          label: 'My location',
          lng: pos.coords.longitude,
          lat: pos.coords.latitude,
          kind: 'location',
        };
        if (slot === 'from') {
          setFromEp(ep);
          setFromText('My location');
          const dest = toEpRef.current;
          if (dest) {
            const mode = timeMode === 'arriveBy' ? 'arriveBy' : 'departAt';
            const sec =
              timeMode === 'now'
                ? realSolar.istSeconds
                : timeInputToSec(timeValue) ?? realSolar.istSeconds;
            void executeRouteSearch(ep, dest, mode, sec, `My location to ${dest.label}`);
          }
        } else {
          setToEp(ep);
          setToText('My location');
        }
      },
      () => {
        setLocLoading(false);
        setStatusNote('Could not read your location.');
      },
      { enableHighAccuracy: false, timeout: 8000 }
    );
  };

  const handleEditorRoute = () => {
    if (!fromEp || !toEp) {
      setStatusNote('Choose both a starting place and destination.');
      return;
    }
    const mode = timeMode === 'arriveBy' ? 'arriveBy' : 'departAt';
    const sec = timeMode === 'now' ? realSolar.istSeconds : timeInputToSec(timeValue) ?? realSolar.istSeconds;
    void executeRouteSearch(fromEp, toEp, mode, sec, `${fromEp.label} to ${toEp.label}`);
  };

  const handleSwap = () => {
    const f = fromEp;
    const t = toEp;
    const ft = fromText;
    const tt = toText;
    setFromEp(t);
    setToEp(f);
    setFromText(tt);
    setToText(ft);
  };

  if (!visible) return null;

  const hasQuery = savedQuery.trim().length > 0;
  const filteredQuick = hasQuery
    ? QUICK_EXAMPLES.filter((ex) =>
        savedQuery
          .toLowerCase()
          .trim()
          .split(/[\s,.-]+/)
          .every((tok) => ex.label.toLowerCase().includes(tok))
      )
    : QUICK_EXAMPLES;

  const busMetaText = busFeedRecorded
    ? `Recorded · ${busFeedRecordedAt || 'backup'} (not live)`
    : busFeedDown
      ? 'Feed down'
      : busFeedLoading
        ? 'Loading…'
        : formatAgeShort(busFeedAgeSec);

  const busMetaShortText = busFeedRecorded
    ? 'Recorded'
    : busFeedDown
      ? 'Feed down'
      : busFeedLoading
        ? 'Loading…'
        : busFeedAgeSec !== null && busFeedAgeSec < 60
          ? `Live · ${Math.max(1, Math.round(busFeedAgeSec))}s`
          : busFeedAgeSec !== null
            ? `Live · ${Math.floor(busFeedAgeSec / 60)}m`
            : 'Live';

  const busCountDisplay = counts.busMoving > 0 ? counts.busMoving : counts.bus;

  return (
    <div className="cinema-opening">
      <div className="opening-scrim" aria-hidden="true" />

      {bootMessage && (
        <div className="cinema-boot local-ink" role="status" aria-live="polite">
          {bootMessage}
        </div>
      )}

      {(busFeedDown || busFeedRecorded) && (
        <div className="cinema-alert local-ink" role="status" aria-live="polite">
          {busFeedRecorded
            ? `Live feed down · Recorded ${busFeedRecordedAt || 'backup'} (not live)`
            : 'Live bus feed is down — Metro and MMTS timetables keep running.'}
        </div>
      )}

      <header className="city">
        <div className="local">
          <span lang="te">హైదరాబాద్</span>
          <div className="clock-wrap" ref={lightRef}>
            <button
              type="button"
              className="clock"
              aria-expanded={lightOpen}
              aria-label={`${realSolar.istTimeText} IST. Change map lighting`}
              title="Change map lighting"
              onClick={() => setLightOpen((v) => !v)}
            >
              {isDayUi ? (
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r="5" />
                  <path d="M12 1v2m0 18v2M1 12h2m18 0h2M4.2 4.2l1.5 1.5m12.6 12.6 1.5 1.5m-15.6 0 1.5-1.5M18.3 5.7l1.5-1.5" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M20.8 14.1A9.3 9.3 0 0 1 9.9 3.2a9 9 0 1 0 10.9 10.9Z" />
                </svg>
              )}
              <time>{realSolar.istTimeText}</time> IST
            </button>

            {lightOpen && (
              <div className="light-popover local-ink" role="group" aria-label="Map lighting (vehicles stay live)">
                <div className="light-modes">
                  <button
                    type="button"
                    aria-pressed={lightMode === 'night'}
                    onClick={() => onChangeLightMode('night')}
                  >
                    Night
                  </button>
                  <button
                    type="button"
                    aria-pressed={lightMode === 'live'}
                    onClick={() => onChangeLightMode('live')}
                  >
                    Real time
                  </button>
                  <button
                    type="button"
                    aria-pressed={lightMode === 'day'}
                    onClick={() => onChangeLightMode('day')}
                  >
                    Day
                  </button>
                </div>
                <label className="light-slider-row">
                  <span>Light {hourLabel(lightHour)}</span>
                  <input
                    type="range"
                    min={0}
                    max={23.75}
                    step={0.25}
                    value={lightHour}
                    aria-label="Custom light hour"
                    onChange={(e) => onChangeLightMode('custom', Number(e.target.value))}
                  />
                </label>
              </div>
            )}
          </div>
        </div>
        <h1>Hyderabad</h1>
      </header>

      <form
        ref={formRef}
        role="search"
        className="ask"
        autoComplete="off"
        onSubmit={handleFormSubmit}
        onKeyDown={handleKeyDown}
        onBlur={(e) => {
          if (!formRef.current?.contains(e.relatedTarget as Node | null)) {
            setMatchesOpen(false);
          }
        }}
      >
        <div className="question">
          <label htmlFor="cinema-query" aria-label="Where do you want to go?">
            <svg viewBox="0 0 28 28" aria-hidden="true">
              <circle cx="11.5" cy="11.5" r="8.75" />
              <path d="m18 18 7 7" />
            </svg>
          </label>
          <input
            ref={inputRef}
            id="cinema-query"
            type="text"
            placeholder="Where do you want to go?"
            aria-label="Where do you want to go?"
            aria-controls="cinema-matches"
            enterKeyHint="search"
            value={savedQuery}
            onFocus={() => {
              if (!editorOpen) {
                setMatchesOpen(true);
                updateMatches(savedQuery);
              }
            }}
            onChange={(e) => {
              const v = e.target.value;
              onSavedQueryChange(v);
              setEditorOpen(false);
              setMatchesOpen(true);
              updateMatches(v);
            }}
          />
          <button type="submit" aria-label="Search" disabled={loading}>
            <svg viewBox="0 0 44 28" aria-hidden="true">
              <path d="M2 14h39m-12-12 12 12-12 12" />
            </svg>
          </button>
        </div>

        <div className="matches" id="cinema-matches" hidden={!matchesOpen || editorOpen}>
          {loading && <p role="status">Finding routes…</p>}
          {statusNote && !loading && <p role="status" className="match-status">{statusNote}</p>}

          {filteredQuick.map((ex) => (
            <button
              key={ex.query}
              type="button"
              onClick={() => {
                onSavedQueryChange(ex.query);
                void runAskQuery(ex.query);
              }}
            >
              <span>{ex.label}</span>
              <em>{ex.kind}</em>
            </button>
          ))}

          {vehicleMatches.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => {
                setMatchesOpen(false);
                onSelectVehicleMatch(m.id);
              }}
            >
              <span>{m.routeShort ? `${m.routeShort} · ${m.label}` : m.label}</span>
              <em>Bus</em>
            </button>
          ))}

          {placeMatches.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => openWithDestination(p)}
            >
              <span>
                {p.name}
                {p.nameTe ? ` · ${p.nameTe}` : ''}
              </span>
              <em>{p.kind === 'metro' ? 'Metro' : p.kind === 'mmts' ? 'MMTS' : 'Place'}</em>
            </button>
          ))}

          <button
            type="button"
            className="match-action"
            onClick={() => {
              setEditorOpen(true);
              setMatchesOpen(false);
              setStatusNote(null);
            }}
          >
            <span>From / To, pick on map, or choose time</span>
            <em>More</em>
          </button>
        </div>

        {editorOpen && (
          <div className="cinema-editor local-ink" role="group" aria-label="Trip endpoints and time">
            {statusNote && <p className="editor-note">{statusNote}</p>}
            <div className="editor-row">
              <span className="editor-label">From</span>
              <input
                ref={fromInputRef}
                type="text"
                value={fromText}
                placeholder="Start place"
                onFocus={() => setActiveSlot('from')}
                onChange={(e) => {
                  setFromText(e.target.value);
                  setFromEp(null);
                  setActiveSlot('from');
                  fetchPlaces(e.target.value, true);
                }}
              />
              <button
                type="button"
                className="editor-here"
                onClick={() => handleMyLocation('from')}
                disabled={locLoading}
              >
                {locLoading ? '…' : 'Here'}
              </button>
              <button
                type="button"
                aria-pressed={pickMapMode === 'from'}
                onClick={() => onSetPickMapMode(pickMapMode === 'from' ? null : 'from')}
              >
                Pin
              </button>
            </div>
            {activeSlot === 'from' && slotSuggestions.length > 0 && (
              <div className="editor-suggest">
                {slotSuggestions.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => handleChooseSlotPlace(s, 'from')}
                  >
                    <span>
                      {s.name}
                      {s.nameTe ? ` · ${s.nameTe}` : ''}
                    </span>
                    <em>{s.sub || s.kind}</em>
                  </button>
                ))}
              </div>
            )}

            <div className="editor-row">
              <span className="editor-label">To</span>
              <input
                type="text"
                value={toText}
                placeholder="Destination station, stop, or Telugu"
                onFocus={() => setActiveSlot('to')}
                onChange={(e) => {
                  setToText(e.target.value);
                  setToEp(null);
                  setActiveSlot('to');
                  fetchPlaces(e.target.value, true);
                }}
              />
              <button type="button" onClick={handleSwap}>
                Swap
              </button>
              <button
                type="button"
                aria-pressed={pickMapMode === 'to'}
                onClick={() => onSetPickMapMode(pickMapMode === 'to' ? null : 'to')}
              >
                Pin
              </button>
            </div>
            {activeSlot === 'to' && slotSuggestions.length > 0 && (
              <div className="editor-suggest">
                {slotSuggestions.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => handleChooseSlotPlace(s, 'to')}
                  >
                    <span>
                      {s.name}
                      {s.nameTe ? ` · ${s.nameTe}` : ''}
                    </span>
                    <em>{s.sub || s.kind}</em>
                  </button>
                ))}
              </div>
            )}

            {pickMapMode && (
              <p className="editor-note">
                Tap the map to set {pickMapMode === 'from' ? 'start' : 'destination'}.
              </p>
            )}

            <div className="editor-actions">
              <select
                value={timeMode}
                aria-label="Departure or arrival time mode"
                onChange={(e) => setTimeMode(e.target.value as 'now' | 'departAt' | 'arriveBy')}
              >
                <option value="now">Leave now</option>
                <option value="departAt">Leave at</option>
                <option value="arriveBy">Arrive by</option>
              </select>
              {timeMode !== 'now' && (
                <input
                  type="time"
                  value={timeValue}
                  aria-label="Time"
                  onChange={(e) => setTimeValue(e.target.value)}
                />
              )}
              <button type="button" className="editor-go" onClick={handleEditorRoute} disabled={loading}>
                {loading ? '…' : 'Show route'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditorOpen(false);
                  onSetPickMapMode(null);
                  setStatusNote(null);
                }}
              >
                Close
              </button>
            </div>
          </div>
        )}
      </form>

      <ul className="networks" aria-label="Vehicles in service">
        <li>
          <button
            type="button"
            className={`network-btn${visibility.bus ? '' : ' is-off'}`}
            aria-pressed={visibility.bus}
            onClick={() => onToggleLayer('bus')}
          >
            <div className="network-head">
              <strong>{busCountDisplay.toLocaleString('en-IN')}</strong> Buses
            </div>
            <span className="network-meta">
              <i className="bus-key" aria-hidden="true" />
              <span className="meta-desktop">{busMetaText}</span>
              <span className="meta-phone">{busMetaShortText}</span>
            </span>
          </button>
        </li>
        <li>
          <button
            type="button"
            className={`network-btn${visibility.metro ? '' : ' is-off'}`}
            aria-pressed={visibility.metro}
            onClick={() => onToggleLayer('metro')}
          >
            <div className="network-head">
              <strong>{counts.metro.toLocaleString('en-IN')}</strong> Metro
            </div>
            <span className="network-meta">
              <i className="metro-key" aria-hidden="true" />
              Timetable
            </span>
          </button>
        </li>
        <li>
          <button
            type="button"
            className={`network-btn${visibility.mmts ? '' : ' is-off'}`}
            aria-pressed={visibility.mmts}
            onClick={() => onToggleLayer('mmts')}
          >
            <div className="network-head">
              <strong>{counts.mmts.toLocaleString('en-IN')}</strong> MMTS
            </div>
            <span className="network-meta">
              <i className="mmts-key" aria-hidden="true" />
              2019 timetable
            </span>
          </button>
        </li>
      </ul>
    </div>
  );
};
