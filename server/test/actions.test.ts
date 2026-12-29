import { describe, expect, it, vi } from 'vitest';
import { createActions, MAX_QUEUE_DEPTH, sanitizeInput } from '../src/actions';
import { createCompositeActions } from '../src/composite';
import type { PeerLink } from '../src/peers';
import type { Capture, CaptureOptions, ClaudeMode, Key, PaneId, TmuxClient } from '../src/types';

type Call =
  | { op: 'literal'; pane: PaneId; text: string }
  | { op: 'keys'; pane: PaneId; keys: string[] }
  | { op: 'paste'; pane: PaneId; text: string }
  | { op: 'capture'; pane: PaneId; opts?: CaptureOptions };

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

/** Records every call. `delayMs` makes each call take a while so interleaving would show. */
function fakeTmux(opts: { delayMs?: number; failOn?: (c: Call) => boolean } = {}) {
  const calls: Call[] = [];
  const log: string[] = [];
  const rec = async (c: Call) => {
    log.push(`start ${c.pane} ${c.op}`);
    if (opts.delayMs) await tick(opts.delayMs);
    calls.push(c);
    log.push(`end ${c.pane} ${c.op}`);
    if (opts.failOn?.(c)) throw new Error('tmux failed');
  };
  const tmux: TmuxClient = {
    listPanes: async () => [],
    capture: async (pane, o): Promise<Capture> => {
      await rec({ op: 'capture', pane, opts: o });
      return { lines: ['x'] };
    },
    sendLiteral: (pane, text) => rec({ op: 'literal', pane, text }),
    sendKeys: (pane, keys) => rec({ op: 'keys', pane, keys }),
    paste: (pane, text) => rec({ op: 'paste', pane, text }),
  };
  return { tmux, calls, log };
}

/**
 * Simulated Claude status line. Each BTab advances `actual` through `cycle`; the status line shows
 * the new mode only after `lag` more reads (the screen redraw lags the key press).
 */
function fakeClaude(cycle: ClaudeMode[], start: ClaudeMode, lag = 0) {
  let actual = start;
  let shown = start;
  let pendingReads = 0;
  let presses = 0;
  const base = fakeTmux();
  const tmux: TmuxClient = {
    ...base.tmux,
    sendKeys: async (pane, keys) => {
      await base.tmux.sendKeys(pane, keys);
      for (const k of keys) {
        if (k !== 'BTab') continue;
        presses++;
        actual = cycle[(cycle.indexOf(actual) + 1) % cycle.length];
        pendingReads = lag;
      }
    },
  };
  const readMode = vi.fn(async (): Promise<ClaudeMode> => {
    if (pendingReads > 0) pendingReads--;
    else shown = actual;
    return shown;
  });
  return { tmux, readMode, presses: () => presses, calls: base.calls };
}

const FULL_CYCLE: ClaudeMode[] = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
const NO_AUTO: ClaudeMode[] = ['default', 'acceptEdits', 'plan'];

function make(tmux: TmuxClient, extra: Partial<Parameters<typeof createActions>[0]> = {}) {
  const refresh = vi.fn(async () => undefined);
  const actions = createActions({
    tmux,
    readMode: async () => 'default',
    refresh,
    submitDelayMs: 0,
    modeStepDelayMs: 1,
    ...extra,
  });
  return { actions, refresh };
}

describe('input', () => {
  it('types single-line text literally', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions, refresh } = make(tmux);
    await actions.input('%1', 'hello world', false);
    expect(calls).toEqual([{ op: 'literal', pane: '%1', text: 'hello world' }]);
    await tick();
    expect(refresh).toHaveBeenCalledWith('%1');
  });

  it('pastes multi-line text, normalizing CRLF and lone CR', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions } = make(tmux);
    await actions.input('%1', 'a\r\nb\rc\nd', false);
    expect(calls).toEqual([{ op: 'paste', pane: '%1', text: 'a\nb\nc\nd' }]);
  });

  it('submits with Enter after the text', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions } = make(tmux);
    await actions.input('%1', 'line1\nline2', true);
    expect(calls).toEqual([
      { op: 'paste', pane: '%1', text: 'line1\nline2' },
      { op: 'keys', pane: '%1', keys: ['Enter'] },
    ]);
  });

  it('waits submitDelayMs before Enter', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions } = make(tmux, { submitDelayMs: 60 });
    const t0 = Date.now();
    const p = actions.input('%1', 'hi', true);
    await tick(20);
    expect(calls.map((c) => c.op)).toEqual(['literal']);
    await p;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
    expect(calls.map((c) => c.op)).toEqual(['literal', 'keys']);
  });

  it('submit with empty text sends only Enter', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions } = make(tmux);
    await actions.input('%1', '', true);
    expect(calls).toEqual([{ op: 'keys', pane: '%1', keys: ['Enter'] }]);
  });

  it('empty text without submit does nothing', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions, refresh } = make(tmux);
    await actions.input('%1', '', false);
    await tick();
    expect(calls).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('a failing refresh does not fail the input', async () => {
    const { tmux } = fakeTmux();
    const { actions } = make(tmux, { refresh: async () => { throw new Error('gone'); } });
    await expect(actions.input('%1', 'x', true)).resolves.toBeUndefined();
    await tick();
  });
});

describe('input control characters (F9, PROTOCOL.md P1)', () => {
  it('drops C0 and C1 controls except tab and newline', () => {
    const all = Array.from({ length: 0xa0 }, (_, i) => String.fromCharCode(i)).join('');
    const printable = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i)).join('');
    expect(sanitizeInput(all)).toBe(`\t\n\n${printable}`); // \x0d (lone CR) becomes \n first
    expect(sanitizeInput('é ü ✳ 漢字 😀  ')).toBe('é ü ✳ 漢字 😀  ');
  });

  it('normalizes CR before stripping, so CRLF and lone CR still become newlines', () => {
    expect(sanitizeInput('a\r\nb\rc')).toBe('a\nb\nc');
  });

  it('types a single line without Ctrl-O, ^C, ESC or DEL', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions } = make(tmux);
    await actions.input('%1', 'rm -rf build\x0f\x03 \x1b[31mred\x1b[0m\x7f\x9b\tok', false);
    expect(calls).toEqual([{ op: 'literal', pane: '%1', text: 'rm -rf build [31mred[0m\tok' }]);
  });

  it('pastes multi-line text with the controls removed', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions } = make(tmux);
    await actions.input('%1', 'echo one\x0f\r\necho two\x04', false);
    expect(calls).toEqual([{ op: 'paste', pane: '%1', text: 'echo one\necho two' }]);
  });

  it('text made only of controls types nothing, and submit still presses Enter', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions, refresh } = make(tmux);
    await actions.input('%1', '\x0f\x03\x1b', false);
    await tick();
    expect(calls).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
    await actions.input('%1', '\x0f', true);
    expect(calls).toEqual([{ op: 'keys', pane: '%1', keys: ['Enter'] }]);
  });
});

describe('queue depth cap (F13)', () => {
  /** sendLiteral blocks until release(), so tasks pile up in the pane's queue. */
  function gatedTmux() {
    const base = fakeTmux();
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const tmux: TmuxClient = {
      ...base.tmux,
      sendLiteral: async (pane, text) => {
        await gate;
        await base.tmux.sendLiteral(pane, text);
      },
    };
    return { tmux, calls: base.calls, release: () => open() };
  }

  it(`refuses the ${MAX_QUEUE_DEPTH + 1}th pending action on a pane with 'busy'`, async () => {
    const { tmux, calls, release } = gatedTmux();
    const { actions } = make(tmux);
    const accepted = Array.from({ length: MAX_QUEUE_DEPTH }, (_, i) => actions.input('%1', `t${i}`, false));
    await expect(actions.input('%1', 'one too many', false)).rejects.toThrow('busy');
    await expect(actions.keys('%1', ['Enter'])).rejects.toThrow('busy');
    await expect(actions.setMode('%1', 'plan')).rejects.toThrow('busy');
    await expect(actions.history('%1', 5000)).rejects.toThrow('busy');
    release();
    await Promise.all(accepted);
    expect(calls.map((c) => (c.op === 'literal' ? c.text : c.op))).toEqual(
      Array.from({ length: MAX_QUEUE_DEPTH }, (_, i) => `t${i}`),
    );
  });

  it('counts each pane separately', async () => {
    const { tmux, release } = gatedTmux();
    const { actions } = make(tmux);
    const full = Array.from({ length: MAX_QUEUE_DEPTH }, () => actions.input('%1', 'x', false));
    await expect(actions.input('%1', 'x', false)).rejects.toThrow('busy');
    const other = actions.input('%2', 'y', false);
    release();
    await expect(other).resolves.toBeUndefined();
    await Promise.all(full);
  });

  it('accepts work again once the queue drains, including after failures', async () => {
    const { tmux } = fakeTmux({ failOn: (c) => c.op === 'literal' && c.text === 'boom' });
    const { actions } = make(tmux);
    const batch = Array.from({ length: MAX_QUEUE_DEPTH }, (_, i) =>
      actions.input('%1', i % 2 ? 'boom' : 'ok', false).catch(() => 'failed'),
    );
    await Promise.all(batch);
    await tick();
    const again = Array.from({ length: MAX_QUEUE_DEPTH }, () => actions.input('%1', 'ok', false));
    await expect(Promise.all(again)).resolves.toHaveLength(MAX_QUEUE_DEPTH);
  });
});

describe('per-pane queue', () => {
  it('serializes calls on one pane so inputs never interleave', async () => {
    const { tmux, log } = fakeTmux({ delayMs: 5 });
    const { actions } = make(tmux);
    await Promise.all([actions.input('%1', 'first', true), actions.input('%1', 'second', true)]);
    expect(log).toEqual([
      'start %1 literal', 'end %1 literal', 'start %1 keys', 'end %1 keys',
      'start %1 literal', 'end %1 literal', 'start %1 keys', 'end %1 keys',
    ]);
  });

  it('runs different panes independently', async () => {
    const { tmux, log } = fakeTmux({ delayMs: 10 });
    const { actions } = make(tmux);
    await Promise.all([actions.input('%1', 'a', false), actions.input('%2', 'b', false)]);
    // Both started before either finished.
    expect(log.slice(0, 2).sort()).toEqual(['start %1 literal', 'start %2 literal']);
  });

  it('an error in one task does not wedge the queue', async () => {
    const { tmux, calls } = fakeTmux({ failOn: (c) => c.op === 'literal' && c.text === 'boom' });
    const { actions } = make(tmux);
    const bad = actions.input('%1', 'boom', true);
    const good = actions.input('%1', 'ok', false);
    await expect(bad).rejects.toThrow('tmux failed');
    await expect(good).resolves.toBeUndefined();
    // The failed task stopped before its Enter; the next one still ran.
    expect(calls.map((c) => (c.op === 'literal' ? c.text : c.op))).toEqual(['boom', 'ok']);
  });
});

describe('keys', () => {
  it('sends tmux key names and refreshes', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions, refresh } = make(tmux);
    await actions.keys('%3', ['Escape', 'C-c'] as Key[]);
    expect(calls).toEqual([{ op: 'keys', pane: '%3', keys: ['Escape', 'C-c'] }]);
    await tick();
    expect(refresh).toHaveBeenCalledWith('%3');
  });

  it('rejects names outside the protocol key list', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions } = make(tmux);
    await expect(actions.keys('%3', ['-t', '%0'] as unknown as Key[])).rejects.toThrow('invalid key');
    expect(calls).toEqual([]);
  });
});

describe('history', () => {
  it('captures with ANSI and clamped scrollback', async () => {
    const { tmux, calls } = fakeTmux();
    const { actions } = make(tmux);
    await expect(actions.history('%1', 200)).resolves.toEqual({ lines: ['x'] });
    await actions.history('%1', 99999);
    await actions.history('%1', -5);
    await actions.history('%1', Number.NaN);
    expect(calls.map((c) => (c.op === 'capture' ? c.opts : null))).toEqual([
      { ansi: true, history: 200 },
      { ansi: true, history: 5000 },
      { ansi: true, history: 0 },
      { ansi: true, history: 0 },
    ]);
  });

  it('skips a queued capture whose client left before its turn, F13', async () => {
    const { tmux, calls } = fakeTmux({ delayMs: 20 });
    const { actions } = make(tmux);
    const gone = new AbortController();
    const queuedFirst = actions.history('%1', 100);
    const queued = actions.history('%1', 200, gone.signal);
    const other = actions.history('%1', 300, new AbortController().signal);
    await tick(5);
    gone.abort(); // the client leaves while the first capture runs
    await expect(queuedFirst).resolves.toEqual({ lines: ['x'] });
    await expect(queued).rejects.toThrow('cancelled');
    await expect(other).resolves.toEqual({ lines: ['x'] });
    expect(calls.map((c) => (c.op === 'capture' ? c.opts?.history : null))).toEqual([100, 300]);
    // A cancelled one frees its place in the queue.
    for (let i = 0; i < MAX_QUEUE_DEPTH; i++) void actions.history('%1', 1, gone.signal).catch(() => {});
    await expect(actions.history('%1', 1)).rejects.toThrow('busy');
    await tick(20);
    await expect(actions.history('%1', 1)).resolves.toEqual({ lines: ['x'] });
  });
});

describe('setMode', () => {
  it('returns at once when already in the target mode', async () => {
    const c = fakeClaude(FULL_CYCLE, 'plan');
    const { actions } = make(c.tmux, { readMode: c.readMode });
    await expect(actions.setMode('%1', 'plan')).resolves.toEqual({ ok: true, mode: 'plan' });
    expect(c.presses()).toBe(0);
  });

  it('cycles default -> acceptEdits -> plan with 2 presses', async () => {
    const c = fakeClaude(NO_AUTO, 'default');
    const { actions, refresh } = make(c.tmux, { readMode: c.readMode });
    await expect(actions.setMode('%1', 'plan')).resolves.toEqual({ ok: true, mode: 'plan' });
    expect(c.presses()).toBe(2);
    expect(c.calls).toEqual([
      { op: 'keys', pane: '%1', keys: ['BTab'] },
      { op: 'keys', pane: '%1', keys: ['BTab'] },
    ]);
    await tick();
    expect(refresh).toHaveBeenCalledWith('%1');
  });

  it('wraps around the cycle (plan -> default)', async () => {
    const c = fakeClaude(NO_AUTO, 'plan');
    const { actions } = make(c.tmux, { readMode: c.readMode });
    await expect(actions.setMode('%1', 'default')).resolves.toEqual({ ok: true, mode: 'default' });
    expect(c.presses()).toBe(1);
  });

  it('does not overshoot when the status line lags', async () => {
    const c = fakeClaude(FULL_CYCLE, 'default', 2);
    const { actions } = make(c.tmux, { readMode: c.readMode });
    await expect(actions.setMode('%1', 'auto')).resolves.toEqual({ ok: true, mode: 'auto' });
    expect(c.presses()).toBe(3);
  });

  it('reports a mode missing from the cycle as unavailable', async () => {
    const c = fakeClaude(NO_AUTO, 'acceptEdits');
    const { actions } = make(c.tmux, { readMode: c.readMode });
    const r = await actions.setMode('%1', 'auto');
    expect(r).toEqual({ ok: false, mode: 'acceptEdits', error: 'auto mode is not available in this Claude session' });
    expect(c.presses()).toBe(3);
  });

  it('fails on a pane whose mode is unknown, without pressing anything', async () => {
    const c = fakeClaude(FULL_CYCLE, 'unknown');
    const { actions } = make(c.tmux, { readMode: c.readMode });
    const r = await actions.setMode('%1', 'plan');
    expect(r).toEqual({ ok: false, mode: 'unknown', error: 'not a Claude pane or mode not visible' });
    expect(c.presses()).toBe(0);
  });

  it('fails after one press when the mode never changes', async () => {
    const { tmux, calls } = fakeTmux();
    const readMode = vi.fn(async (): Promise<ClaudeMode> => 'default');
    const { actions } = make(tmux, { readMode });
    const r = await actions.setMode('%1', 'plan');
    expect(r).toEqual({ ok: false, mode: 'default', error: 'mode did not change' });
    expect(calls).toEqual([{ op: 'keys', pane: '%1', keys: ['BTab'] }]);
    expect(readMode.mock.calls.length).toBe(1 + 8);
  });

  it('keeps polling through a transient unknown read', async () => {
    const c = fakeClaude(NO_AUTO, 'default');
    let n = 0;
    const readMode = async (): Promise<ClaudeMode> => {
      n++;
      return n === 2 ? 'unknown' : c.readMode();
    };
    const { actions } = make(c.tmux, { readMode });
    await expect(actions.setMode('%1', 'acceptEdits')).resolves.toEqual({ ok: true, mode: 'acceptEdits' });
    expect(c.presses()).toBe(1);
  });

  it('is serialized with input on the same pane', async () => {
    const c = fakeClaude(NO_AUTO, 'default', 1);
    const { actions } = make(c.tmux, { readMode: c.readMode });
    await Promise.all([actions.setMode('%1', 'plan'), actions.input('%1', 'after', false)]);
    expect(c.calls.map((x) => (x.op === 'literal' ? x.text : x.op))).toEqual(['keys', 'keys', 'after']);
  });
});

describe('history that its client left (F20)', () => {
  /** A capture that only ends when its signal aborts, or on release(). */
  function hangingTmux() {
    const { tmux, calls } = fakeTmux();
    const signals: (AbortSignal | undefined)[] = [];
    let hang = true;
    const capture: TmuxClient['capture'] = (pane, o) => {
      signals.push(o?.signal);
      if (!hang) return tmux.capture(pane, o);
      return new Promise((_res, rej) => o?.signal?.addEventListener('abort', () => rej(new Error('cancelled'))));
    };
    return { tmux: { ...tmux, capture }, calls, signals, release: () => { hang = false; } };
  }

  it('aborting stops the running capture and frees the queue; a queued one never starts', async () => {
    const t = hangingTmux();
    const { actions } = make(t.tmux);
    const gone = new AbortController();
    const running = actions.history('%1', 5000, gone.signal);
    const queued = actions.history('%1', 5000, gone.signal);
    const typed = actions.input('%1', 'ls', false);
    const results = Promise.allSettled([running, queued]);
    await tick(5);
    t.release();
    gone.abort();
    expect((await results).map((r) => (r.status === 'rejected' ? r.reason.message : r.status)))
      .toEqual(['cancelled', 'cancelled']);
    await typed;
    expect(t.signals).toEqual([gone.signal]);
    expect(t.calls.map((c) => c.op)).toEqual(['literal']);
  });

  it('through the composite: local panes and peers both get the signal', async () => {
    const t = hangingTmux();
    const asked: unknown[] = [];
    const peer = { name: 'air', history: async (...a: unknown[]) => { asked.push(a); return { lines: [], truncated: true }; } };
    const actions = createCompositeActions(make(t.tmux).actions, (name) => (name === 'air' ? peer as unknown as PeerLink : undefined));
    const gone = new AbortController();
    const local = actions.history('%1', 100, gone.signal).catch((e: Error) => e.message);
    await expect(actions.history('air:%1', 10, gone.signal)).resolves.toEqual({ lines: [], truncated: true });
    await tick(5);
    gone.abort();
    expect(await local).toBe('cancelled');
    expect(asked).toEqual([['%1', 10, gone.signal]]);
  });
});
