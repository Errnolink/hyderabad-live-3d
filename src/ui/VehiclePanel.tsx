import React from 'react';
import { VehicleDetails } from '../sim/types';

interface VehiclePanelProps {
  vehicle: VehicleDetails;
  following: boolean;
  onClose: () => void;
  onResumeFollow: () => void;
}

export const VehiclePanel: React.FC<VehiclePanelProps> = ({
  vehicle,
  following,
  onClose,
  onResumeFollow,
}) => {
  const kindLabel =
    vehicle.kind === 'metro'
      ? 'Metro'
      : vehicle.kind === 'mmts'
        ? 'MMTS'
        : 'TGSRTC Bus';

  const sourceClass =
    vehicle.source === 'live-gps'
      ? vehicle.stale
        ? 'source-stale'
        : 'source-live'
      : vehicle.source === 'mmts-2019' || vehicle.source === 'recorded-gps'
        ? 'source-legacy'
        : 'source-sched';

  return (
    <section
      className="detail-panel"
      aria-label={`${kindLabel} details`}
      style={{ '--line-color': vehicle.lineColor } as React.CSSProperties}
    >
      <div className="detail-accent-bar" aria-hidden="true" />
      <div className="detail-head">
        <div>
          <div className="detail-kicker">
            <span>{kindLabel}</span>
            {vehicle.lineName && (
              <>
                <span aria-hidden="true"> · </span>
                <span>{vehicle.lineName}</span>
              </>
            )}
          </div>
          <h2 className="detail-title">{vehicle.label}</h2>
          {vehicle.sublabel && <div className="detail-sub">{vehicle.sublabel}</div>}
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

      <dl className="detail-fields">
        {vehicle.direction && (
          <div className="detail-field">
            <dt>Direction</dt>
            <dd>{vehicle.direction}</dd>
          </div>
        )}
        {vehicle.nextStop && (
          <div className="detail-field">
            <dt>Next stop</dt>
            <dd>
              <span>{vehicle.nextStop}</span>
              {vehicle.nextStopTe && (
                <span className="detail-te" lang="te"> · {vehicle.nextStopTe}</span>
              )}
              {typeof vehicle.nextStopEtaSec === 'number' && vehicle.nextStopEtaSec >= 0 && (
                <span className="detail-eta">
                  {vehicle.nextStopEtaSec < 45
                    ? ' (now)'
                    : ` (${Math.max(1, Math.round(vehicle.nextStopEtaSec / 60))} min)`}
                </span>
              )}
            </dd>
          </div>
        )}
        <div className="detail-field">
          <dt>Motion</dt>
          <dd>
            {vehicle.moving
              ? typeof vehicle.speedKmh === 'number' && vehicle.speedKmh > 0.5
                ? `${Math.round(vehicle.speedKmh)} km/h`
                : 'Moving'
              : 'Stopped'}
          </dd>
        </div>
      </dl>

      <div className="detail-foot">
        <div className={`source-line ${sourceClass}`}>
          <span className="source-dot" aria-hidden="true" />
          <span>{vehicle.sourceText}</span>
        </div>
        {!following && (
          <button
            type="button"
            className="follow-again-btn"
            onClick={onResumeFollow}
          >
            Follow
          </button>
        )}
      </div>
    </section>
  );
};
