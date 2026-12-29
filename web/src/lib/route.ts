// Hash routes (see paneHref in contracts.ts). Pure parsing only.
import type { PaneId } from '@claudetrol/shared';

export type Route = { view: 'dashboard' } | { view: 'pane'; id: PaneId }
  /** P16. `host` undefined: the server's own Mac. `path` is home-relative. */
  | { view: 'files'; host?: string; path: string }
  /** P19. */
  | { view: 'devices' };

const DASHBOARD: Route = { view: 'dashboard' };

/** '' or '#/' → dashboard; '#/p/<encodeURIComponent(id)>' → pane; '#/files[/<host>[/<path>]]' → files (both encoded); '#/devices' → devices. Anything else → dashboard. */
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
  const f = /^#\/files(?:\/([^/?#]+)(?:\/([^/?#]*))?)?\/?$/.exec(hash);
  if (f) {
    try {
      const host = f[1] && decodeURIComponent(f[1]);
      return { view: 'files', ...(host ? { host } : {}), path: decodeURIComponent(f[2] ?? '') };
    } catch {
      return { view: 'files', path: '' };
    }
  }
  if (/^#\/devices\/?$/.test(hash)) return { view: 'devices' };
  return DASHBOARD;
}
