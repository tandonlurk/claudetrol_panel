// Header counts shared by the card dashboard and the layout view (Round 3): green working, yellow need input, red errors.
import type { JSX } from 'react';
import type { Summary } from '../lib/panes';
import './StatusCounts.css';

export function StatusCounts({ summary }: { summary: Summary }): JSX.Element {
  const { working, needs, errors } = summary;
  return (
    <p className="counts">
      <span className="count" data-tone="working" data-zero={working === 0 || undefined}>
        <b>{working}</b> working
      </span>
      <span className="count" data-tone="needs" data-zero={needs === 0 || undefined}>
        <b>{needs}</b> need{needs === 1 ? 's' : ''} input
      </span>
      {errors > 0 && (
        <span className="count" data-tone="error">
          <b>{errors}</b> error{errors === 1 ? '' : 's'}
        </span>
      )}
    </p>
  );
}
