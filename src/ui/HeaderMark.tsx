import React, { useState } from 'react';
import { SolarState } from '../sim/types';

export type LightMode = 'night' | 'live' | 'day' | 'custom';

interface HeaderMarkProps {
  /** Always real current Hyderabad time */
  realSolar: SolarState;
  /** Solar state currently driving lighting only */
  lightSolar: SolarState;
  lightMode: LightMode;
  onChangeLightMode: (mode: LightMode, customHour?: number) => void;
}

const PHASE_LABELS: Record<SolarState['phase'], string> = {
  dawn: 'Dawn',
  day: 'Day',
  golden: 'Golden',
  dusk: 'Dusk',
  night: 'Night',
};

export const HeaderMark: React.FC<HeaderMarkProps> = ({
  realSolar,
  lightSolar,
  lightMode,
  onChangeLightMode,
}) => {
  const [open, setOpen] = useState(false);

  const lightLabel =
    lightMode === 'night'
      ? 'Night light'
      : lightMode === 'day'
        ? 'Day light'
        : lightMode === 'live'
          ? `Real light · ${PHASE_LABELS[realSolar.phase]}`
          : `Light · ${lightSolar.istTimeText}`;

  const dotColor =
    lightSolar.phase === 'night'
      ? '#FFB03A'
      : lightSolar.phase === 'dusk' || lightSolar.phase === 'dawn'
        ? '#E07A3A'
        : lightSolar.phase === 'golden'
          ? '#DF9B35'
          : '#D94B18';

  return (
    <header className="hud-header" aria-label="Hyderabad Live Transit">
      <div className="title-block">
        <h1 className="city-title">
          <span className="city-title-te" lang="te">హైదరాబాద్</span>
          <span className="title-sep" aria-hidden="true">·</span>
          <span className="city-title-en">Hyderabad</span>
        </h1>
        <button
          type="button"
          className="clock-button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          title="Change lighting only (vehicles stay live at current IST)"
        >
          <span
            className="solar-dot"
            style={{ backgroundColor: dotColor }}
            aria-hidden="true"
          />
          <span>{realSolar.istTimeText} IST</span>
          <span className="clock-phase">{lightLabel}</span>
        </button>
      </div>

      {open && (
        <div className="solar-panel" role="group" aria-label="Map lighting">
          <div className="solar-modes">
            <button
              type="button"
              className={`solar-mode-btn${lightMode === 'night' ? ' is-active' : ''}`}
              onClick={() => onChangeLightMode('night')}
              aria-pressed={lightMode === 'night'}
            >
              Night
            </button>
            <button
              type="button"
              className={`solar-mode-btn${lightMode === 'live' ? ' is-active' : ''}`}
              onClick={() => onChangeLightMode('live')}
              aria-pressed={lightMode === 'live'}
            >
              Real time
            </button>
            <button
              type="button"
              className={`solar-mode-btn${lightMode === 'day' ? ' is-active' : ''}`}
              onClick={() => onChangeLightMode('day')}
              aria-pressed={lightMode === 'day'}
            >
              Day
            </button>
          </div>
          <div className="solar-scrub">
            <input
              type="range"
              min={0}
              max={23.95}
              step={0.05}
              value={lightSolar.istSeconds / 3600}
              onChange={(e) => onChangeLightMode('custom', parseFloat(e.target.value))}
              aria-label="Adjust map lighting hour (vehicles stay at current time)"
            />
            <button
              type="button"
              className="solar-live-reset"
              onClick={() => setOpen(false)}
            >
              Done
            </button>
          </div>
        </div>
      )}
    </header>
  );
};
