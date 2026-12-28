import React, { useState } from 'react';
import { SolarState } from '../sim/types';

interface HeaderMarkProps {
  solar: SolarState;
  previewHour: number | null;
  onChangePreviewHour: (hour: number | null) => void;
}

const PHASE_LABELS: Record<SolarState['phase'], string> = {
  dawn: 'Dawn',
  day: 'Day',
  golden: 'Golden hour',
  dusk: 'Dusk',
  night: 'Night',
};

export const HeaderMark: React.FC<HeaderMarkProps> = ({
  solar,
  previewHour,
  onChangePreviewHour,
}) => {
  const [showLightScrub, setShowLightScrub] = useState(false);

  const isLiveClock = previewHour === null;
  const sunDotColor =
    solar.phase === 'night'
      ? '#8FA6CC'
      : solar.phase === 'dusk' || solar.phase === 'dawn'
        ? '#E07A3A'
        : solar.phase === 'golden'
          ? '#DF9B35'
          : '#C97B1E';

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
          onClick={() => setShowLightScrub((v) => !v)}
          aria-expanded={showLightScrub}
          title="Solar time preview"
        >
          <span
            className="solar-dot"
            style={{ backgroundColor: sunDotColor }}
            aria-hidden="true"
          />
          <span>{solar.istTimeText} IST</span>
          <span className="clock-phase">{PHASE_LABELS[solar.phase]}</span>
          {!isLiveClock && <span className="clock-preview-tag">Preview</span>}
        </button>
      </div>

      {showLightScrub && (
        <div className="solar-scrub">
          <input
            type="range"
            min={0}
            max={23.95}
            step={0.05}
            value={previewHour ?? solar.istSeconds / 3600}
            onChange={(e) => onChangePreviewHour(parseFloat(e.target.value))}
            aria-label="Preview time of day in Hyderabad"
          />
          <button
            type="button"
            className="solar-live-reset"
            onClick={() => {
              onChangePreviewHour(null);
              setShowLightScrub(false);
            }}
          >
            {isLiveClock ? 'Close' : 'Now'}
          </button>
        </div>
      )}
    </header>
  );
};
