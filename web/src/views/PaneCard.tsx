import { memo, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { MouseEvent } from 'react';
import type { PaneId, PaneInfo } from '@claudetrol/shared';
import { paneHref } from '../contracts';
import { useHosts, useScreen } from '../data';
import { hostName, multiHost } from '../lib/hosts';
import { displayTitle, paneStatus, previewIndices, shortCwd } from '../lib/panes';
import { KindBadge, ModeChip, StatusPill } from './PaneBadges';
import { TerminalPreview } from './TerminalView';
import { openPane } from './nav';
import './PaneCard.css';

/** Registers a card element for visibility tracking; returns the unregister function. */
export type ObserveFn = (el: Element, id: PaneId) => () => void;

interface PaneCardProps {
  pane: PaneInfo;
  observe: ObserveFn;
}

// Phones and tablets: title and status only, no terminal text.
const Q_COMPACT = '(pointer: coarse), (max-width: 700px)';

let compactQuery: MediaQueryList | undefined;
const compactMq = () => (compactQuery ??= window.matchMedia(Q_COMPACT));

function subscribeCompact(cb: () => void): () => void {
  const q = compactMq();
  q.addEventListener('change', cb);
  return () => q.removeEventListener('change', cb);
}

function useCompact(): boolean {
  return useSyncExternalStore(subscribeCompact, () => compactMq().matches);
}

/** The pane list is replaced on every `panes` message; re-render a card only if what it shows changed. */
function sameCardPane(a: PaneInfo, b: PaneInfo): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.title === b.title &&
      a.target === b.target &&
      a.host === b.host &&
      a.cwd === b.cwd &&
      a.command === b.command &&
      a.kind === b.kind &&
      a.claude?.state === b.claude?.state &&
      a.claude?.mode === b.claude?.mode &&
      a.claude?.alert?.kind === b.claude?.alert?.kind)
  );
}

export const PaneCard = memo(
  function PaneCard({ pane, observe }: PaneCardProps) {
    const ref = useRef<HTMLAnchorElement>(null);
    const compact = useCompact();
    // A compact card shows no preview, so it isn't observed and its pane isn't subscribed.
    useEffect(() => {
      const el = ref.current;
      return el && !compact ? observe(el, pane.id) : undefined;
    }, [observe, pane.id, compact]);

    const hosts = useHosts();
    const host = multiHost(hosts) ? hostName(pane, hosts) : undefined;
    const title = displayTitle(pane);
    const status = paneStatus(pane);
    const cwd = shortCwd(pane.cwd);
    const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      openPane(pane.id);
    };

    return (
      <a
        ref={ref}
        href={paneHref(pane.id)}
        className={compact ? 'card card--compact' : 'card'}
        data-tone={status.tone}
        onClick={onClick}
        aria-label={`${title}, ${pane.kind}, ${status.label}`}
      >
        {compact ? (
          <>
            <span className="card-title">{title}</span>
            <div className="card-state">
              <StatusPill pane={pane} />
              <ModeChip pane={pane} />
            </div>
          </>
        ) : (
          <>
            <div className="card-head">
              <span className="card-title">{title}</span>
              <StatusPill pane={pane} />
            </div>
            <div className="card-meta">
              {host && <span className="card-host">{host}</span>}
              <span className="card-target">{pane.target}</span>
              {cwd && <span className="card-cwd">{cwd}</span>}
              <span className="card-badges">
                <ModeChip pane={pane} />
                <KindBadge pane={pane} />
              </span>
            </div>
            <CardPreview pane={pane} />
          </>
        )}
      </a>
    );
  },
  (a, b) => a.observe === b.observe && sameCardPane(a.pane, b.pane),
);

/** Reads only this pane's screen, so another pane's update doesn't touch this card. */
function CardPreview({ pane }: { pane: PaneInfo }) {
  const screen = useScreen(pane.id);
  const lines = screen?.lines;
  const kind = pane.kind;
  const state = pane.claude?.state;
  const indices = useMemo(
    () => (lines ? previewIndices(lines, { kind, claude: state ? { state, mode: 'unknown' } : undefined }) : []),
    [lines, kind, state],
  );

  if (!lines) {
    return (
      <div className="card-preview is-loading" aria-hidden>
        <i style={{ width: '72%' }} />
        <i style={{ width: '48%' }} />
        <i style={{ width: '86%' }} />
        <i style={{ width: '35%' }} />
      </div>
    );
  }
  return (
    <div className="card-preview" aria-hidden>
      {indices.length ? <TerminalPreview lines={lines} indices={indices} /> : <span className="card-empty">no output</span>}
    </div>
  );
}

export function SkeletonCard() {
  return (
    <div className="card is-skeleton" aria-hidden>
      <div className="card-head">
        <span className="skel" style={{ width: '45%', height: 14 }} />
        <span className="skel" style={{ width: 64, height: 20, borderRadius: 999 }} />
      </div>
      <div className="card-meta">
        <span className="skel" style={{ width: 90, height: 10 }} />
      </div>
      <div className="card-preview is-loading">
        <i style={{ width: '64%' }} />
        <i style={{ width: '82%' }} />
        <i style={{ width: '40%' }} />
      </div>
    </div>
  );
}
