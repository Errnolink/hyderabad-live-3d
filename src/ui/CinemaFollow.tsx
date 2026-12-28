import React, { useEffect, useRef } from 'react';
import type { Map as MaplibreMap } from 'maplibre-gl';
import type { StationDeparture, StationInfo, VehicleDetails } from '../sim/types';

interface CinemaFollowProps {
  map: MaplibreMap | null;
  vehicle: VehicleDetails | null;
  station: { info: StationInfo; departures: StationDeparture[] } | null;
  following: boolean;
  onClose: () => void;
  onResumeFollow: () => void;
  isNight: boolean;
}

function resolveLineColor(
  kind: 'metro' | 'mmts' | 'bus',
  rawColor: string | undefined,
  lineId: string | undefined,
  isNight: boolean
): string {
  if (kind === 'bus') return isNight ? '#FFD254' : '#AB3407';
  if (kind === 'mmts') return isNight ? '#D5E0E3' : '#1E3140';
  const c = (rawColor || '').toLowerCase();
  if (lineId === 'red' || c.includes('e31e24') || c.includes('ff6066')) return isNight ? '#FF6066' : '#D63846';
  if (lineId === 'green' || c.includes('1f9a48') || c.includes('21cf78')) return isNight ? '#21CF78' : '#1E8F48';
  return isNight ? '#4DBDFF' : '#1F85DE';
}

function formatAgeLabel(vehicle: VehicleDetails): string {
  if (vehicle.source === 'recorded-gps') return vehicle.sourceText;
  if (vehicle.source === 'metro-timetable') return 'HMR timetable';
  if (vehicle.source === 'mmts-2019') return '2019 MMTS timetable';
  const age = vehicle.reportAgeSec ?? 0;
  const ageText = age < 60 ? `${Math.max(1, Math.round(age))} s ago` : `${Math.floor(age / 60)} min ago`;
  return `Live GPS · ${ageText}${vehicle.stale && vehicle.sourceText.includes('feed down') ? ' (feed down)' : ''}`;
}

export const CinemaFollow: React.FC<CinemaFollowProps> = ({
  map,
  vehicle,
  station,
  following,
  onClose,
  onResumeFollow,
  isNight,
}) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrimRef = useRef<HTMLDivElement | null>(null);
  const pinRef = useRef<HTMLDivElement | null>(null);
  const leaderSvgRef = useRef<SVGSVGElement | null>(null);
  const leaderPathRef = useRef<SVGPathElement | null>(null);
  const captionRef = useRef<HTMLDivElement | null>(null);
  const livePosRef = useRef<{ lng: number; lat: number }>({ lng: 78.47, lat: 17.42 });
  const flipLeftRef = useRef(false);

  if (vehicle) {
    livePosRef.current = { lng: vehicle.lng, lat: vehicle.lat };
  } else if (station) {
    livePosRef.current = { lng: station.info.lng, lat: station.info.lat };
  }

  // Escape closes follow/station view
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Direct DOM ref projection on every map render — zero React re-renders per frame (60 FPS)
  useEffect(() => {
    if (!map || (!vehicle && !station)) return;

    const update = () => {
      const root = rootRef.current;
      const scrim = scrimRef.current;
      const pin = pinRef.current;
      const svg = leaderSvgRef.current;
      const pathEl = leaderPathRef.current;
      const cap = captionRef.current;
      if (!root || !scrim || !pin || !svg || !pathEl || !cap) return;

      const vw = root.clientWidth || window.innerWidth;
      const vh = root.clientHeight || window.innerHeight;
      const isPhone = vw <= 760;

      const pt = map.project([livePosRef.current.lng, livePosRef.current.lat]);
      const px = pt.x;
      const py = pt.y;

      pin.style.transform = `translate(${px.toFixed(1)}px, ${py.toFixed(1)}px) translate(-50%, -50%)`;

      const pinR = isPhone ? 18 : 22;

      if (isPhone) {
        // Exact Cinema 4-segment left-spine bracket:
        // SW diagonal -> horizontal left stub -> vertical down left spine -> horizontal bottom rail
        const edge = Math.max(18, Math.min(36, vw * 0.0564));
        const foot = 12;
        const railY = station
          ? vh - 210 - foot
          : vehicle && vehicle.kind !== 'bus'
            ? vh - 160 - foot
            : vh - 118 - foot;
        const startX = Math.max(edge + 14, px - pinR * 0.72);
        const startY = Math.min(railY - 120, py + pinR * 0.72);
        const kneeY = Math.min(railY - 96, startY + 28);
        const kneeX = Math.max(edge + 14, startX - 28);

        pathEl.setAttribute(
          'd',
          `M ${startX.toFixed(1)} ${startY.toFixed(1)} L ${kneeX.toFixed(1)} ${kneeY.toFixed(1)} L ${edge.toFixed(1)} ${kneeY.toFixed(1)} L ${edge.toFixed(1)} ${railY.toFixed(1)} L ${(vw - edge).toFixed(1)} ${railY.toFixed(1)}`
        );
        svg.setAttribute('viewBox', `0 0 ${vw} ${vh}`);
        cap.style.left = `${edge}px`;
        cap.style.right = `${edge}px`;
        cap.style.top = `${railY}px`;
        cap.style.width = 'auto';
        cap.setAttribute('data-side', 'phone');
        scrim.style.left = `${edge}px`;
        scrim.style.right = `${edge}px`;
        scrim.style.top = `${railY}px`;
        scrim.style.width = 'auto';
      } else {
        // Desktop NE diagonal -> horizontal rail straight under the title (with hysteresis flip to NW if near right edge)
        const capW = station ? Math.min(560, vw * 0.39) : vehicle?.kind === 'bus' ? Math.min(480, vw * 0.32) : Math.min(540, vw * 0.36);
        const run = Math.max(70, Math.min(130, vw * 0.082));
        const shouldFlip = px + run + capW + 32 > vw;
        const canUnflip = px + run + capW + 76 < vw;
        if (shouldFlip) flipLeftRef.current = true;
        else if (canUnflip) flipLeftRef.current = false;
        const flip = flipLeftRef.current && px - run - capW > 24;

        const railY = Math.max(170, Math.min(vh - 150, py - run));
        const ringEdgeX = flip ? px - pinR * 0.71 : px + pinR * 0.71;
        const ringEdgeY = py - pinR * 0.71;
        const railStartX = flip ? Math.max(24, px - run) : Math.min(vw - capW - 24, px + run);
        const railEndX = flip ? railStartX - capW : railStartX + capW;

        pathEl.setAttribute(
          'd',
          `M ${ringEdgeX.toFixed(1)} ${ringEdgeY.toFixed(1)} L ${railStartX.toFixed(1)} ${railY.toFixed(1)} L ${railEndX.toFixed(1)} ${railY.toFixed(1)}`
        );
        svg.setAttribute('viewBox', `0 0 ${vw} ${vh}`);
        cap.style.left = `${(flip ? railEndX : railStartX).toFixed(1)}px`;
        cap.style.right = 'auto';
        cap.style.top = `${railY.toFixed(1)}px`;
        cap.style.width = `${capW.toFixed(0)}px`;
        cap.setAttribute('data-side', flip ? 'left' : 'right');
        scrim.style.left = cap.style.left;
        scrim.style.right = 'auto';
        scrim.style.top = cap.style.top;
        scrim.style.width = cap.style.width;
      }
    };

    update();
    map.on('render', update);
    window.addEventListener('resize', update);
    return () => {
      map.off('render', update);
      window.removeEventListener('resize', update);
    };
  }, [map, station, vehicle]);

  if (!vehicle && !station) return null;

  const lineColor = vehicle
    ? resolveLineColor(vehicle.kind, vehicle.lineColor, vehicle.lineId, isNight)
    : resolveLineColor(
        station!.info.kind,
        station!.info.lines[0]?.color,
        station!.info.lines[0]?.id,
        isNight
      );

  const isBus = vehicle?.kind === 'bus';
  const busRouteUnknown = isBus && !vehicle!.hasReportedRoute;

  return (
    <div
      ref={rootRef}
      className={`cinema-follow${station ? ' is-station' : isBus ? ' is-bus' : ' is-rail'}`}
      style={{ '--line': lineColor } as React.CSSProperties}
      aria-live="polite"
    >
      <div className="follow-top-bar">
        <button type="button" className="cinema-back" onClick={onClose}>
          <svg viewBox="0 0 32 24" aria-hidden="true">
            <path d="M30 12H2l10-10M2 12l10 10" />
          </svg>
          Hyderabad
        </button>
        {vehicle && !following && (
          <button type="button" className="follow-resume local-ink" onClick={onResumeFollow}>
            Follow
          </button>
        )}
      </div>

      <div ref={scrimRef} className="follow-scrim" aria-hidden="true" />
      <div ref={pinRef} className="follow-pin" aria-hidden="true" />
      <svg ref={leaderSvgRef} className="follow-leader" aria-hidden="true">
        <path ref={leaderPathRef} />
      </svg>

      <div ref={captionRef} className="follow-caption">
        {vehicle ? (
          <>
            <header>
              <p className="follow-source">
                <b>{isBus ? 'TGSRTC bus' : vehicle.lineName || vehicle.label}</b>
                <span>{formatAgeLabel(vehicle)}</span>
              </p>
              <h1>
                {isBus
                  ? vehicle.label
                  : vehicle.direction
                    ? `To ${vehicle.direction}`
                    : vehicle.label}
              </h1>
            </header>

            {isBus ? (
              <div className="follow-bus-fact">
                {busRouteUnknown ? (
                  <p className="follow-unknown">Route not reported</p>
                ) : (
                  <p className="follow-unknown">
                    {vehicle.sublabel || vehicle.lineName || 'TGSRTC route'}
                    {vehicle.nextStop ? ` · Next ${vehicle.nextStop}` : ''}
                    {vehicle.moving && vehicle.speedKmh ? ` · ${vehicle.speedKmh} km/h` : ''}
                  </p>
                )}
              </div>
            ) : (
              vehicle.onwardStops && vehicle.onwardStops.length > 0 && (
                <ol className="follow-onward" aria-label="Next stops">
                  {vehicle.onwardStops.map((st, idx) => (
                    <li key={`${st.name}-${idx}`}>
                      <b>{st.etaMin <= 0 ? 'Due' : `${st.etaMin} min`}</b>
                      {st.name}
                      {st.nameTe && <span lang="te">{st.nameTe}</span>}
                    </li>
                  ))}
                </ol>
              )
            )}
          </>
        ) : (
          station && (
            <>
              <header>
                <p className="follow-source">
                  <b>
                    {station.info.kind === 'mmts' ? 'MMTS station' : 'Metro station'}
                  </b>
                  <span>
                    {station.info.kind === 'mmts' ? '2019 MMTS timetable' : 'HMR timetable'}
                  </span>
                </p>
                <h1>{station.info.name}</h1>
                {station.info.nameTe && (
                  <p className="follow-station-te" lang="te">
                    {station.info.nameTe}
                  </p>
                )}
              </header>

              {station.departures.length === 0 ? (
                <p className="follow-unknown">No upcoming departures right now.</p>
              ) : (
                <ol className="follow-onward is-departures" aria-label="Next departures">
                  {station.departures.slice(0, 3).map((d) => (
                    <li key={`${d.tripId}-${d.timeText}`}>
                      <b>{d.etaMin <= 0 ? 'Due' : `${d.etaMin} min`}</b>
                      {d.headsign}
                      <span>
                        {d.lineName} · {d.timeText}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </>
          )
        )}
      </div>
    </div>
  );
};
