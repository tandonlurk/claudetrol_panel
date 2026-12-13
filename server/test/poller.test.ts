import { hostname } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { createPaneStore } from '../src/poller.js';
import type {
  Capture, HookEvent, PaneEvent, PaneInfo, PaneStore, RawPane, ScreenSnapshot, TmuxClient,
} from '../src/types.js';

// ---------- fake tmux ----------

const R = '─'.repeat(60);
const idle = (mode = '⏵⏵ auto mode on (shift+tab to cycle)', body = 'done'): string[] =>
  [`⏺ ${body}`, '', R, '❯ ', R, `  ${mode}`];
const working = (body = 'busy'): string[] =>
  [`⏺ ${body}`, '', '✻ Mulling… (3s · ↓ 1k tokens)', '', R, '❯ ', R,
    '  \x1b[38;5;220m⏵⏵ auto mode on\x1b[39m (shift+tab to cycle) · esc to interrupt'];
const dialog = (): string[] =>
  [R, ' Bash command', '', '   ls', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, and don\'t ask again',
    '   3. No (esc)'];
const shell = (extra = ''): string[] => ['user@host project % ls', 'a  b', `user@host project % ${extra}`];

class FakeTmux implements TmuxClient {
  panes: RawPane[] = [];
  /** Current screen per pane; a queue of frames is consumed one per capture (the last one sticks). */
  screens = new Map<string, string[][]>();
  captures: string[] = [];
  delayMs = 0;
  listFails = false;

  set(pane: string, ...frames: string[][]): void {
    this.screens.set(pane, frames);
  }

  count(pane: string): number {
    return this.captures.filter((p) => p === pane).length;
  }

  async listPanes(): Promise<RawPane[]> {
    if (this.listFails) throw new Error('tmux hiccup');
    return this.panes.map((p) => ({ ...p }));
  }

  async capture(pane: string): Promise<Capture> {
    this.captures.push(pane);
    const frames = this.screens.get(pane);
    const lines = frames && (frames.length > 1 ? frames.shift()! : frames[0]);
    const exists = this.panes.some((p) => p.id === pane);
    if (this.delayMs) await sleep(this.delayMs); // the screen was read at the start, like tmux
    if (!lines || !exists) throw new Error(`can't find pane: ${pane}`);
    return { lines: [...lines] };
  }

  async sendLiteral(): Promise<void> {}
  async sendKeys(): Promise<void> {}
  async paste(): Promise<void> {}
}

function raw(id: string, index: number, command: string, title: string, cwd = '/Users/x/project'): RawPane {
  return { id, session: '0', window: 1, index, title, cwd, command, pid: 100 + index, cols: 100, rows: 30, active: index === 1,
    left: 0, top: index === 1 ? 0 : 15, windowActive: true, zoomed: false };
}

// ---------- helpers ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeout = 1500): Promise<void> {
  const end = Date.now() + timeout;
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timed out');
    await sleep(5);
  }
}

const INTERVALS = { live: 20, preview: 60, background: 150, topology: 50 };

interface Harness {
  tmux: FakeTmux;
  store: PaneStore;
  panes: PaneInfo[][];
  screens: ScreenSnapshot[];
  events: PaneEvent[];
  pane(id: string): PaneInfo | undefined;
}

let current: PaneStore | undefined;
afterEach(() => {
  current?.stop();
  current = undefined;
});

async function setup(configure: (t: FakeTmux) => void, start = true): Promise<Harness> {
  const tmux = new FakeTmux();
  configure(tmux);
  const store = createPaneStore({ tmux, intervals: INTERVALS });
  current = store;
  const h: Harness = {
    tmux, store, panes: [], screens: [], events: [],
    pane: (id) => store.getPanes().find((p) => p.id === id),
  };
  store.on('panes', (p: PaneInfo[]) => h.panes.push(p));
  store.on('screen', (s: ScreenSnapshot) => h.screens.push(s));
  store.on('event', (e: PaneEvent) => h.events.push(e));
  if (start) await store.start();
  return h;
}

const twoPanes = (t: FakeTmux) => {
  t.panes = [raw('%0', 1, '2_1_336', '✳ Build the thing'), raw('%2', 2, 'zsh', hostname())];
  t.set('%0', idle());
  t.set('%2', shell());
};

const hook = (pane: string, event: HookEvent['event'], extra: Partial<HookEvent> = {}): HookEvent =>
  ({ pane, event, at: Date.now(), ...extra });

// ---------- tests ----------

describe('topology', () => {
  it('builds PaneInfo for claude and shell panes on start', async () => {
    const h = await setup(twoPanes);
    expect(h.panes).toHaveLength(1);
    expect(h.store.getPanes()).toEqual([
      {
        id: '%0', target: '0:1.1', session: '0', window: 1, index: 1, title: '✳ Build the thing',
        cwd: '/Users/x/project', command: '2_1_336', kind: 'claude', cols: 100, rows: 30, active: true,
        left: 0, top: 0, windowActive: true,
        claude: { state: 'idle', mode: 'auto' },
      },
      {
        id: '%2', target: '0:1.2', session: '0', window: 1, index: 2, title: 'zsh · project',
        cwd: '/Users/x/project', command: 'zsh', kind: 'shell', cols: 100, rows: 30, active: false,
        left: 0, top: 15, windowActive: true,
      },
    ]);
    expect(h.store.hasPane('%0')).toBe(true);
    expect(h.store.hasPane('%9')).toBe(false);
    // The claude pane was captured before the first 'panes'; the uninteresting shell was not.
    expect(h.store.getScreen('%0')?.seq).toBe(1);
    expect(h.store.getScreen('%2')).toBeUndefined();
  });

  it('falls back to "command · cwd" for an empty title or the hostname without .local', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%1', 1, 'vim', ''), raw('%2', 2, 'zsh', hostname().replace(/\.local$/, ''), '/a/b/repo')];
    });
    expect(h.store.getPanes().map((p) => p.title)).toEqual(['vim · project', 'zsh · repo']);
  });

  it('emits panes only on real changes and drops vanished panes', async () => {
    const h = await setup(twoPanes);
    await sleep(200); // several topology refreshes with nothing changed
    expect(h.panes).toHaveLength(1);

    h.tmux.panes[1] = { ...h.tmux.panes[1], title: 'renamed' };
    await waitFor(() => h.panes.length === 2);
    expect(h.pane('%2')?.title).toBe('renamed');

    h.store.setInterest('c1', ['%0', '%2'], []);
    h.tmux.panes = h.tmux.panes.filter((p) => p.id !== '%2');
    await waitFor(() => !h.store.hasPane('%2'));
    expect(h.store.getPanes().map((p) => p.id)).toEqual(['%0']);
    expect(h.store.getScreen('%2')).toBeUndefined();
    const n = h.panes.length;
    await sleep(150); // capture errors for the vanished pane are swallowed, nothing more is emitted
    expect(h.panes.length).toBe(n);
  });

  it('treats a pane id with a new pid as a new pane but keeps seq increasing', async () => {
    const h = await setup(twoPanes);
    h.store.applyHook(hook('%2', 'SessionStart'));
    expect(h.pane('%2')?.kind).toBe('claude');
    h.store.setInterest('c1', ['%2'], []);
    await waitFor(() => h.store.getScreen('%2') !== undefined);
    const seq = h.store.getScreen('%2')!.seq;
    h.tmux.panes[1] = { ...h.tmux.panes[1], pid: 999 }; // respawned
    h.tmux.set('%2', shell('respawned'));
    await waitFor(() => h.pane('%2')?.kind === 'shell'); // hook state belonged to the old process
    await waitFor(() => (h.store.getScreen('%2')?.seq ?? 0) > seq);
    expect(h.store.getScreen('%2')?.lines.at(-1)).toBe('user@host project % respawned');
  });

  it('keeps the current view when list-panes fails', async () => {
    const h = await setup(twoPanes);
    h.tmux.listFails = true;
    await sleep(150);
    expect(h.store.getPanes()).toHaveLength(2);
  });
});

describe('screen polling', () => {
  it('emits screen only on change, with increasing seq', async () => {
    const h = await setup(twoPanes);
    h.store.setInterest('c1', ['%0'], []);
    await sleep(150);
    const forPane = () => h.screens.filter((s) => s.pane === '%0');
    expect(forPane()).toHaveLength(1);
    expect(h.tmux.count('%0')).toBeGreaterThan(3);

    h.tmux.set('%0', idle(undefined, 'changed'));
    await waitFor(() => forPane().length === 2);
    h.tmux.set('%0', idle(undefined, 'changed again'));
    await waitFor(() => forPane().length === 3);
    await sleep(100);
    const seqs = forPane().map((s) => s.seq);
    expect(seqs).toEqual([1, 2, 3]);
    expect(forPane()[2].lines[0]).toBe('⏺ changed again');
    expect(h.store.getScreen('%0')?.seq).toBe(3);
  });

  it('keeps ANSI in the snapshot lines', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%0', 1, '2_1_336', '✳ x')];
      t.set('%0', working());
    });
    expect(h.store.getScreen('%0')?.lines.at(-1)).toContain('\x1b[38;5;220m');
    expect(h.pane('%0')?.claude).toEqual({ state: 'working', mode: 'auto' });
  });

  it('polls by interest: live fast, preview slower, background for claude, never for idle shells', async () => {
    const h = await setup(twoPanes);
    const c0 = h.tmux.count('%0');
    await sleep(400);
    // claude pane without interest: background (150ms) -> ~2-3 captures; shell: none
    const bg = h.tmux.count('%0') - c0;
    expect(bg).toBeGreaterThanOrEqual(1);
    expect(bg).toBeLessThanOrEqual(4);
    expect(h.tmux.count('%2')).toBe(0);

    h.store.setInterest('c1', [], ['%2']);
    await sleep(10);
    expect(h.tmux.count('%2')).toBe(1); // captured immediately when interest is added
    await sleep(300);
    const preview = h.tmux.count('%2');
    expect(preview).toBeGreaterThanOrEqual(3);
    expect(preview).toBeLessThanOrEqual(8);

    h.store.setInterest('c2', ['%2'], []); // fastest interest across clients wins
    const before = h.tmux.count('%2');
    await sleep(300);
    expect(h.tmux.count('%2') - before).toBeGreaterThanOrEqual(8);

    h.store.removeClient('c1');
    h.store.removeClient('c2');
    await sleep(30);
    const stopped = h.tmux.count('%2');
    await sleep(200);
    expect(h.tmux.count('%2')).toBe(stopped);
  });

  it('never overlaps captures of the same pane', async () => {
    const h = await setup(twoPanes);
    h.tmux.delayMs = 50;
    let inFlight = 0;
    let maxInFlight = 0;
    const orig = h.tmux.capture.bind(h.tmux);
    h.tmux.capture = async (pane: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try { return await orig(pane); } finally { inFlight--; }
    };
    h.store.setInterest('c1', ['%0'], []);
    await Promise.all([h.store.refresh('%0'), h.store.refresh('%0'), sleep(200)]);
    expect(maxInFlight).toBe(1);
  });

  it('refresh waits for an in-flight capture, then captures again and returns the new snapshot', async () => {
    const h = await setup(twoPanes);
    h.tmux.delayMs = 30;
    const first = h.store.refresh('%0');
    await sleep(5);
    // The in-flight capture already read the old screen; input lands now.
    h.tmux.set('%0', idle(undefined, 'after input'));
    const snap = await h.store.refresh('%0');
    expect((await first)?.lines[0]).toBe('⏺ done');
    expect(snap?.lines[0]).toBe('⏺ after input');
    expect(snap?.seq).toBe(2);
    expect(await h.store.refresh('%9')).toBeUndefined();
  });

  it('promotes a non-claude pane whose screen looks like Claude', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%5', 1, 'node', 'some title')];
      t.set('%5', idle());
    });
    expect(h.pane('%5')?.kind).toBe('other');
    h.store.setInterest('c1', ['%5'], []);
    await waitFor(() => h.pane('%5')?.kind === 'claude');
    expect(h.pane('%5')?.claude).toEqual({ state: 'idle', mode: 'auto' });
  });
});

describe('screen-derived status and events', () => {
  it('working -> idle emits stopped (no hooks); entering a dialog emits needs_input', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%0', 1, '2_1_336', '✳ x')];
      t.set('%0', working());
    });
    h.store.setInterest('c1', ['%0'], []);
    h.tmux.set('%0', idle());
    await waitFor(() => h.pane('%0')?.claude?.state === 'idle');
    expect(h.events.map((e) => e.kind)).toEqual(['stopped']);

    h.tmux.set('%0', dialog());
    await waitFor(() => h.pane('%0')?.claude?.state === 'needs_input');
    expect(h.events.map((e) => e.kind)).toEqual(['stopped', 'needs_input']);
    // The dialog hides the status line; the last known mode sticks.
    expect(h.pane('%0')?.claude?.mode).toBe('auto');
    await sleep(100);
    expect(h.events).toHaveLength(2);
  });

  it('a single glitched frame does not change state or fire events', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%0', 1, '2_1_336', '✳ x')];
      t.set('%0', working());
    });
    const panesBefore = h.panes.length;
    h.tmux.set('%0', idle(), working('still busy'));
    h.store.setInterest('c1', ['%0'], []);
    await sleep(150);
    expect(h.events).toEqual([]);
    expect(h.pane('%0')?.claude?.state).toBe('working');
    expect(h.panes.length).toBe(panesBefore);
  });

  it('mode changes from the screen are published', async () => {
    const h = await setup(twoPanes);
    h.store.setInterest('c1', ['%0'], []);
    h.tmux.set('%0', idle('⏸ plan mode on (shift+tab to cycle)'));
    await waitFor(() => h.pane('%0')?.claude?.mode === 'plan');
    h.tmux.set('%0', idle('? for shortcuts'));
    await waitFor(() => h.pane('%0')?.claude?.mode === 'default');
  });
});

describe('alerts (P9)', () => {
  const interrupted = (): string[] =>
    ['> go', '⏺ Bash(sleep 9)', '  ⎿  Interrupted · What should Claude do instead?', '', R, '❯ ', R, '  ? for shortcuts'];
  const INTERRUPTED = { kind: 'interrupted', text: 'Interrupted · What should Claude do instead?' };

  it('an alert shows in panes once confirmed, and clears when the pane starts working', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%0', 1, '2_1_336', '✳ x')];
      t.set('%0', idle());
    });
    h.store.setInterest('c1', ['%0'], []);
    expect(h.pane('%0')?.claude?.alert).toBeUndefined();
    h.tmux.set('%0', interrupted());
    await waitFor(() => h.pane('%0')?.claude?.alert !== undefined);
    expect(h.pane('%0')?.claude).toMatchObject({ state: 'idle', alert: INTERRUPTED });
    h.tmux.set('%0', working());
    await waitFor(() => h.pane('%0')?.claude?.state === 'working');
    expect(h.pane('%0')?.claude).not.toHaveProperty('alert');
    // Gone for good once the turn ends cleanly.
    h.tmux.set('%0', idle());
    await waitFor(() => h.pane('%0')?.claude?.state === 'idle');
    expect(h.pane('%0')?.claude).not.toHaveProperty('alert');
  });

  it('a single glitched frame with an alert is not published (confirm-capture debounce)', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%0', 1, '2_1_336', '✳ x')];
      t.set('%0', idle());
    });
    const before = h.panes.length;
    h.tmux.set('%0', interrupted(), idle());
    h.store.setInterest('c1', ['%0'], []);
    await sleep(150);
    expect(h.panes.length).toBe(before);
    expect(h.pane('%0')?.claude?.alert).toBeUndefined();
  });

  it('a new alert of another kind or text replaces the old one', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%0', 1, '2_1_336', '✳ x')];
      t.set('%0', interrupted());
    });
    h.store.setInterest('c1', ['%0'], []);
    expect(h.pane('%0')?.claude?.alert).toEqual(INTERRUPTED);
    const api = interrupted();
    api[2] = '  ⎿  API Error: 529 overloaded';
    h.tmux.set('%0', api);
    await waitFor(() => h.pane('%0')?.claude?.alert?.kind === 'api_error');
    expect(h.pane('%0')?.claude?.alert?.text).toBe('API Error: 529 overloaded');
  });

  it('a limit dialog stays needs_input and carries the limit alert', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%0', 1, '2_1_336', '✳ x')];
      t.set('%0', idle());
    });
    h.store.setInterest('c1', ['%0'], []);
    h.tmux.set('%0', ["  ⎿  You've hit your limit · resets 5pm", '', ' What do you want to do?', ' ❯ 1. Stop and wait', '   2. Switch']);
    await waitFor(() => h.pane('%0')?.claude?.state === 'needs_input');
    expect(h.pane('%0')?.claude?.alert).toEqual({ kind: 'limit', text: "You've hit your limit · resets 5pm" });
  });

  it('a hook-reported active turn hides the alert the screen still shows', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%0', 1, '2_1_336', '✳ x')];
      t.set('%0', interrupted());
    });
    h.store.setInterest('c1', ['%0'], []);
    expect(h.pane('%0')?.claude?.alert).toEqual(INTERRUPTED);
    h.store.applyHook(hook('%0', 'UserPromptSubmit'));
    expect(h.pane('%0')?.claude?.state).toBe('working');
    expect(h.pane('%0')?.claude).not.toHaveProperty('alert');
  });

  it('a limit-like command line in a permission dialog is not an alert (F30)', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%0', 1, '2_1_336', '✳ x')];
      t.set('%0', idle());
    });
    h.store.setInterest('c1', ['%0'], []);
    const perm = dialog();
    perm.splice(4, 0, '   Usage limit reached'); // a second command line, chosen by the model
    h.tmux.set('%0', perm);
    await waitFor(() => h.pane('%0')?.claude?.state === 'needs_input');
    expect(h.pane('%0')?.claude).not.toHaveProperty('alert');
    expect(h.events.map((e) => e.kind)).toContain('needs_input');
    expect(h.panes.flat().some((p) => p.claude?.alert)).toBe(false);
  });

  it('a hook-reported permission prompt hides the alert the screen still shows (F30)', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%0', 1, '2_1_336', '✳ x')];
      t.set('%0', interrupted());
    });
    h.store.setInterest('c1', ['%0'], []);
    expect(h.pane('%0')?.claude?.alert).toEqual(INTERRUPTED);
    h.store.applyHook(hook('%0', 'Notification', { message: 'Claude needs your permission to use Bash' }));
    expect(h.pane('%0')?.claude?.state).toBe('needs_input');
    expect(h.pane('%0')?.claude).not.toHaveProperty('alert');
    expect(h.events.map((e) => e.kind)).toContain('needs_input');
  });
});

describe('pane positions (P9)', () => {
  it('left, top and windowActive pass through and update', async () => {
    const h = await setup((t) => {
      t.panes = [{ ...raw('%0', 1, '2_1_336', '✳ x'), left: 41, top: 12, windowActive: false }, raw('%2', 2, 'zsh', hostname())];
      t.set('%0', idle());
      t.set('%2', shell());
    });
    expect(h.pane('%0')).toMatchObject({ left: 41, top: 12, windowActive: false });
    expect(h.pane('%2')).toMatchObject({ left: 0, top: 15, windowActive: true });
    h.tmux.panes[0] = { ...h.tmux.panes[0], left: 0, windowActive: true };
    await waitFor(() => h.pane('%0')?.left === 0);
    expect(h.pane('%0')).toMatchObject({ left: 0, top: 12, windowActive: true });
  });
});

describe('zoomed window (F36)', () => {
  it('leaves out left and top for every pane of the zoomed window, and brings them back', async () => {
    const h = await setup((t) => {
      twoPanes(t);
      const other = { ...raw('%3', 1, 'zsh', hostname()), window: 2 };
      t.panes = [...t.panes.map((p) => ({ ...p, zoomed: true })), other];
    });
    for (const id of ['%0', '%2']) {
      expect(h.pane(id)).not.toHaveProperty('left');
      expect(h.pane(id)).not.toHaveProperty('top');
      expect(h.pane(id)).toMatchObject({ cols: 100, rows: 30, windowActive: true });
    }
    expect(h.pane('%3')).toMatchObject({ left: 0, top: 0 });
    h.tmux.panes = h.tmux.panes.map((p) => ({ ...p, zoomed: false }));
    await waitFor(() => h.pane('%2')?.top === 15);
    expect(h.pane('%0')).toMatchObject({ left: 0, top: 0 });
  });
});

describe('Codex panes', () => {
  const codex = ['  >_ OpenAI Codex', '', '› Type a message', '', '  ? for shortcuts'];

  it('is never claude for a codex command: not by title, screen or hooks', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%1', 1, 'codex', '⠐ demo')];
      t.set('%1', idle()); // even a screen that reads as Claude
    });
    h.store.setInterest('c1', ['%1'], []);
    await waitFor(() => h.store.getScreen('%1') !== undefined);
    h.store.applyHook(hook('%1', 'SessionStart', { sessionId: 's1' }));
    h.store.applyHook(hook('%1', 'Notification', { message: 'Claude needs your permission to use Bash' }));
    await sleep(80);
    expect(h.pane('%1')?.kind).toBe('other');
    expect(h.pane('%1')).not.toHaveProperty('claude');
    expect(h.events.filter((e) => e.kind === 'needs_input')).toEqual([]);
  });

  it('a Codex screen does not make a node pane claude', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%1', 1, 'node', 'host')];
      t.set('%1', codex);
    });
    h.store.setInterest('c1', ['%1'], []);
    await waitFor(() => h.store.getScreen('%1') !== undefined);
    await sleep(80);
    expect(h.pane('%1')?.kind).toBe('other');
  });

  it('Claude in the same pane before and after codex is still claude', async () => {
    const h = await setup((t) => {
      t.panes = [raw('%1', 1, 'zsh', 'host')];
      t.set('%1', idle());
    });
    h.store.setInterest('c1', ['%1'], []);
    await waitFor(() => h.pane('%1')?.kind === 'claude'); // started inside a shell
    h.tmux.panes[0] = { ...h.tmux.panes[0]!, command: 'codex' };
    h.tmux.set('%1', codex);
    await waitFor(() => h.pane('%1')?.kind === 'other');
    h.tmux.panes[0] = { ...h.tmux.panes[0]!, command: '2_1_346' };
    h.tmux.set('%1', idle());
    await waitFor(() => h.pane('%1')?.claude?.mode === 'auto');
    expect(h.pane('%1')?.kind).toBe('claude');
  });
});

describe('hook merge', () => {
  it('Notification(permission) -> needs_input + event; Stop -> idle + stopped', async () => {
    const h = await setup(twoPanes);
    h.store.applyHook(hook('%0', 'UserPromptSubmit', { sessionId: 's1' }));
    expect(h.pane('%0')?.claude?.state).toBe('working');
    expect(h.pane('%0')?.claude?.sessionId).toBe('s1');

    const at = Date.now();
    h.store.applyHook(hook('%0', 'Notification', { message: 'Claude needs your permission to use Bash', at }));
    expect(h.pane('%0')?.claude?.state).toBe('needs_input');
    expect(h.pane('%0')?.claude?.lastEventAt).toBe(at);
    expect(h.events).toEqual([
      { pane: '%0', kind: 'needs_input', message: 'Claude needs your permission to use Bash', at },
    ]);

    h.store.applyHook(hook('%0', 'Stop'));
    expect(h.pane('%0')?.claude?.state).toBe('idle');
    expect(h.events.map((e) => e.kind)).toEqual(['needs_input', 'stopped']);
  });

  it('UserPromptSubmit -> working until Stop; other Notifications -> notification event', async () => {
    const h = await setup(twoPanes);
    h.store.applyHook(hook('%0', 'UserPromptSubmit'));
    expect(h.pane('%0')?.claude?.state).toBe('working');
    h.store.applyHook(hook('%0', 'Notification', { message: 'Claude is waiting for your input' }));
    expect(h.pane('%0')?.claude?.state).toBe('working');
    expect(h.events.map((e) => [e.kind, e.message])).toEqual([['notification', 'Claude is waiting for your input']]);
    h.store.applyHook(hook('%0', 'Stop'));
    expect(h.pane('%0')?.claude?.state).toBe('idle');
  });

  it('the screen wins when it says working or needs_input', async () => {
    const h = await setup(twoPanes);
    h.store.setInterest('c1', ['%0'], []);
    h.tmux.set('%0', dialog());
    await waitFor(() => h.pane('%0')?.claude?.state === 'needs_input');
    h.store.applyHook(hook('%0', 'Stop')); // hook says idle, screen still shows the dialog
    expect(h.pane('%0')?.claude?.state).toBe('needs_input');
  });

  it('a permission Notification clears when the screen changes to working', async () => {
    const h = await setup(twoPanes);
    h.store.setInterest('c1', ['%0'], []);
    h.store.applyHook(hook('%0', 'Notification', { message: 'Claude needs your approval' }));
    expect(h.pane('%0')?.claude?.state).toBe('needs_input');
    h.tmux.set('%0', working());
    await waitFor(() => h.pane('%0')?.claude?.state === 'working');
    h.tmux.set('%0', idle());
    await waitFor(() => h.pane('%0')?.claude?.state === 'idle');
    // Hooks were seen for this pane, so the screen's working -> idle doesn't add a 'stopped'.
    expect(h.events.map((e) => e.kind)).toEqual(['needs_input']);
  });

  it('a confidently idle screen clears stale hook state (interrupt: no Stop hook)', async () => {
    const h = await setup(twoPanes);
    h.store.setInterest('c1', ['%0'], []);
    h.store.applyHook(hook('%0', 'UserPromptSubmit', { at: Date.now() - 5000 }));
    await waitFor(() => h.pane('%0')?.claude?.state === 'idle');
    // ...but not right after the hook, while Claude is still starting up.
    h.store.applyHook(hook('%0', 'UserPromptSubmit'));
    await sleep(100);
    expect(h.pane('%0')?.claude?.state).toBe('working');
  });

  it('hooks make a shell pane claude until SessionEnd', async () => {
    const h = await setup(twoPanes);
    expect(h.pane('%2')?.kind).toBe('shell');
    h.store.applyHook(hook('%2', 'SessionStart', { sessionId: 'abc' }));
    expect(h.pane('%2')?.kind).toBe('claude');
    expect(h.pane('%2')?.claude?.sessionId).toBe('abc');
    h.store.applyHook(hook('%2', 'SessionEnd'));
    expect(h.pane('%2')?.kind).toBe('shell');
    expect(h.pane('%2')?.claude).toBeUndefined();
  });

  it('keeps hook state for a pane that is not in the topology yet', async () => {
    const h = await setup(twoPanes);
    h.store.applyHook(hook('%7', 'UserPromptSubmit'));
    expect(h.events).toEqual([]);
    h.tmux.panes.push(raw('%7', 3, 'zsh', 'host'));
    h.tmux.set('%7', shell());
    await waitFor(() => h.store.hasPane('%7'));
    await waitFor(() => h.pane('%7')?.kind === 'claude');
    expect(h.pane('%7')?.claude?.state).toBe('working');
  });
});
