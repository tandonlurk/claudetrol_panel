// Hash routes (see paneHref in contracts.ts). Pure parsing only.
import type { PaneId } from '@claudetrol/shared';

export type Route = { view: 'dashboard' } | { view: 'pane'; id: PaneId };

const DASHBOARD: Route = { view: 'dashboard' };

/** '' or '#/' → dashboard; '#/p/<encodeURIComponent(id)>' → pane. Anything else → dashboard. */
export function parseRoute(hash: string): Route {
  const m = /^#\/p\/([^/?#]+)\/?$/.exec(hash);
  if (m) {
    try {
      const id = decodeURIComponent(m[1]);
      if (id) return { view: 'pane', id };
    } catch {
      // malformed escape: fall through to the dashboard
    }
  }
  return DASHBOARD;
}
