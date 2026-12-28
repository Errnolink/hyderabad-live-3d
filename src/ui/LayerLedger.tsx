import React from 'react';
import { LayerVisibility } from '../sim/types';

interface LayerLedgerProps {
  visibility: LayerVisibility;
  onToggle: (kind: keyof LayerVisibility) => void;
  counts: { metro: number; bus: number; busMoving: number; mmts: number };
  busFeedDown: boolean;
  busFeedRecorded?: boolean;
  busFeedRecordedAt?: string;
  busFeedError?: string;
  busFeedAgeSec?: number | null;
  busFeedLoading: boolean;
  hasSelection: boolean;
}

export const LayerLedger: React.FC<LayerLedgerProps> = ({
  visibility,
  onToggle,
  counts,
  busFeedDown,
  busFeedRecorded,
  busFeedRecordedAt,
  busFeedError,
  busFeedAgeSec,
  busFeedLoading,
  hasSelection,
}) => {
  const parkedCount = Math.max(0, counts.bus - counts.busMoving);

  return (
    <aside
      className={`layer-ledger${hasSelection ? ' ledger-has-selection' : ''}`}
      aria-label="Transit layers"
    >
      {busFeedDown && (
        <div className="feed-alert" role="status" aria-live="polite">
          <span className="feed-alert-dot" aria-hidden="true" />
          <span className="feed-alert-text">
            {busFeedRecorded
              ? `Live feed down · Recorded ${busFeedRecordedAt || 'backup'} (not live)`
              : `Live bus feed unavailable${busFeedError ? ` · ${busFeedError}` : ''}`}
          </span>
        </div>
      )}

      <div className="ledger-rows">
        <button
          type="button"
          className={`ledger-row${visibility.metro ? ' is-on' : ' is-off'}`}
          onClick={() => onToggle('metro')}
          aria-pressed={visibility.metro}
        >
          <span className="swatch swatch-metro" aria-hidden="true">
            <span style={{ backgroundColor: '#FF2B35' }} />
            <span style={{ backgroundColor: '#0098FF' }} />
            <span style={{ backgroundColor: '#25D366' }} />
          </span>
          <span className="ledger-name">Metro</span>
          <span className="ledger-count">{counts.metro}</span>
          <span className="ledger-meta">
            <span className="meta-desktop">Timetable</span>
            <span className="meta-phone">timetable</span>
          </span>
        </button>

        <button
          type="button"
          className={`ledger-row${visibility.bus ? ' is-on' : ' is-off'}`}
          onClick={() => onToggle('bus')}
          aria-pressed={visibility.bus}
          title={
            counts.bus > 0
              ? `${counts.busMoving.toLocaleString('en-IN')} moving, ${parkedCount.toLocaleString('en-IN')} parked (${counts.bus.toLocaleString('en-IN')} total)`
              : undefined
          }
        >
          <span className="swatch swatch-bus" aria-hidden="true" />
          <span className="ledger-name">Buses</span>
          <span className="ledger-count">
            {busFeedDown && !busFeedRecorded
              ? '—'
              : busFeedLoading && counts.bus === 0
                ? '…'
                : counts.busMoving.toLocaleString('en-IN')}
          </span>
          <span className="ledger-meta">
            <span className="meta-desktop">
              {busFeedRecorded
                ? 'Recorded'
                : busFeedDown
                  ? 'Offline'
                  : busFeedAgeSec !== null && busFeedAgeSec !== undefined
                    ? `Live · ${Math.max(0, Math.round(busFeedAgeSec / 60))}m`
                    : 'Live'}
            </span>
            <span className="meta-phone">
              {busFeedRecorded ? 'recorded' : busFeedDown ? 'offline' : 'live'}
            </span>
          </span>
        </button>

        <button
          type="button"
          className={`ledger-row${visibility.mmts ? ' is-on' : ' is-off'}`}
          onClick={() => onToggle('mmts')}
          aria-pressed={visibility.mmts}
        >
          <span className="swatch swatch-mmts" aria-hidden="true" />
          <span className="ledger-name">MMTS</span>
          <span className="ledger-count">{counts.mmts}</span>
          <span className="ledger-meta">
            <span className="meta-desktop">2019 timetable</span>
            <span className="meta-phone">2019 timetable</span>
          </span>
        </button>
      </div>

      <div className="ledger-credit">
        <a href="https://reclaim.city" target="_blank" rel="noreferrer">
          reclaim.city
        </a>
        <span> (ODbL)</span>
        <span aria-hidden="true"> · </span>
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
          OpenStreetMap
        </a>
        <span aria-hidden="true"> · </span>
        <a href="https://openfreemap.org" target="_blank" rel="noreferrer">
          OpenFreeMap
        </a>
      </div>
    </aside>
  );
};
