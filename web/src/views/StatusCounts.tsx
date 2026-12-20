// Header counts shared by the card dashboard and the layout view (Round 3): green working, yellow need input, red errors.
// `all` (the layout view) adds the idle count and keeps the error count on screen at zero.
import type { JSX } from 'react';
import type { Summary } from '../lib/panes';
import './StatusCounts.css';

export function StatusCounts({ summary, all }: { summary: Summary; all?: boolean }): JSX.Element {
  const { working, needs, errors } = summary;
  const idle = Math.max(0, summary.total - working - needs - errors);
  return (
    <p className="counts">
      <span className="count" data-tone="working" data-zero={working === 0 || undefined}>
        <b>{working}</b> working
      </span>
      {all && (
        <span className="count" data-tone="idle" data-zero={idle === 0 || undefined}>
          <b>{idle}</b> idle
        </span>
      )}
      <span className="count" data-tone="needs" data-zero={needs === 0 || undefined}>
        <b>{needs}</b> need{needs === 1 ? 's' : ''} input
      </span>
      {(all || errors > 0) && (
        <span className="count" data-tone="error" data-zero={errors === 0 || undefined}>
          <b>{errors}</b> error{errors === 1 ? '' : 's'}
        </span>
      )}
    </p>
  );
}
