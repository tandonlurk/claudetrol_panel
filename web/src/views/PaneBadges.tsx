import type { PaneInfo } from '@claudetrol/shared';
import { modeLabel, paneStatus } from '../lib/panes';
import './PaneBadges.css';

type BadgePane = Pick<PaneInfo, 'kind' | 'command' | 'claude'>;

export function StatusPill({ pane }: { pane: BadgePane }) {
  const { tone, label } = paneStatus(pane);
  return (
    <span className="pill" data-tone={tone} title={tone === 'command' ? `running ${label}` : undefined}>
      {(tone === 'working' || tone === 'needs' || tone === 'error') && <i className="pill-dot" aria-hidden />}
      {label}
    </span>
  );
}

export function ModeChip({ pane }: { pane: BadgePane }) {
  if (pane.kind !== 'claude') return null;
  const mode = pane.claude?.mode;
  const label = modeLabel(mode);
  if (!label) return null;
  return (
    <span className="mode-chip" data-mode={mode} title={`mode: ${label}`}>
      {label}
    </span>
  );
}

export function KindBadge({ pane }: { pane: BadgePane }) {
  return (
    <span className="kind-badge" data-kind={pane.kind}>
      {pane.kind}
    </span>
  );
}

/** Small colored dot for tabs: working / needs / error / idle / unknown / command. */
export function StatusDot({ pane }: { pane: BadgePane }) {
  return <i className="status-dot" data-tone={paneStatus(pane).tone} aria-hidden />;
}
