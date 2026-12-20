import type { JSX } from 'react';
import type { PaneControlsProps } from '../contracts';
import { usePane } from '../data';
import { Composer } from './Composer';
import { ModeControl } from './ModeControl';
import { QuickKeys } from './QuickKeys';
import { Snippets } from './Snippets';
import { useIsOpen } from './util';

/** Bottom bar of the focus view: mode control (claude panes), quick keys, composer. */
export function PaneControls({ paneId }: PaneControlsProps): JSX.Element {
  const pane = usePane(paneId);
  const open = useIsOpen();
  const enabled = open && !!pane;
  const needsInput = pane?.claude?.state === 'needs_input';

  // Keyed by pane so per-pane local state (feedback, pending send) resets on a pane switch.
  return (
    <section
      className={`ctl-controls${needsInput ? ' ctl-controls--needs' : ''}`}
      aria-label="Pane controls"
      data-pane={paneId}
      data-kind={pane?.kind}
    >
      <div className="ctl-top">
        {pane?.kind === 'claude' && <ModeControl key={`mode-${paneId}`} pane={pane} enabled={enabled} />}
        <QuickKeys key={`keys-${paneId}`} paneId={paneId} enabled={enabled} needsInput={needsInput} />
      </div>
      <Snippets key={`snips-${paneId}`} paneId={paneId} enabled={enabled} />
      <Composer key={`composer-${paneId}`} paneId={paneId} kind={pane?.kind} enabled={enabled} />
    </section>
  );
}
