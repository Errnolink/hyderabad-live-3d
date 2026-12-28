import React from 'react';
import { StationDeparture, StationInfo } from '../sim/types';

interface StationPanelProps {
  station: StationInfo;
  departures: StationDeparture[];
  onClose: () => void;
}

export const StationPanel: React.FC<StationPanelProps> = ({
  station,
  departures,
  onClose,
}) => {
  const sourceLabel =
    station.kind === 'metro'
      ? 'Scheduled · HMR timetable'
      : 'Scheduled · 2019 MMTS timetable';

  return (
    <section className="detail-panel station-panel" aria-label={`${station.name} departures`}>
      <div
        className="detail-accent-bar"
        aria-hidden="true"
        style={{ backgroundColor: station.lines[0]?.color ?? '#1F7A8C' }}
      />
      <div className="detail-head">
        <div>
          <div className="detail-kicker">
            <span>{station.kind === 'metro' ? 'Metro station' : 'MMTS station'}</span>
            {station.isInterchange && <span> · Interchange</span>}
          </div>
          <h2 className="detail-title">{station.name}</h2>
          {station.nameTe && (
            <div className="detail-sub detail-te" lang="te">{station.nameTe}</div>
          )}
          <div className="station-lines">
            {station.lines.map((line) => (
              <span key={line.id} className="station-line-tag">
                <span
                  className="station-line-sq"
                  style={{ backgroundColor: line.color }}
                  aria-hidden="true"
                />
                {line.name}
              </span>
            ))}
          </div>
        </div>
        <button
          type="button"
          className="panel-close"
          onClick={onClose}
          aria-label="Close panel"
        >
          ×
        </button>
      </div>

      <div className="departures-list">
        {departures.length === 0 ? (
          <div className="departures-empty">No further departures scheduled today.</div>
        ) : (
          departures.map((dep) => (
            <div key={`${dep.tripId}-${dep.timeText}`} className="departure-row">
              <span
                className="departure-bar"
                style={{ backgroundColor: dep.lineColor }}
                aria-hidden="true"
              />
              <div className="departure-main">
                <div className="departure-dest">{dep.headsign}</div>
                <div className="departure-sub">{dep.lineName}</div>
              </div>
              <div className="departure-time">
                <div className="departure-eta">
                  {dep.etaMin <= 0 ? 'Due' : `${dep.etaMin} min`}
                </div>
                <div className="departure-clock">{dep.timeText}</div>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="detail-foot">
        <div
          className={`source-line ${station.kind === 'mmts' ? 'source-legacy' : 'source-sched'}`}
        >
          <span className="source-dot" aria-hidden="true" />
          <span>{sourceLabel}</span>
        </div>
      </div>
    </section>
  );
};
