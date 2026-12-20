// Party mode logic: moods, the client-side "ready" state, the horn rate limit and the meme list.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeAlert, ClaudeState, PaneInfo, ServerMsg } from '@claudetrol/shared';
import { resolveIcon } from '../src/lib/icon';
import { parseMemeList } from '../src/lib/memes';
import { paneMood } from '../src/lib/party';
import { createReadyTracker } from '../src/lib/ready';
import { ownTracks, STATIONS, stationNotes } from '../src/lib/radio';
import { resolveSprite } from '../src/lib/style';
import { createSoundboard, HORN_GAP_MS } from '../src/lib/sound';
import { MockServer, type MockConn, type Peer } from '../src/mock/server';
import { PANE } from './fakes';

const ALERT: ClaudeAlert = { kind: 'limit', text: 'x' };

function claude(state: ClaudeState, alert?: ClaudeAlert, id = '%0'): PaneInfo {
  return { ...PANE, id, kind: 'claude', claude: { state, mode: 'default', ...(alert ? { alert } : {}) } };
}

describe('paneMood', () => {
  it('follows the pane state, with needs input above an alert and ready only when calm', () => {
    expect(paneMood(claude('working'), false)).toBe('cooking');
    expect(paneMood(claude('working', ALERT), true)).toBe('cooking');
    expect(paneMood(claude('needs_input', ALERT), true)).toBe('needs');
    expect(paneMood(claude('idle', ALERT), true)).toBe('error');
    expect(paneMood(claude('idle'), true)).toBe('ready');
    expect(paneMood(claude('idle'), false)).toBe('chill');
    expect(paneMood(PANE, true)).toBe('chill');
  });
});

describe('ready tracker', () => {
  const ids = (t: ReturnType<typeof createReadyTracker>) => [...t.get()];

  it('only primes on the first list, then marks a finished turn', () => {
    const t = createReadyTracker();
    t.update([claude('idle')], 'open');
    expect(ids(t)).toEqual([]);
    t.update([claude('working')], 'open');
    t.update([claude('idle')], 'open');
    expect(ids(t)).toEqual(['%0']);
  });

  it('counts needs_input -> idle and looks past unknown', () => {
    const t = createReadyTracker();
    t.update([claude('needs_input'), claude('working', undefined, '%1')], 'open');
    t.update([claude('idle'), claude('unknown', undefined, '%1')], 'open');
    t.update([claude('idle'), claude('idle', undefined, '%1')], 'open');
    expect(ids(t)).toEqual(['%0', '%1']);
  });

  it('does not mark a turn that ended with an alert, even after the alert goes', () => {
    const t = createReadyTracker();
    t.update([claude('working')], 'open');
    t.update([claude('idle', ALERT)], 'open');
    t.update([claude('idle')], 'open');
    expect(ids(t)).toEqual([]);
  });

  it('clears on ack, new work, needs input, an alert or the pane going away', () => {
    const t = createReadyTracker();
    const finish = () => {
      t.update([claude('working')], 'open');
      t.update([claude('idle')], 'open');
      expect(ids(t)).toEqual(['%0']);
    };
    finish();
    t.ack('%0');
    t.update([claude('idle')], 'open');
    expect(ids(t)).toEqual([]);
    for (const next of [[claude('working')], [claude('needs_input')], [claude('idle', ALERT)], []]) {
      finish();
      t.update(next, 'open');
      expect(ids(t)).toEqual([]);
    }
    finish();
    t.ackAll();
    expect(ids(t)).toEqual([]);
  });

  it('keeps its state across a reconnect and drops it on sign-out', () => {
    const t = createReadyTracker();
    t.update([claude('working')], 'open');
    t.update([], 'reconnecting');
    t.update([claude('idle')], 'open');
    expect(ids(t)).toEqual(['%0']);
    t.update([], 'unauthorized');
    expect(ids(t)).toEqual([]);
    t.update([claude('idle')], 'open');
    expect(ids(t)).toEqual([]);
  });

  it('keeps the same set and stays quiet while nothing changes', () => {
    const t = createReadyTracker();
    const seen = vi.fn();
    t.subscribe(seen);
    t.update([claude('working')], 'open');
    t.update([claude('idle')], 'open');
    const set = t.get();
    t.update([claude('idle')], 'open');
    expect(t.get()).toBe(set);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('sees the mock finish a turn from __ctMock.setState(id, "idle")', () => {
    vi.useFakeTimers();
    const server = new MockServer({ autoTick: false, six: true });
    const t = createReadyTracker();
    const peer: Peer = {
      deliver: (json) => {
        const m = JSON.parse(json) as ServerMsg;
        if (m.t === 'hello' || m.t === 'panes') t.update(m.panes, 'open');
      },
      drop: () => {},
    };
    const conn = server.accept(peer) as MockConn;
    expect(conn).toBeTruthy();
    server.setState('%5', 'working');
    server.setState('%5', 'idle');
    expect(ids(t)).toContain('%5');
    server.dispose();
    vi.useRealTimers();
  });
});

describe('six-pane mock', () => {
  it('lays out 3x2, and the default stays at four panes', () => {
    const panesOf = (six: boolean) => {
      const server = new MockServer({ autoTick: false, six });
      let panes: PaneInfo[] = [];
      server.accept({
        deliver: (json) => {
          const m = JSON.parse(json) as ServerMsg;
          if (m.t === 'hello') panes = m.panes;
        },
        drop: () => {},
      });
      server.dispose();
      return panes;
    };
    expect(panesOf(false)).toHaveLength(4);
    const six = panesOf(true);
    expect(six).toHaveLength(6);
    expect(new Set(six.map((p) => p.left)).size).toBe(3);
    expect(new Set(six.map((p) => p.top)).size).toBe(2);
    expect(new Set(six.map((p) => `${p.left},${p.top}`)).size).toBe(6);
  });
});

describe('horns', () => {
  let now = 0;
  let tones = 0;
  const param = () => ({ value: 0, setValueAtTime: () => {}, linearRampToValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} });
  const node = () => ({ connect: () => {}, gain: param() });
  const fake = () => ({
    state: 'running',
    currentTime: 0,
    destination: {},
    resume: async () => {},
    createGain: node,
    createOscillator: () => ({
      ...node(), frequency: param(), type: 'sine', stop: () => {},
      start: () => { tones++; },
    }),
  }) as unknown as AudioContext;
  const board = () => createSoundboard({ createContext: fake, now: () => now, fetch: () => Promise.reject(new Error('no')) });

  beforeEach(() => {
    now = 100_000;
    tones = 0;
  });
  afterEach(() => vi.useRealTimers());

  it('stays silent until armed, and while muted', () => {
    const b = board();
    expect(b.play('ready')).toBe(false);
    b.arm();
    expect(tones).toBeGreaterThan(0);
    b.setMuted(true);
    expect(b.play('ready')).toBe(false);
    b.setMuted(false);
    expect(b.play('ready')).toBe(true);
  });

  it('plays at most one horn per 5 s; the arming blast does not count', () => {
    const b = board();
    b.arm();
    expect(b.play('ready')).toBe(true);
    expect(b.play('needs')).toBe(false);
    now += HORN_GAP_MS - 1;
    expect(b.play('error')).toBe(false);
    now += 1;
    expect(b.play('error')).toBe(true);
  });

  it('falls back to the synth when a custom sound fails to load', async () => {
    const b = board();
    b.arm();
    tones = 0;
    expect(b.play('ready', ['/api/memes/x.mp3'])).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(tones).toBeGreaterThan(0);
  });
});

describe('parseMemeList', () => {
  it('splits images from sounds and encodes the names', () => {
    expect(parseMemeList({ ok: true, files: ['a b.GIF', 'horn.mp3', 'x.svg', '../p.png', '.h.png', 7] })).toEqual({
      images: ['/api/memes/a%20b.GIF'],
      stickers: [],
      sounds: ['/api/memes/horn.mp3'],
      radio: [],
    });
  });

  it('sets images named sticker* apart from the party art', () => {
    const list = parseMemeList({ ok: true, files: ['Sticker-1.png', 'dance.gif'] });
    expect(list.stickers).toEqual(['/api/memes/Sticker-1.png']);
    expect(list.images).toEqual(['/api/memes/dance.gif']);
  });

  it('gives nothing for anything else', () => {
    for (const body of [null, 'x', {}, { ok: false, files: ['a.png'] }, { ok: true, files: 'a.png' }]) {
      expect(parseMemeList(body)).toEqual({ images: [], stickers: [], sounds: [], radio: [] });
    }
  });
});

describe('codex and agy', () => {
  const pane = { ...PANE, kind: 'other' as const, agent: 'codex' as const };

  it('cooks while busy and turns ready when it stops', () => {
    const t = createReadyTracker();
    t.update([{ ...pane, busy: true }], 'open');
    expect(paneMood({ ...pane, busy: true }, false)).toBe('cooking');
    t.update([{ ...pane, busy: false }], 'open');
    expect(t.get().has(pane.id)).toBe(true);
    expect(paneMood({ ...pane, busy: false }, true)).toBe('ready');
  });
});

describe('resolveSprite', () => {
  const images = ['/api/memes/codex-spin.gif', '/api/memes/frog.gif'];

  it('gives each agent its own default, and prefers files named after it', () => {
    expect(resolveSprite(undefined, 'claude', [], 3)).toEqual({ builtin: 'clawd' });
    expect(resolveSprite(undefined, 'codex', [], 3)).toEqual({ builtin: 'codexbot' });
    expect(resolveSprite(undefined, 'agy', [], 3)).toEqual({ builtin: 'agy-logo' });
    expect(resolveSprite(undefined, 'codex', images, 1)).toEqual({ image: images[0] });
    expect(resolveSprite(undefined, 'claude', images, 1)).toEqual({ image: images[1] });
  });

  it('follows a choice, and ignores one that is gone', () => {
    expect(resolveSprite('snack', 'claude', images, 0)).toEqual({ builtin: 'snack' });
    expect(resolveSprite(images[0], 'agy', images, 0)).toEqual({ image: images[0] });
    expect(resolveSprite('/api/memes/gone.gif', 'agy', [], 0)).toEqual({ builtin: 'agy-logo' });
  });
});

describe('radio stations', () => {
  it('have notes in every chord of their loop', () => {
    for (const { id: station } of STATIONS) {
      for (let chord = 0; chord < 4; chord++) {
        expect(stationNotes(station, chord * (station === 'lofi' || station === 'elevator' ? 8 : 16)).length).toBeGreaterThan(0);
      }
    }
  });
});

describe('ownTracks', () => {
  it('lets a file named after a station replace its loop', () => {
    const tracks = ['/api/memes/radio-House%20clarity.mp3', '/api/memes/radio-other.mp3'];
    expect(ownTracks('house', tracks)).toEqual([tracks[0]]);
    expect(ownTracks('lofi', tracks)).toEqual([]);
    expect(ownTracks('files', tracks)).toEqual(tracks);
  });
});


describe('resolveIcon', () => {
  const stickers = ['/api/memes/sticker-a.png', '/api/memes/sticker%20b.gif'];
  it('uses your own logo image when there is one, else the built-in drawing', () => {
    expect(resolveIcon('agent:codex', ['/api/memes/codex-logo.png'], [])).toEqual({ image: '/api/memes/codex-logo.png' });
    expect(resolveIcon('agent:codex', [], [])).toEqual({ builtin: 'codexbot' });
    expect(resolveIcon('agent:claude', [], [])).toEqual({ builtin: 'clawd' });
    expect(resolveIcon('agent:agy', [], [])).toEqual({ builtin: 'agy-logo' });
  });
  it('finds a sticker by file name and shows nothing when the file is gone', () => {
    expect(resolveIcon('sticker:sticker b.gif', [], stickers)).toEqual({ image: '/api/memes/sticker%20b.gif' });
    expect(resolveIcon('sticker:sticker-gone.png', [], stickers)).toBeUndefined();
    expect(resolveIcon(undefined, [], stickers)).toBeUndefined();
  });
});
