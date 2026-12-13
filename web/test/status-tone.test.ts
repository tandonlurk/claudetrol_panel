// Round 3: status tones (green working / yellow needs input / red error), header counts, dashboard order,
// and the mock's alert scenario.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeAlert, ClaudeMode, ClaudeState, PaneInfo, ServerMsg } from '@claudetrol/shared';
import { modeLabel, paneAlert, paneStatus, sortForDashboard, summarize } from '../src/lib/panes';
import { MockServer, type MockConn, type Peer } from '../src/mock/server';

const alert = (kind: ClaudeAlert['kind'] = 'limit'): ClaudeAlert => ({ kind, text: 'x' });

function claude(state: ClaudeState, a?: ClaudeAlert) {
  return { kind: 'claude' as const, command: '2.1.37', claude: { state, mode: 'default' as const, ...(a ? { alert: a } : {}) } };
}

describe('paneStatus', () => {
  it('maps Claude states to tones', () => {
    expect(paneStatus(claude('working'))).toEqual({ tone: 'working', label: 'working' });
    expect(paneStatus(claude('needs_input'))).toEqual({ tone: 'needs', label: 'needs input' });
    expect(paneStatus(claude('idle'))).toEqual({ tone: 'idle', label: 'idle' });
    expect(paneStatus({ kind: 'claude', command: 'x' }).tone).toBe('unknown');
  });

  it('shows an alert on an idle pane as the red error tone', () => {
    expect(paneStatus(claude('idle', alert('interrupted')))).toEqual({ tone: 'error', label: 'interrupted' });
    expect(paneStatus(claude('idle', alert('limit')))).toEqual({ tone: 'error', label: 'usage limit' });
    expect(paneStatus(claude('idle', alert('api_error')))).toEqual({ tone: 'error', label: 'API error' });
    expect(paneStatus({ kind: 'claude', command: 'x', claude: { state: 'unknown', mode: 'unknown', alert: alert() } }).tone).toBe('error');
  });

  it('keeps a pane that needs input yellow, whatever alert it carries (F31)', () => {
    // The server put a limit alert on an ordinary permission dialog whose command text has a line
    // "Usage limit reached": the phone must not show red "usage limit" over a "1. Yes" prompt.
    for (const kind of ['limit', 'interrupted', 'api_error'] as const) {
      const p = claude('needs_input', alert(kind));
      expect(paneStatus(p)).toEqual({ tone: 'needs', label: 'needs input' });
      expect(paneAlert(p)).toBeUndefined();
    }
  });

  it('ignores a stale alert while Claude is working', () => {
    const p = claude('working', alert('limit'));
    expect(paneAlert(p)).toBeUndefined();
    expect(paneStatus(p)).toEqual({ tone: 'working', label: 'working' });
  });

  it('gives an alert kind or mode that names an Object property the fallback label (F37)', () => {
    for (const name of ['__proto__', 'constructor', 'toString']) {
      const bad = claude('idle', alert(name as ClaudeAlert['kind']));
      expect(paneStatus(bad)).toEqual({ tone: 'error', label: 'error' });
      expect(modeLabel(name as ClaudeMode)).toBe('');
    }
  });

  it('keeps shells and other panes neutral', () => {
    expect(paneStatus({ kind: 'shell', command: 'zsh' })).toEqual({ tone: 'command', label: 'zsh' });
    expect(paneStatus({ kind: 'other', command: 'vim' }).tone).toBe('command');
  });
});

describe('summarize', () => {
  it('counts working, needs input and errors; needs input outranks an alert (F31)', () => {
    const panes = [
      claude('working'),
      claude('working', alert()),
      claude('needs_input'),
      claude('idle', alert('api_error')),
      claude('needs_input', alert('interrupted')),
      claude('idle'),
      { kind: 'shell' as const, command: 'zsh', claude: undefined },
    ];
    expect(summarize(panes)).toEqual({ total: 7, working: 2, needs: 2, errors: 1 });
  });

  it('counts needs input exactly as the title, badge and buzz do (F31)', () => {
    // useAttention counts panes whose state is needs_input; the header must agree with it.
    const states: ClaudeState[] = ['working', 'needs_input', 'idle', 'unknown'];
    const alerts = [undefined, alert('limit'), alert('interrupted'), alert('api_error')];
    const panes = states.flatMap((s) => alerts.map((a) => claude(s, a)));
    const waiting = panes.filter((p) => p.claude.state === 'needs_input').length;
    expect(summarize(panes).needs).toBe(waiting);
    for (const p of panes) {
      expect(paneStatus(p).tone === 'needs').toBe(p.claude.state === 'needs_input');
    }
  });

  it('is all zero for no panes', () => {
    expect(summarize([])).toEqual({ total: 0, working: 0, needs: 0, errors: 0 });
  });
});

describe('sortForDashboard', () => {
  it('puts needs input first, then errors, then the rest in server order', () => {
    const mk = (id: string, c?: ReturnType<typeof claude>['claude']) => ({ id, claude: c });
    const panes = [
      mk('a', claude('idle').claude),
      mk('b', claude('idle', alert()).claude),
      mk('c', claude('working').claude),
      mk('d', claude('needs_input').claude),
      mk('e'),
      mk('f', claude('needs_input').claude),
      mk('g', claude('idle', alert('interrupted')).claude),
    ];
    expect(sortForDashboard(panes).map((p) => p.id)).toEqual(['d', 'f', 'b', 'g', 'a', 'c', 'e']);
  });

  it('sorts a pane that needs input with the others that do, even with an alert (F31)', () => {
    const mk = (id: string, c?: ReturnType<typeof claude>['claude']) => ({ id, claude: c });
    const panes = [
      mk('a', claude('idle', alert('interrupted')).claude),
      mk('b', claude('needs_input', alert('limit')).claude),
      mk('c', claude('working').claude),
      mk('d', claude('needs_input').claude),
    ];
    expect(sortForDashboard(panes).map((p) => p.id)).toEqual(['b', 'd', 'a', 'c']);
  });

  it('returns server order when nothing is urgent', () => {
    const panes = [{ id: 'a', claude: undefined }, { id: 'b', claude: claude('working').claude }];
    expect(sortForDashboard(panes).map((p) => p.id)).toEqual(['a', 'b']);
  });
});

describe('mock alert scenario', () => {
  let server: MockServer;
  let conn: MockConn;
  let panes: PaneInfo[];
  let screens: Map<string, string[]>;
  const peer: Peer = {
    deliver(json) {
      const m = JSON.parse(json) as ServerMsg;
      if (m.t === 'hello' || m.t === 'panes') panes = m.panes;
      if (m.t === 'screen') screens.set(m.pane, m.lines);
    },
    drop() {},
  };
  const pane = (id: string) => panes.find((p) => p.id === id)!;
  /** The pane's screen as the client would get it on a fresh subscribe. */
  const screenText = (id: string) => {
    server.receive(conn, JSON.stringify({ t: 'subscribe', live: [], preview: [] }));
    server.receive(conn, JSON.stringify({ t: 'subscribe', live: [id], preview: [] }));
    return (screens.get(id) ?? []).join('\n').replace(/\x1b\[[0-9;]*m/g, '');
  };

  beforeEach(() => {
    vi.useFakeTimers();
    screens = new Map();
    server = new MockServer({ autoTick: false });
    conn = server.accept(peer)!;
  });
  afterEach(() => {
    server.dispose();
    vi.useRealTimers();
  });

  it('starts %1 working with no alert', () => {
    expect(pane('%1').claude).toMatchObject({ state: 'working' });
    expect(pane('%1').claude?.alert).toBeUndefined();
  });

  it('forceAlert limit ends the turn, with the red result line and the alert', () => {
    expect(server.alert('%1', 'limit')).toBe(true);
    const c = pane('%1').claude!;
    expect(c.state).toBe('idle');
    expect(c.alert).toEqual({ kind: 'limit', text: 'Claude usage limit reached. Your limit will reset at 6pm (America/New_York).' });
    expect(paneStatus(pane('%1')).tone).toBe('error');
    expect(screenText('%1')).toContain('Claude usage limit reached. Your limit will reset at 6pm');
  });

  it('forceAlert api_error carries the 529 text', () => {
    server.alert('%1', 'api_error');
    expect(pane('%1').claude?.alert?.kind).toBe('api_error');
    expect(pane('%1').claude?.alert?.text).toMatch(/^API Error: 529 /);
    expect(screenText('%1')).toContain('overloaded_error');
  });

  it('forceAlert closes an open permission dialog', () => {
    server.needsInput('%0');
    expect(pane('%0').claude?.state).toBe('needs_input');
    server.alert('%0', 'api_error');
    expect(pane('%0').claude).toMatchObject({ state: 'idle', alert: { kind: 'api_error' } });
  });

  it('forceAlert interrupted matches the Escape path', () => {
    expect(server.alert('%1', 'interrupted')).toBe(true);
    expect(pane('%1').claude).toMatchObject({ state: 'idle', alert: { kind: 'interrupted', text: 'Interrupted by user' } });
  });

  it('pressing Escape while working interrupts and sets the alert', () => {
    server.receive(conn, JSON.stringify({ t: 'keys', id: 'k1', pane: '%1', keys: ['Escape'] }));
    vi.advanceTimersByTime(400);
    expect(pane('%1').claude).toMatchObject({ state: 'idle', alert: { kind: 'interrupted', text: 'Interrupted by user' } });
    expect(screenText('%1')).toContain('Interrupted by user');
  });

  it('a new turn clears the alert', () => {
    server.alert('%1', 'limit');
    expect(pane('%1').claude?.alert).toBeDefined();
    server.setState('%1', 'working');
    expect(pane('%1').claude?.state).toBe('working');
    expect(pane('%1').claude?.alert).toBeUndefined();
  });

  it('ignores panes that are not Claude', () => {
    expect(server.alert('%2', 'limit')).toBe(false);
    expect(server.alert('%99', 'limit')).toBe(false);
  });
});
