import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Map as MaplibreMap } from 'maplibre-gl';
import type { RouteEndpoint, RouteLeg, RouteOption, RouteResponse } from '../sim/routingTypes';
import { formatClockHHMM } from '../sim/timeOfDay';

interface TripStep {
  key: string;
  role: 'origin' | 'transfer' | 'finish';
  lng: number;
  lat: number;
  topLine?: string;
  heading?: string;
  modeColor?: string;
  modeClass?: 'blue' | 'red' | 'green' | 'bus' | 'mmts' | 'walk';
  depTime?: string;
  routeLabel?: string;
  subLine?: string;
  honestyLine?: string;
  nameTe?: string;
  ariaText: string;
}

interface CinemaTripProps {
  map: MaplibreMap | null;
  tripResp: RouteResponse;
  activeRoute: RouteOption | null;
  liveBusLegIds: Set<number>;
  onSelectRoute: (route: RouteOption) => void;
  onBack: () => void;
  onEdit: () => void;
  onSwap: () => void;
  onClear: () => void;
  onChangeTime: (mode: 'departAt' | 'arriveBy', sec: number) => void;
  isNight: boolean;
  from: RouteEndpoint;
  to: RouteEndpoint;
  usedGemini?: boolean;
}

const OCTANTS = [
  { name: 'E', angle: 0, dx: 12, dy: -50 },
  { name: 'NE', angle: -45, dx: 12, dy: -88 },
  { name: 'N', angle: -90, dx: -50, dy: -100 },
  { name: 'NW', angle: -135, dx: -112, dy: -88 },
  { name: 'W', angle: 180, dx: -112, dy: -50 },
  { name: 'SW', angle: 135, dx: -112, dy: 10 },
  { name: 'S', angle: 90, dx: -50, dy: 12 },
  { name: 'SE', angle: 45, dx: 12, dy: 10 },
] as const;

type Rect = { left: number; top: number; right: number; bottom: number };

function rectsOverlap(a: Rect, b: Rect, pad = 6): boolean {
  return !(
    a.right + pad < b.left ||
    a.left - pad > b.right ||
    a.bottom + pad < b.top ||
    a.top - pad > b.bottom
  );
}

function modeToClass(leg: RouteLeg): TripStep['modeClass'] {
  if (leg.mode === 'metro') {
    const c = leg.lineColor.toLowerCase();
    if (c.includes('e31e24') || c.includes('ff6066') || c.includes('d63846') || leg.routeId === 'red') return 'red';
    if (c.includes('1f9a48') || c.includes('21cf78') || c.includes('1e8f48') || leg.routeId === 'green') return 'green';
    return 'blue';
  }
  if (leg.mode === 'mmts') return 'mmts';
  if (leg.mode === 'bus') return 'bus';
  return 'walk';
}

function routeShortLabel(leg: RouteLeg): string {
  if (leg.mode === 'bus') return leg.routeName ? `Bus ${leg.routeName}` : 'Bus';
  if (leg.mode === 'mmts') return leg.routeName || 'MMTS';
  return leg.routeName || 'Metro';
}

function buildSteps(
  route: RouteOption,
  from: RouteEndpoint,
  to: RouteEndpoint,
  liveBusLegIds: Set<number>
): TripStep[] {
  const legs = route.legs;
  if (legs.length === 0) return [];

  const steps: TripStep[] = [];
  const firstTransitIdx = legs.findIndex((l) => l.mode !== 'walk');

  // Walk-only trip
  if (firstTransitIdx < 0) {
    const totalWalk = legs.reduce((s, l) => s + l.distanceM, 0);
    steps.push({
      key: 'walk-origin',
      role: 'origin',
      lng: legs[0].from.lng,
      lat: legs[0].from.lat,
      depTime: formatClockHHMM(route.depSec),
      routeLabel: `Walk ${Math.round(totalWalk)} m`,
      modeClass: 'walk',
      ariaText: `${formatClockHHMM(route.depSec)} walk ${Math.round(totalWalk)} metres from ${from.label}`,
    });
    steps.push({
      key: 'walk-finish',
      role: 'finish',
      lng: legs[legs.length - 1].to.lng,
      lat: legs[legs.length - 1].to.lat,
      depTime: formatClockHHMM(route.arrSec),
      heading: to.label,
      nameTe: to.nameTe,
      ariaText: `${formatClockHHMM(route.arrSec)} arrive at ${to.label}`,
    });
    return steps;
  }

  let pendingWalkM = 0;
  let pendingWalkStartSec: number | null = null;
  let lastTransitLeg: RouteLeg | null = null;

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    if (leg.mode === 'walk') {
      if (pendingWalkStartSec === null) pendingWalkStartSec = leg.depSec;
      pendingWalkM += leg.distanceM;
      continue;
    }

    const mc = modeToClass(leg);
    const rLabel = routeShortLabel(leg);
    const isLiveNearby = leg.mode === 'bus' && liveBusLegIds.has(i);
    const honesty =
      leg.mode === 'mmts'
        ? '2019 timetable'
        : isLiveNearby
          ? 'Live nearby'
          : undefined;
    const sub = leg.headsign
      ? `${leg.mode === 'metro' ? 'Towards' : 'To'} ${leg.headsign}`
      : `${leg.from.name} → ${leg.to.name}`;

    if (lastTransitLeg === null) {
      // Origin step (merge leading access walk)
      const topLine =
        pendingWalkM >= 25 && pendingWalkStartSec !== null
          ? `${formatClockHHMM(pendingWalkStartSec)} · Walk ${Math.round(pendingWalkM)} m to ${leg.mode === 'bus' ? 'bus' : leg.mode === 'metro' ? 'Metro' : 'MMTS'}`
          : undefined;
      steps.push({
        key: `origin-${i}`,
        role: 'origin',
        lng: leg.from.lng,
        lat: leg.from.lat,
        topLine,
        depTime: formatClockHHMM(leg.depSec),
        routeLabel: rLabel,
        modeClass: mc,
        subLine: sub,
        honestyLine: honesty,
        ariaText: `${topLine ? `${topLine}. ` : ''}${formatClockHHMM(leg.depSec)} ${rLabel} ${sub} from ${leg.from.name}`,
      });
    } else {
      // Transfer step
      const topLine =
        pendingWalkM >= 25 ? `Walk ${Math.round(pendingWalkM)} m` : undefined;
      steps.push({
        key: `tx-${i}`,
        role: 'transfer',
        lng: leg.from.lng,
        lat: leg.from.lat,
        heading: leg.from.name,
        topLine,
        depTime: formatClockHHMM(leg.depSec),
        routeLabel: rLabel,
        modeClass: mc,
        subLine: sub,
        honestyLine: honesty,
        ariaText: `${leg.from.name}. ${topLine ? `${topLine}. ` : ''}${formatClockHHMM(leg.depSec)} ${rLabel} ${sub}`,
      });
    }

    lastTransitLeg = leg;
    pendingWalkM = 0;
    pendingWalkStartSec = null;
  }

  // Final arrival step (merge trailing egress walk)
  if (lastTransitLeg) {
    const destLng = pendingWalkM >= 25 ? legs[legs.length - 1].to.lng : lastTransitLeg.to.lng;
    const destLat = pendingWalkM >= 25 ? legs[legs.length - 1].to.lat : lastTransitLeg.to.lat;
    const topLine =
      pendingWalkM >= 25
        ? `${formatClockHHMM(lastTransitLeg.arrSec)} · Walk ${Math.round(pendingWalkM)} m`
        : undefined;
    steps.push({
      key: 'finish',
      role: 'finish',
      lng: destLng,
      lat: destLat,
      topLine,
      depTime: formatClockHHMM(route.arrSec),
      heading: to.label,
      nameTe: to.nameTe,
      ariaText: `${topLine ? `${topLine}. ` : ''}${formatClockHHMM(route.arrSec)} arrive at ${to.label}`,
    });
  }

  return steps;
}

function renderDuration(sec: number): React.ReactNode {
  const mins = Math.max(1, Math.round(sec / 60));
  if (mins < 60) {
    return (
      <>
        {mins} <small>min</small>
      </>
    );
  }
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (m === 0) {
    return (
      <>
        {h} <small>h</small>
      </>
    );
  }
  return (
    <>
      {h} <small>h</small> {m} <small>min</small>
    </>
  );
}

function describeTravelMode(opt: RouteOption): string {
  const hasMetro = opt.legs.some((l) => l.mode === 'metro');
  const hasMmts = opt.legs.some((l) => l.mode === 'mmts');
  const hasBus = opt.legs.some((l) => l.mode === 'bus');
  if (hasMetro && hasMmts && hasBus) return 'Metro + MMTS + bus';
  if (hasMetro && hasMmts) return 'Metro + MMTS';
  if (hasMetro && hasBus) return 'Metro + bus';
  if (hasMmts && hasBus) return 'MMTS + bus';
  if (hasMetro) return 'Metro only';
  if (hasMmts) return 'MMTS only';
  if (hasBus) return 'Bus only';
  return 'Walk';
}

function formatWalkDist(meters: number): string {
  const m = Math.round(meters);
  if (m >= 1000) return `${(m / 1000).toFixed(1)} km walk`;
  return `${m} m walk`;
}

function timeInputToSec(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 3600 + min * 60;
}

export const CinemaTrip: React.FC<CinemaTripProps> = ({
  map,
  tripResp,
  activeRoute,
  liveBusLegIds,
  onSelectRoute,
  onBack,
  onEdit,
  onSwap,
  onClear,
  onChangeTime,
  from,
  to,
  usedGemini = false,
}) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const titleRef = useRef<HTMLElement | null>(null);
  const choicesRef = useRef<HTMLDivElement | null>(null);
  const stopElsRef = useRef<Array<HTMLLIElement | null>>([]);
  const labelElsRef = useRef<Array<HTMLDivElement | null>>([]);
  const lastOctantRef = useRef<Record<string, number>>({});

  const [timeOpen, setTimeOpen] = useState(false);
  const [timeMode, setTimeMode] = useState<'departAt' | 'arriveBy'>(tripResp.timeMode);
  const [timeVal, setTimeVal] = useState(() => formatClockHHMM(tripResp.requestedSec));

  useEffect(() => {
    setTimeMode(tripResp.timeMode);
    setTimeVal(formatClockHHMM(tripResp.requestedSec));
  }, [tripResp.requestedSec, tripResp.timeMode]);

  // Escape goes back to opening view
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (timeOpen) setTimeOpen(false);
        else onBack();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack, timeOpen]);

  const steps = useMemo(
    () => (activeRoute ? buildSteps(activeRoute, from, to, liveBusLegIds) : []),
    [activeRoute, from, liveBusLegIds, to]
  );

  // Direct DOM projection on map render — zero React re-renders per frame (60 FPS)
  useEffect(() => {
    if (!map || steps.length === 0) return;

    lastOctantRef.current = {};

    const updateLayout = () => {
      const root = rootRef.current;
      if (!root) return;
      const vw = root.clientWidth || window.innerWidth;
      const vh = root.clientHeight || window.innerHeight;
      const isPhone = vw <= 760;

      // Gather forbidden rectangles for collision checks
      const forbidden: Rect[] = [];
      const addElRect = (el: Element | null) => {
        if (!el) return;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          forbidden.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
        }
      };
      addElRect(backRef.current);
      addElRect(titleRef.current);
      addElRect(choicesRef.current);
      addElRect(document.querySelector('.cinema-footer'));
      addElRect(document.querySelector('.maplibregl-ctrl-top-right'));

      // Project all stops
      const pts = steps.map((s) => map.project([s.lng, s.lat]));
      let crowded = false;

      // Reserve marker circles so no label ever sits on top of a stop/destination dot
      for (let i = 0; i < pts.length; i++) {
        const el = stopElsRef.current[i];
        if (el) {
          el.style.setProperty('--x', `${pts[i].x.toFixed(1)}px`);
          el.style.setProperty('--y', `${pts[i].y.toFixed(1)}px`);
        }
        const padR = steps[i].role === 'finish' ? 22 : 16;
        forbidden.push({
          left: pts[i].x - padR,
          top: pts[i].y - padR,
          right: pts[i].x + padR,
          bottom: pts[i].y + padR,
        });
        for (let j = i + 1; j < pts.length; j++) {
          const dist = Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y);
          if (dist < (isPhone ? 24 : 30)) {
            crowded = true;
          }
        }
      }

      const margin = isPhone ? 12 : 18;
      const placedLabels: Rect[] = [];

      if (!crowded) {
        for (let i = 0; i < steps.length; i++) {
          const st = steps[i];
          const lbl = labelElsRef.current[i];
          const stopEl = stopElsRef.current[i];
          if (!lbl || !stopEl) continue;

          const lw = Math.max(90, lbl.offsetWidth || 160);
          const lh = Math.max(36, lbl.offsetHeight || 64);
          const px = pts[i].x;
          const py = pts[i].y;

          const defaultLengths =
            isPhone && st.role === 'transfer'
              ? [48, 74]
              : isPhone
                ? [38, 64]
                : st.role === 'finish'
                  ? [54, 88, 122]
                  : [68, 118];
          // Preferred octant order
          const preferred =
            st.role === 'origin'
              ? isPhone ? [2, 1, 0, 3, 4, 5, 6, 7] : [4, 3, 5, 2, 1, 0, 6, 7]
              : st.role === 'finish'
                ? isPhone ? [6, 5, 7, 0, 4, 1, 3, 2] : [0, 7, 1, 6, 5, 4, 3, 2]
                : isPhone ? [1, 2, 0, 3, 4, 5, 6, 7] : [1, 0, 2, 7, 3, 4, 5, 6];

          // Hysteresis: try previous winning octant first if collision-free
          const prevIdx = lastOctantRef.current[st.key];
          const order =
            prevIdx !== undefined
              ? [prevIdx, ...preferred.filter((idx) => idx !== prevIdx)]
              : preferred;

          let bestChoice: { octIdx: number; len: number; rect: Rect } | null = null;

          for (const len of defaultLengths) {
            for (const octIdx of order) {
              const oct = OCTANTS[octIdx];
              const rad = (oct.angle * Math.PI) / 180;
              const anchorX = px + Math.cos(rad) * len;
              const anchorY = py + Math.sin(rad) * len;
              const left =
                oct.dx < -90
                  ? anchorX - lw - 6
                  : oct.dx < 0
                    ? anchorX - lw * 0.5
                    : anchorX + 6;
              const top =
                oct.dy < -80
                  ? anchorY - lh - 4
                  : oct.dy < 0
                    ? anchorY - lh * 0.5
                    : anchorY + 4;
              const rect: Rect = { left, top, right: left + lw, bottom: top + lh };

              // Inside viewport margins?
              if (
                rect.left < margin ||
                rect.top < margin ||
                rect.right > vw - margin ||
                rect.bottom > vh - margin
              ) {
                continue;
              }
              // Clear of forbidden UI?
              if (forbidden.some((f) => rectsOverlap(rect, f, 8))) continue;
              // Clear of already-placed step labels?
              if (placedLabels.some((p) => rectsOverlap(rect, p, 8))) continue;

              bestChoice = { octIdx, len, rect };
              break;
            }
            if (bestChoice) break;
          }

          if (!bestChoice) {
            crowded = true;
            break;
          }

          lastOctantRef.current[st.key] = bestChoice.octIdx;
          placedLabels.push(bestChoice.rect);
          const oct = OCTANTS[bestChoice.octIdx];
          stopEl.style.setProperty('--angle', `${oct.angle}deg`);
          stopEl.style.setProperty('--length', `${bestChoice.len}px`);
          stopEl.style.setProperty('--dx', oct.dx < -90 ? 'calc(-100% - 6px)' : oct.dx < 0 ? '-50%' : '6px');
          stopEl.style.setProperty('--dy', oct.dy < -80 ? 'calc(-100% - 4px)' : oct.dy < 0 ? '-50%' : '4px');
        }
      }

      root.setAttribute('data-crowded', crowded ? 'true' : 'false');
    };

    updateLayout();
    map.on('render', updateLayout);
    window.addEventListener('resize', updateLayout);
    return () => {
      map.off('render', updateLayout);
      window.removeEventListener('resize', updateLayout);
    };
  }, [map, steps]);

  const metaLabel = activeRoute?.usesMmts2019 ? '2019 MMTS timetable · IST' : 'Timetable · IST';

  return (
    <div ref={rootRef} className="cinema-trip" data-crowded="false">
      <div className="trip-scrim" aria-hidden="true" />

      <button ref={backRef} type="button" className="cinema-back" onClick={onBack}>
        <svg viewBox="0 0 32 24" aria-hidden="true">
          <path d="M30 12H2l10-10M2 12l10 10" />
        </svg>
        Hyderabad
      </button>

      <div className="trip-top-stack">
      <header ref={titleRef} className="journey-title local-ink">
        <h1>
          <span>{from.label}</span>
          <svg viewBox="0 0 44 28" role="img" aria-label="to">
            <path d="M2 14h39m-12-12 12 12-12 12" />
          </svg>
          <span>{to.label}</span>
        </h1>
        <p className="journey-meta">{metaLabel}</p>
        {usedGemini && <p className="journey-gemini">Understood by Gemini 4</p>}
        <div className="journey-actions">
          <button type="button" onClick={onEdit}>
            Edit
          </button>
          <button type="button" onClick={onSwap}>
            Swap
          </button>
          <button type="button" aria-expanded={timeOpen} onClick={() => setTimeOpen((v) => !v)}>
            {tripResp.timeMode === 'arriveBy'
              ? `By ${formatClockHHMM(tripResp.requestedSec)}`
              : `At ${formatClockHHMM(tripResp.requestedSec)}`}
          </button>
          <button type="button" onClick={onClear}>
            Clear
          </button>
        </div>

        {timeOpen && (
          <div className="journey-time-pop local-ink" role="group" aria-label="Change trip time">
            <select
              value={timeMode}
              onChange={(e) => setTimeMode(e.target.value as 'departAt' | 'arriveBy')}
              aria-label="Time mode"
            >
              <option value="departAt">Leave at</option>
              <option value="arriveBy">Arrive by</option>
            </select>
            <input
              type="time"
              value={timeVal}
              aria-label="Trip time"
              onChange={(e) => setTimeVal(e.target.value)}
            />
            <button
              type="button"
              className="time-apply"
              onClick={() => {
                const sec = timeInputToSec(timeVal) ?? tripResp.requestedSec;
                onChangeTime(timeMode, sec);
                setTimeOpen(false);
              }}
            >
              Update
            </button>
          </div>
        )}
      </header>

      {(tripResp.samePlace || tripResp.options.length === 0 || tripResp.noServiceAtRequestedTime) && (
        <div className="trip-notice local-ink" role="status" aria-live="polite">
          {tripResp.samePlace
            ? tripResp.message || 'Origin and destination are the same place.'
            : tripResp.noServiceAtRequestedTime
              ? `No services run at this hour.${tripResp.nextDepartureText ? ` Next option leaves at ${tripResp.nextDepartureText} IST.` : ''}`
              : tripResp.message || 'No transit route found between these points.'}
        </div>
      )}

      {tripResp.options.length > 0 && (
        <div
          ref={choicesRef}
          className="choices local-ink"
          role="group"
          aria-label="Trip options"
          data-count={tripResp.options.length}
          style={{ gridTemplateColumns: `repeat(${tripResp.options.length}, minmax(0, 1fr))` }}
        >
          {tripResp.options.map((opt) => {
            const isSelected = activeRoute?.id === opt.id;
            const modeLabel = describeTravelMode(opt);
            const showModeLine = opt.tag.trim().toLowerCase() !== modeLabel.toLowerCase();
            const showChangeLine =
              modeLabel !== 'Walk' &&
              !(opt.transfers === 0 && opt.tag.trim().toLowerCase() === 'direct');
            const changeLabel =
              opt.transfers === 0
                ? 'Direct'
                : opt.transfers === 1
                  ? '1 change'
                  : `${opt.transfers} changes`;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={isSelected}
                onClick={() => onSelectRoute(opt)}
              >
                <strong>{renderDuration(opt.totalDurationSec)}</strong>
                <b>{opt.tag}</b>
                {showModeLine && <span className="choice-mode">{modeLabel}</span>}
                {showChangeLine && <span>{changeLabel}</span>}
                <span>{formatWalkDist(opt.walkMeters)}</span>
                {typeof opt.fareInr === 'number' && <span>Metro ₹{opt.fareInr}</span>}
                {opt.fareInr === undefined && typeof opt.metroFareInr === 'number' && (
                  <span>Metro ₹{opt.metroFareInr}</span>
                )}
                {opt.usesMmts2019 && <span>2019 MMTS</span>}
              </button>
            );
          })}
        </div>
      )}
      </div>

      {activeRoute && (
        <ol className="trip-steps" aria-live="polite" aria-label="Journey steps in travel order">
          {steps.map((st, idx) => (
            <li
              key={st.key}
              ref={(el) => {
                stopElsRef.current[idx] = el;
              }}
              className={`stop ${st.role}`}
              aria-label={st.ariaText}
            >
              <div
                ref={(el) => {
                  labelElsRef.current[idx] = el;
                }}
                className="label local-ink"
              >
                {st.topLine && <p className="step-top">{st.topLine}</p>}
                {st.role === 'transfer' && st.heading && <h2>{st.heading}</h2>}
                {st.role === 'finish' ? (
                  <>
                    <h2>
                      {st.depTime} <b>{st.heading}</b>
                    </h2>
                    {st.nameTe && <p lang="te">{st.nameTe}</p>}
                  </>
                ) : (
                  <>
                    <p className={`step-route ${st.modeClass || ''}`}>
                      {st.depTime} <b>{st.routeLabel}</b>
                    </p>
                    {st.subLine && <p className="step-sub">{st.subLine}</p>}
                    {st.honestyLine && <p className="step-honest">{st.honestyLine}</p>}
                  </>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
};
