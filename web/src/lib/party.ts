// Party mode: what mood a pane's square is in.
import type { PaneInfo } from '@claudetrol/shared';
import { needsInput, paneAlert } from './panes';

export type Mood = 'chill' | 'cooking' | 'ready' | 'needs' | 'error';

/**
 * `ready` comes from lib/ready.ts: the pane finished a turn and nobody has looked yet. Same precedence
 * as paneStatus: needs input wins over an alert (F31).
 */
export function paneMood(pane: Pick<PaneInfo, 'kind' | 'claude' | 'agent' | 'busy'>, ready: boolean): Mood {
  if (pane.kind !== 'claude') {
    if (!pane.agent) return 'chill';
    return pane.busy ? 'cooking' : ready ? 'ready' : 'chill';
  }
  if (needsInput(pane)) return 'needs';
  if (paneAlert(pane)) return 'error';
  if (pane.claude?.state === 'working') return 'cooking';
  return ready ? 'ready' : 'chill';
}
