import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AskResponse,
  PlaceResult,
  RouteEndpoint,
  RouteOption,
  RouteResponse,
} from '../sim/routingTypes';
import { formatClockHHMM } from '../sim/timeOfDay';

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

interface TripPlannerProps {
  open: boolean;
  onToggleOpen: (open: boolean) => void;
  realIstSeconds: number;
  realDayOfWeek: number;
  pickMapMode: 'from' | 'to' | null;
  onSetPickMapMode: (mode: 'from' | 'to' | null) => void;
  pickedEndpoint: { slot: 'from' | 'to'; endpoint: RouteEndpoint; nonce: number } | null;
  activeRoute: RouteOption | null;
  onSelectRoute: (route: RouteOption | null) => void;
  /** Bus leg ids with a live bus spotted near the boarding stop */
  liveBusLegIds: Set<number>;
  /** Search live buses by route number or registration plate */
  onSearchVehicles: (query: string) => VehicleSearchResult | null;
  onSelectVehicleMatch: (busId: string) => void;
  /** Optional externally-triggered open (e.g. cleared) */
  onRouteResultsChange?: (hasRoute: boolean) => void;
}

function formatDuration(sec: number): string {
  const mins = Math.max(1, Math.round(sec / 60));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h} hr` : `${h} hr ${m} min`;
}

function timeInputToSec(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 3600 + min * 60;
}

export const TripPlanner: React.FC<TripPlannerProps> = ({
  open,
  onToggleOpen,
  realIstSeconds,
  realDayOfWeek,
  pickMapMode,
  onSetPickMapMode,
  pickedEndpoint,
  activeRoute,
  onSelectRoute,
  liveBusLegIds,
  onSearchVehicles,
  onSelectVehicleMatch,
  onRouteResultsChange,
}) => {
  const [askText, setAskText] = useState('');
  const [askLoading, setAskLoading] = useState(false);
  const [askNote, setAskNote] = useState<string | null>(null);
  const [vehicleResult, setVehicleResult] = useState<VehicleSearchResult | null>(null);

  const [fromText, setFromText] = useState('');
  const [toText, setToText] = useState('');
  const [fromEndpoint, setFromEndpoint] = useState<RouteEndpoint | null>(null);
  const [toEndpoint, setToEndpoint] = useState<RouteEndpoint | null>(null);

  const [activeSlot, setActiveSlot] = useState<'from' | 'to' | null>(null);
  const [suggestions, setSuggestions] = useState<PlaceResult[]>([]);
  const [locLoading, setLocLoading] = useState(false);
  const [locError, setLocError] = useState<string | null>(null);

  const [timeMode, setTimeMode] = useState<'now' | 'departAt' | 'arriveBy'>('now');
  const [timeValue, setTimeValue] = useState(() => formatClockHHMM(realIstSeconds));

  const [routeResp, setRouteResp] = useState<RouteResponse | null>(null);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [mobileFormFolded, setMobileFormFolded] = useState(false);
  const [mobileSheetExpanded, setMobileSheetExpanded] = useState(false);

  const suggestAbortRef = useRef<AbortController | null>(null);
  const lastPickedNonceRef = useRef<number>(-1);
  const touchStartYRef = useRef<number | null>(null);

  const hasFoldedResults = Boolean(open && mobileFormFolded && routeResp && routeResp.options.length > 0);
  useEffect(() => {
    onRouteResultsChange?.(hasFoldedResults);
  }, [hasFoldedResults, onRouteResultsChange]);

  // Sync map-picked coordinate into From or To
  useEffect(() => {
    if (!pickedEndpoint || pickedEndpoint.nonce === lastPickedNonceRef.current) return;
    lastPickedNonceRef.current = pickedEndpoint.nonce;
    if (pickedEndpoint.slot === 'from') {
      setFromEndpoint(pickedEndpoint.endpoint);
      setFromText(pickedEndpoint.endpoint.label);
    } else {
      setToEndpoint(pickedEndpoint.endpoint);
      setToText(pickedEndpoint.endpoint.label);
    }
    setActiveSlot(null);
    setSuggestions([]);
  }, [pickedEndpoint]);

  // Autocomplete places from server (English + Telugu)
  const fetchSuggestions = useCallback((query: string) => {
    if (suggestAbortRef.current) suggestAbortRef.current.abort();
    const trimmed = query.trim();
    if (!trimmed) {
      setSuggestions([]);
      return;
    }
    const ctrl = new AbortController();
    suggestAbortRef.current = ctrl;
    fetch(`/api/places?q=${encodeURIComponent(trimmed)}&limit=7`, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : { results: [] }))
      .then((data) => {
        if (!ctrl.signal.aborted && Array.isArray(data.results)) {
          setSuggestions(data.results as PlaceResult[]);
        }
      })
      .catch(() => {
        // ignore abort
      });
  }, []);

  const runRouteSearch = useCallback(
    async (
      from: RouteEndpoint,
      to: RouteEndpoint,
      mode: 'departAt' | 'arriveBy',
      reqSec: number
    ) => {
      setRouteLoading(true);
      setRouteError(null);
      setAskNote(null);
      setVehicleResult(null);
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
          day: String(realDayOfWeek),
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
        setRouteResp(data);
        if (data.options && data.options.length > 0) {
          onSelectRoute(data.options[0]);
          setMobileFormFolded(true);
          setMobileSheetExpanded(false);
        } else {
          onSelectRoute(null);
          setMobileFormFolded(false);
        }
      } catch (err) {
        setRouteError(err instanceof Error ? err.message : 'Route search failed');
        setRouteResp(null);
        onSelectRoute(null);
      } finally {
        setRouteLoading(false);
      }
    },
    [onSelectRoute, realDayOfWeek]
  );

  // Trigger route search whenever both endpoints are chosen
  const handleFindRoutes = useCallback(() => {
    if (!fromEndpoint || !toEndpoint) return;
    const mode = timeMode === 'arriveBy' ? 'arriveBy' : 'departAt';
    const reqSec =
      timeMode === 'now'
        ? realIstSeconds
        : timeInputToSec(timeValue) ?? realIstSeconds;
    void runRouteSearch(fromEndpoint, toEndpoint, mode, reqSec);
  }, [fromEndpoint, toEndpoint, realIstSeconds, runRouteSearch, timeMode, timeValue]);

  const handleChooseSuggestion = (place: PlaceResult, slot: 'from' | 'to') => {
    const ep: RouteEndpoint = {
      label: place.name,
      nameTe: place.nameTe,
      lng: place.lng,
      lat: place.lat,
      kind: place.kind,
      stopIndices: place.stopIndices,
    };
    if (slot === 'from') {
      setFromEndpoint(ep);
      setFromText(place.name);
      if (toEndpoint) {
        const mode = timeMode === 'arriveBy' ? 'arriveBy' : 'departAt';
        const sec = timeMode === 'now' ? realIstSeconds : timeInputToSec(timeValue) ?? realIstSeconds;
        void runRouteSearch(ep, toEndpoint, mode, sec);
      }
    } else {
      setToEndpoint(ep);
      setToText(place.name);
      if (fromEndpoint) {
        const mode = timeMode === 'arriveBy' ? 'arriveBy' : 'departAt';
        const sec = timeMode === 'now' ? realIstSeconds : timeInputToSec(timeValue) ?? realIstSeconds;
        void runRouteSearch(fromEndpoint, ep, mode, sec);
      }
    }
    setActiveSlot(null);
    setSuggestions([]);
  };

  const handleMyLocation = (slot: 'from' | 'to') => {
    if (!navigator.geolocation) {
      setLocError('Location is not available in this browser.');
      return;
    }
    setLocLoading(true);
    setLocError(null);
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
          setFromEndpoint(ep);
          setFromText('My location');
        } else {
          setToEndpoint(ep);
          setToText('My location');
        }
        setActiveSlot(null);
        setSuggestions([]);
      },
      () => {
        setLocLoading(false);
        setLocError('Could not read your location.');
      },
      { enableHighAccuracy: false, timeout: 8000 }
    );
  };

  const handleSwap = () => {
    const f = fromEndpoint;
    const t = toEndpoint;
    const ft = fromText;
    const tt = toText;
    setFromEndpoint(t);
    setToEndpoint(f);
    setFromText(tt);
    setToText(ft);
    if (f && t) {
      const mode = timeMode === 'arriveBy' ? 'arriveBy' : 'departAt';
      const sec = timeMode === 'now' ? realIstSeconds : timeInputToSec(timeValue) ?? realIstSeconds;
      void runRouteSearch(t, f, mode, sec);
    }
  };

  // Unified plain-words trip / vehicle search box
  const handleAskSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = askText.trim();
    if (!q) return;

    // 1. Check direct vehicle plate or route number search first
    const looksLikeVehicleOrRoute =
      /^(find\s+)?(bus|route)\s+/i.test(q) ||
      (/^[A-Za-z0-9/]{1,14}$/.test(q) && /\d/.test(q) && !/\bto\b/i.test(q));
    const directVeh = onSearchVehicles(q);
    if (
      directVeh &&
      (directVeh.matches.length > 0 || directVeh.knownRouteName || looksLikeVehicleOrRoute)
    ) {
      setVehicleResult(
        directVeh.matches.length === 0 && !directVeh.knownRouteName && looksLikeVehicleOrRoute
          ? {
              ...directVeh,
              noLiveMatchMessage: `No live bus is reporting "${directVeh.query}" right now (most TGSRTC buses omit route IDs in the live feed).`,
            }
          : directVeh
      );
      setRouteResp(null);
      setAskNote(null);
      onSelectRoute(null);
      return;
    }

    // 2. Ask server (/api/ask: Gemini when key set, deterministic parser fallback otherwise)
    setAskLoading(true);
    setAskNote(null);
    setRouteError(null);
    setVehicleResult(null);
    try {
      const res = await fetch('/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: q,
          istSeconds: Math.round(realIstSeconds),
          dayOfWeek: realDayOfWeek,
        }),
      });
      const data = (await res.json()) as AskResponse;
      if (!data.ok) {
        setAskNote(data.error || 'Could not understand that request.');
        return;
      }

      if (data.intent?.type === 'vehicle' && data.intent.vehicleQuery) {
        const vr = onSearchVehicles(data.intent.vehicleQuery);
        setVehicleResult(
          vr ?? {
            query: data.intent.vehicleQuery,
            matches: [],
            noLiveMatchMessage: `No live bus is reporting "${data.intent.vehicleQuery}" right now.`,
          }
        );
        return;
      }

      if (data.resolvedFrom) {
        setFromEndpoint({
          label: data.resolvedFrom.name,
          nameTe: data.resolvedFrom.nameTe,
          lng: data.resolvedFrom.lng,
          lat: data.resolvedFrom.lat,
          kind: data.resolvedFrom.kind,
          stopIndices: data.resolvedFrom.stopIndices,
        });
        setFromText(data.resolvedFrom.name);
      }
      if (data.resolvedTo) {
        setToEndpoint({
          label: data.resolvedTo.name,
          nameTe: data.resolvedTo.nameTe,
          lng: data.resolvedTo.lng,
          lat: data.resolvedTo.lat,
          kind: data.resolvedTo.kind,
          stopIndices: data.resolvedTo.stopIndices,
        });
        setToText(data.resolvedTo.name);
      }
      if (data.intent.timeMode && data.intent.timeHHMM) {
        setTimeMode(data.intent.timeMode);
        setTimeValue(data.intent.timeHHMM);
      }
      if (data.route) {
        setRouteResp(data.route);
        if (data.route.options.length > 0) {
          onSelectRoute(data.route.options[0]);
          setMobileFormFolded(true);
          setMobileSheetExpanded(false);
        } else {
          onSelectRoute(null);
          setMobileFormFolded(false);
        }
      }
      if (data.summary) {
        setAskNote(data.summary);
      } else if (!data.route) {
        setAskNote('Pick a starting place and destination below.');
      }
    } catch {
      setAskNote('Search failed. Try the From and To boxes below.');
    } finally {
      setAskLoading(false);
    }
  };

  const handleClearAll = () => {
    setRouteResp(null);
    setRouteError(null);
    setVehicleResult(null);
    setAskNote(null);
    setAskText('');
    setFromEndpoint(null);
    setToEndpoint(null);
    setFromText('');
    setToText('');
    setMobileFormFolded(false);
    setMobileSheetExpanded(false);
    onSetPickMapMode(null);
    onSelectRoute(null);
  };

  if (!open) {
    return (
      <div className="planner-launcher">
        <button
          type="button"
          className="planner-launch-btn"
          onClick={() => onToggleOpen(true)}
          aria-expanded={false}
        >
          Search · Directions
        </button>
        {activeRoute && (
          <button
            type="button"
            className="planner-clear-chip"
            onClick={() => onSelectRoute(null)}
          >
            Clear route
          </button>
        )}
      </div>
    );
  }

  const hasMobileFold = Boolean(mobileFormFolded && routeResp && routeResp.options.length > 0);
  const mobileBarTitle =
    fromEndpoint && toEndpoint
      ? `${fromEndpoint.label} → ${toEndpoint.label}`
      : askText.trim() || 'Route';

  return (
    <section
      className={`planner-panel${hasMobileFold ? ' is-mobile-folded' : ''}${
        hasMobileFold && mobileSheetExpanded ? ' is-sheet-expanded' : ''
      }`}
      aria-label="Trip planner and vehicle search"
    >
      {hasMobileFold && (
        <div className="planner-mobile-bar">
          <span className="planner-mobile-route">{mobileBarTitle}</span>
          <button
            type="button"
            className="planner-mini-btn"
            onClick={() => {
              setMobileFormFolded(false);
              setMobileSheetExpanded(false);
            }}
          >
            Edit
          </button>
          <button
            type="button"
            className="panel-close planner-mobile-close"
            onClick={() => {
              onSetPickMapMode(null);
              onToggleOpen(false);
            }}
            aria-label="Close directions"
          >
            ×
          </button>
        </div>
      )}

      <div className="planner-head">
        <span className="planner-title">Directions &amp; search</span>
        <button
          type="button"
          className="panel-close"
          onClick={() => {
            onSetPickMapMode(null);
            onToggleOpen(false);
          }}
          aria-label="Close directions"
        >
          ×
        </button>
      </div>

      <div className="planner-form-body">
      {/* Unified plain-language + vehicle search box */}
      <form className="planner-ask-form" onSubmit={handleAskSubmit}>
        <input
          type="text"
          className="planner-input"
          placeholder="Hitec City to Charminar before 6, or bus 219"
          value={askText}
          onChange={(e) => setAskText(e.target.value)}
          aria-label="Ask for a route or find a bus"
        />
        <button type="submit" className="planner-submit-btn" disabled={askLoading}>
          {askLoading ? '…' : 'Go'}
        </button>
      </form>

      {/* Vehicle search matches */}
      {vehicleResult && (
        <div className="planner-vehicle-results">
          {vehicleResult.matches.length === 0 ? (
            <div className="planner-note">
              {vehicleResult.noLiveMatchMessage ||
                `No live bus reporting ${vehicleResult.query} right now (most TGSRTC buses omit route IDs in the live feed).`}
            </div>
          ) : (
            vehicleResult.matches.map((m) => (
              <button
                key={m.id}
                type="button"
                className="planner-veh-row"
                onClick={() => {
                  onSelectVehicleMatch(m.id);
                  if (window.innerWidth < 680) onToggleOpen(false);
                }}
              >
                <span className="planner-veh-dot" aria-hidden="true" />
                <span className="planner-veh-main">
                  <strong>{m.routeShort ? `${m.routeShort} · ${m.label}` : m.label}</strong>
                  {m.routeLong && <span className="planner-veh-sub">{m.routeLong}</span>}
                </span>
                <span className="planner-veh-meta">
                  {m.moving ? `${Math.round(m.speedKmh)} km/h` : 'Parked'}
                </span>
              </button>
            ))
          )}
        </div>
      )}

      {/* From / To timetable inputs */}
      <div className="planner-endpoints">
        <div className="planner-field-wrap">
          <div className="planner-field-row">
            <span className="planner-label">From</span>
            <input
              type="text"
              className="planner-input"
              placeholder="Station, stop, area, Telugu…"
              value={fromText}
              onFocus={() => setActiveSlot('from')}
              onChange={(e) => {
                setFromText(e.target.value);
                setFromEndpoint(null);
                setActiveSlot('from');
                fetchSuggestions(e.target.value);
              }}
            />
            <button
              type="button"
              className="planner-mini-btn"
              onClick={() => handleMyLocation('from')}
              title="Use my location"
            >
              {locLoading ? '…' : 'Here'}
            </button>
            <button
              type="button"
              className={`planner-mini-btn${pickMapMode === 'from' ? ' is-active' : ''}`}
              onClick={() => onSetPickMapMode(pickMapMode === 'from' ? null : 'from')}
              title="Pick start point on map"
            >
              Pin
            </button>
          </div>
          {activeSlot === 'from' && suggestions.length > 0 && (
            <div className="planner-suggest" role="listbox">
              {suggestions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="planner-suggest-item"
                  onClick={() => handleChooseSuggestion(s, 'from')}
                >
                  <span>
                    {s.name}
                    {s.nameTe && <span className="planner-te" lang="te"> · {s.nameTe}</span>}
                  </span>
                  <span className="planner-suggest-kind">{s.sub || s.kind}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="planner-field-wrap">
          <div className="planner-field-row">
            <span className="planner-label">To</span>
            <input
              type="text"
              className="planner-input"
              placeholder="Charminar, చార్మినార్, MGBS…"
              value={toText}
              onFocus={() => setActiveSlot('to')}
              onChange={(e) => {
                setToText(e.target.value);
                setToEndpoint(null);
                setActiveSlot('to');
                fetchSuggestions(e.target.value);
              }}
            />
            <button
              type="button"
              className="planner-mini-btn"
              onClick={handleSwap}
              title="Swap start and destination"
            >
              Swap
            </button>
            <button
              type="button"
              className={`planner-mini-btn${pickMapMode === 'to' ? ' is-active' : ''}`}
              onClick={() => onSetPickMapMode(pickMapMode === 'to' ? null : 'to')}
              title="Pick destination on map"
            >
              Pin
            </button>
          </div>
          {activeSlot === 'to' && suggestions.length > 0 && (
            <div className="planner-suggest" role="listbox">
              {suggestions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="planner-suggest-item"
                  onClick={() => handleChooseSuggestion(s, 'to')}
                >
                  <span>
                    {s.name}
                    {s.nameTe && <span className="planner-te" lang="te"> · {s.nameTe}</span>}
                  </span>
                  <span className="planner-suggest-kind">{s.sub || s.kind}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {pickMapMode && (
          <div className="planner-note">
            Click anywhere on the map to set {pickMapMode === 'from' ? 'start' : 'destination'}.
          </div>
        )}
        {locError && <div className="planner-note">{locError}</div>}

        <div className="planner-time-row">
          <select
            className="planner-select"
            value={timeMode}
            onChange={(e) => setTimeMode(e.target.value as 'now' | 'departAt' | 'arriveBy')}
            aria-label="Time preference"
          >
            <option value="now">Leave now</option>
            <option value="departAt">Leave at</option>
            <option value="arriveBy">Arrive by</option>
          </select>
          {timeMode !== 'now' && (
            <input
              type="time"
              className="planner-time-input"
              value={timeValue}
              onChange={(e) => setTimeValue(e.target.value)}
            />
          )}
          <button
            type="button"
            className="planner-submit-btn"
            disabled={!fromEndpoint || !toEndpoint || routeLoading}
            onClick={handleFindRoutes}
          >
            {routeLoading ? '…' : 'Route'}
          </button>
          {(routeResp || activeRoute || vehicleResult) && (
            <button type="button" className="planner-mini-btn" onClick={handleClearAll}>
              Clear
            </button>
          )}
        </div>
      </div>

      {askNote && <div className="planner-note">{askNote}</div>}
      {routeError && <div className="planner-note planner-error">{routeError}</div>}

      {routeResp?.samePlace && (
        <div className="planner-note">{routeResp.message || 'Same place selected.'}</div>
      )}
      {routeResp?.noServiceAtRequestedTime && (
        <div className="planner-note planner-warn">
          No services run at this hour.
          {routeResp.nextDepartureText ? ` Next departure: ${routeResp.nextDepartureText} IST.` : ''}
        </div>
      )}
      </div>

      {/* Up to 4 distinct Pareto-optimal route options */}
      {routeResp && routeResp.options.length > 0 && (
        <div className="planner-results-sheet">
          <button
            type="button"
            className="planner-sheet-handle"
            aria-expanded={mobileSheetExpanded}
            onClick={() => setMobileSheetExpanded((v) => !v)}
            onTouchStart={(e) => {
              touchStartYRef.current = e.touches[0]?.clientY ?? null;
            }}
            onTouchEnd={(e) => {
              const startY = touchStartYRef.current;
              touchStartYRef.current = null;
              const endY = e.changedTouches[0]?.clientY;
              if (startY === null || endY === undefined) return;
              const dy = endY - startY;
              if (dy < -24) setMobileSheetExpanded(true);
              else if (dy > 24) setMobileSheetExpanded(false);
            }}
          >
            <span className="planner-sheet-grip" aria-hidden="true" />
            <span className="planner-sheet-label">
              {mobileSheetExpanded
                ? 'Hide details · Map view'
                : `Details · ${routeResp.options.length} ${routeResp.options.length === 1 ? 'option' : 'options'}`}
            </span>
          </button>

          {routeResp.options.length > 1 && (
            <div className="planner-mobile-tabs" role="tablist" aria-label="Route choices">
              {routeResp.options.map((opt) => {
                const isSelected = activeRoute?.id === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`planner-mobile-tab${isSelected ? ' is-selected' : ''}`}
                    onClick={() => onSelectRoute(opt)}
                  >
                    {opt.tag} · {formatDuration(opt.totalDurationSec)}
                  </button>
                );
              })}
            </div>
          )}

          <div className="planner-options">
          {routeResp.options.map((opt) => {
            const isSelected = activeRoute?.id === opt.id;
            return (
              <div key={opt.id} className={`route-card${isSelected ? ' is-selected' : ''}`}>
                <button
                  type="button"
                  className="route-card-btn"
                  onClick={() => onSelectRoute(opt)}
                >
                  <div className="route-card-top">
                    <span className="route-times">
                      {opt.depText} – {opt.arrText}
                    </span>
                    <span className="route-dur">{formatDuration(opt.totalDurationSec)}</span>
                  </div>
                  <div className="route-card-meta">
                    <span className="route-tag">{opt.tag}</span>
                    <span>
                      {opt.transfers === 0
                        ? 'Direct'
                        : `${opt.transfers} ${opt.transfers === 1 ? 'change' : 'changes'}`}
                    </span>
                    <span>{Math.round(opt.walkMeters)} m walk</span>
                    {typeof opt.fareInr === 'number' && <span>₹{opt.fareInr}</span>}
                    {opt.fareInr === undefined && typeof opt.metroFareInr === 'number' && (
                      <span>Metro ₹{opt.metroFareInr}</span>
                    )}
                  </div>
                  <div className="route-badges">
                    {opt.legs
                      .filter((l) => l.mode !== 'walk')
                      .map((l, idx) => (
                        <span
                          key={idx}
                          className="route-badge"
                          style={{ borderColor: l.lineColor }}
                        >
                          <span
                            className="route-badge-dot"
                            style={{ backgroundColor: l.lineColor }}
                            aria-hidden="true"
                          />
                          {l.routeName || l.mode.toUpperCase()}
                        </span>
                      ))}
                  </div>
                  {opt.usesMmts2019 && (
                    <div className="route-honesty-warn">Uses 2019 MMTS timetable</div>
                  )}
                </button>

                {isSelected && (
                  <div className="route-legs">
                    {opt.legs.map((leg, i) => {
                      const hasLiveBus = leg.mode === 'bus' && liveBusLegIds.has(i);
                      return (
                        <div key={i} className="route-leg">
                          <span
                            className={`route-leg-line${leg.mode === 'walk' ? ' is-walk' : ''}`}
                            style={{ backgroundColor: leg.mode === 'walk' ? undefined : leg.lineColor }}
                            aria-hidden="true"
                          />
                          <div className="route-leg-body">
                            <div className="route-leg-title">
                              {leg.mode === 'walk'
                                ? `Walk ${Math.round(leg.distanceM)} m (${formatDuration(leg.durationSec)})`
                                : `${leg.routeName || leg.mode.toUpperCase()}${leg.headsign ? ` · ${leg.headsign}` : ''}`}
                            </div>
                            <div className="route-leg-sub">
                              {leg.from.name} → {leg.to.name}
                              {leg.mode !== 'walk' && (
                                <>
                                  {' · '}
                                  {formatClockHHMM(leg.depSec)}–{formatClockHHMM(leg.arrSec)}
                                </>
                              )}
                            </div>
                            {leg.mode !== 'walk' && (
                              <div className="route-leg-src">
                                {leg.mode === 'mmts'
                                  ? '2019 timetable'
                                  : leg.mode === 'metro'
                                    ? `Timetable${leg.fareInr ? ` · ₹${leg.fareInr}` : ''}`
                                    : hasLiveBus
                                      ? 'Live bus nearby'
                                      : 'Timetable'}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
          </div>
        </div>
      )}
    </section>
  );
};
