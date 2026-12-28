// What an incoming request says about itself. Read before sign-in by http.ts and ws.ts.
import type { IncomingMessage } from 'node:http';
import { isLoopbackAddress } from './auth';

/**
 * True when the original request was https. cloudflared says so with x-forwarded-proto and cf-visitor; only
 * a loopback peer (cloudflared) is believed, since anyone reaching a non-loopback --host could send them (F21).
 */
export function requestIsSecure(req: IncomingMessage): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const proto = first(req.headers['x-forwarded-proto'])?.split(',')[0]?.trim().toLowerCase();
  if (proto === 'https') return true;
  return (first(req.headers['cf-visitor']) ?? '').toLowerCase().includes('https');
}

// The second secret of a sign-in on a loopback Host (F18). Cookies reach every local port; this stays in the
// app's own origin. web/src/data/key.ts has the same names.
/** Header the app sends it in on /api calls. */
export const KEY_HEADER = 'x-claudetrol-key';
/** The one subprotocol ever selected. Fixed and public: the key is never echoed. */
export const WS_PROTOCOL = 'claudetrol';
/** The offered (never selected) subprotocol that carries it on /ws. */
export const WS_KEY_PREFIX = 'claudetrol.key.';

export function keyFromHeader(req: IncomingMessage): string | undefined {
  const v = req.headers[KEY_HEADER];
  return typeof v === 'string' ? v : undefined;
}

export function keyFromProtocols(req: IncomingMessage): string | undefined {
  const header = req.headers['sec-websocket-protocol'];
  if (!header || header.length > 256) return undefined;
  for (const part of header.split(',')) {
    const p = part.trim();
    if (p.startsWith(WS_KEY_PREFIX)) return p.slice(WS_KEY_PREFIX.length);
  }
  return undefined;
}
