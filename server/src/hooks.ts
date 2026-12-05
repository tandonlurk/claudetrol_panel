// Validates and parses POST /api/hook from hooks/claudetrol-hook.sh (Claude Code hook stdin JSON).
// http.ts (A2) also enforces loopback; this checks the secret, the tunnel headers and the payload.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { HookEventName, HookParseResult, HookRequest } from './types';

const HOOK_EVENTS: ReadonlySet<string> = new Set<HookEventName>([
  'SessionStart', 'UserPromptSubmit', 'Notification', 'Stop', 'SessionEnd',
]);

const PANE_RE = /^%\d+$/;

function header(headers: HookRequest['headers'], name: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== name) continue;
    return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

/** Constant-time compare that doesn't leak the length (both sides hashed to 32 bytes). */
function secretMatches(candidate: string, secret: string): boolean {
  const a = createHash('sha256').update(candidate).digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

export function parseHookRequest(req: HookRequest, secret: string): HookParseResult {
  // cloudflared adds cf-* headers; hook calls only ever come straight from localhost.
  if (Object.keys(req.headers).some((k) => k.toLowerCase().startsWith('cf-'))) {
    return { ok: false, status: 403, error: 'forbidden' };
  }
  const given = header(req.headers, 'x-claudetrol-secret');
  if (!secret || given === undefined || !secretMatches(given, secret)) {
    return { ok: false, status: 403, error: 'bad hook secret' };
  }

  const pane = header(req.headers, 'x-tmux-pane');
  if (pane === undefined || !PANE_RE.test(pane)) {
    return { ok: false, status: 400, error: 'missing or invalid x-tmux-pane' };
  }

  let body: unknown;
  try {
    body = JSON.parse(req.body);
  } catch {
    return { ok: false, status: 400, error: 'body is not JSON' };
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'body is not a JSON object' };
  }
  const b = body as Record<string, unknown>;
  const event = b.hook_event_name;
  if (typeof event !== 'string' || !HOOK_EVENTS.has(event)) {
    return { ok: false, status: 400, error: 'unsupported hook_event_name' };
  }

  return {
    ok: true,
    event: {
      pane,
      event: event as HookEventName,
      ...(typeof b.session_id === 'string' ? { sessionId: b.session_id } : {}),
      ...(typeof b.message === 'string' ? { message: b.message } : {}),
      at: Date.now(),
    },
  };
}
