import { describe, expect, it } from 'vitest';
import { parseHookRequest } from '../src/hooks';
import type { HookRequest } from '../src/types';

const SECRET = 'a'.repeat(64);

function req(headers: HookRequest['headers'], body: unknown): HookRequest {
  return { headers, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

const goodHeaders = { 'x-claudetrol-secret': SECRET, 'x-tmux-pane': '%3', 'content-type': 'application/json' };
const notification = {
  session_id: 'abc-123',
  transcript_path: '/tmp/t.jsonl',
  cwd: '/tmp',
  hook_event_name: 'Notification',
  message: 'Claude needs your permission to use Bash',
};

describe('parseHookRequest', () => {
  it('maps a Notification hook', () => {
    const before = Date.now();
    const r = parseHookRequest(req(goodHeaders, notification), SECRET);
    expect(r).toEqual({
      ok: true,
      event: {
        pane: '%3',
        event: 'Notification',
        sessionId: 'abc-123',
        message: 'Claude needs your permission to use Bash',
        at: expect.any(Number),
      },
    });
    if (r.ok) expect(r.event.at).toBeGreaterThanOrEqual(before);
  });

  it.each(['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'])('accepts %s', (name) => {
    const r = parseHookRequest(req(goodHeaders, { session_id: 's', hook_event_name: name }), SECRET);
    expect(r.ok && r.event.event).toBe(name);
    expect(r.ok && 'message' in r.event).toBe(false);
  });

  it('omits sessionId and message when they are not strings', () => {
    const r = parseHookRequest(req(goodHeaders, { hook_event_name: 'Stop', session_id: 5, message: {} }), SECRET);
    expect(r.ok && r.event).toEqual({ pane: '%3', event: 'Stop', at: expect.any(Number) });
  });

  it('reads headers case-insensitively and takes the first of an array', () => {
    const r = parseHookRequest(
      req({ 'X-Claudetrol-Secret': [SECRET], 'X-Tmux-Pane': '%12' }, { hook_event_name: 'Stop' }),
      SECRET,
    );
    expect(r.ok && r.event.pane).toBe('%12');
  });

  describe('403', () => {
    it.each([
      ['cf-connecting-ip present', { ...goodHeaders, 'cf-connecting-ip': '1.2.3.4' }],
      ['CF-Ray present', { ...goodHeaders, 'CF-Ray': 'abc' }],
      ['secret missing', { 'x-tmux-pane': '%3' }],
      ['secret wrong', { ...goodHeaders, 'x-claudetrol-secret': 'b'.repeat(64) }],
      ['secret wrong length', { ...goodHeaders, 'x-claudetrol-secret': 'a' }],
      ['secret empty', { ...goodHeaders, 'x-claudetrol-secret': '' }],
    ])('%s', (_name, headers) => {
      expect(parseHookRequest(req(headers, notification), SECRET)).toMatchObject({ ok: false, status: 403 });
    });

    it('rejects everything when the server secret is empty', () => {
      const r = parseHookRequest(req({ ...goodHeaders, 'x-claudetrol-secret': '' }, notification), '');
      expect(r).toMatchObject({ ok: false, status: 403 });
    });

    it('checks cf-* before anything else', () => {
      const r = parseHookRequest(req({ 'cf-ray': 'x' }, 'not json'), SECRET);
      expect(r).toMatchObject({ ok: false, status: 403 });
    });
  });

  describe('400', () => {
    it.each([['missing', undefined], ['no %', '3'], ['letters', '%3a'], ['empty', ''], ['bare %', '%']])(
      'x-tmux-pane %s',
      (_name, pane) => {
        const headers = { ...goodHeaders, 'x-tmux-pane': pane };
        expect(parseHookRequest(req(headers, notification), SECRET)).toMatchObject({ ok: false, status: 400 });
      },
    );

    it.each([
      ['invalid JSON', '{nope'],
      ['empty body', ''],
      ['array', '[]'],
      ['null', 'null'],
      ['string', '"Stop"'],
      ['missing hook_event_name', '{"session_id":"s"}'],
      ['unsupported event', '{"hook_event_name":"PreToolUse"}'],
      ['non-string event', '{"hook_event_name":1}'],
    ])('body: %s', (_name, body) => {
      expect(parseHookRequest(req(goodHeaders, body), SECRET)).toMatchObject({ ok: false, status: 400 });
    });
  });
});
