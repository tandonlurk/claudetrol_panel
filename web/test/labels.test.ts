import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION, type PaneInfo } from '@claudetrol/shared';
import { paneLabel, paneTarget } from '../src/controls/util';
import { cleanPane } from '../src/lib/bidi';
import { groupWindows } from '../src/lib/layoutMap';
import { connectStore } from './fakes';

const pane = (over: Partial<PaneInfo> = {}): PaneInfo => ({
  id: '%3', target: '0:1.3', session: '0', window: 1, index: 3, title: '✳ Fix the tests',
  cwd: '/Users/me/dev/app', command: 'claude', kind: 'claude', cols: 100, rows: 30, active: false,
  ...over,
});

describe('toast labels (F17)', () => {
  it('shows the target beside the title the program set', () => {
    const p = pane();
    const label = paneLabel(p, p.id);
    expect(label).toBe('Fix the tests');
    expect(paneTarget(p, label)).toBe('0:1.3');
  });

  it("a title copying another pane's target still gets the real target", () => {
    const p = pane({ title: '0:1.1' });
    const label = paneLabel(p, p.id);
    expect(label).toBe('0:1.1');
    expect(paneTarget(p, label)).toBe('0:1.3');
  });

  it('shows the target once when the label already is the target', () => {
    const p = pane({ title: '✳ ' });
    const label = paneLabel(p, p.id);
    expect(label).toBe('0:1.3');
    expect(paneTarget(p, label)).toBeUndefined();
  });

  it('an unknown pane: its id, no target', () => {
    expect(paneLabel(undefined, '%9')).toBe('%9');
    expect(paneTarget(undefined, '%9')).toBeUndefined();
  });
});

describe('bidi controls in what the server sends (F28, F38)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const RLO = '\u202E';
  const hostile = pane({
    session: `a${RLO}2:dorp`, target: `a${RLO}2:dorp:1.3`, title: `✳ run ${RLO}hs.txt`,
    cwd: `/tmp/photo${RLO}gpj.sh`, command: `\u2067vim`,
    claude: { state: 'idle', mode: 'default', alert: { kind: 'limit', text: `limit ${RLO}reached` } },
  });

  it('drops them from text, and spells them out where they identify a pane', () => {
    const p = cleanPane(hostile);
    expect(p.title).toBe('✳ run hs.txt');
    expect(p.cwd).toBe('/tmp/photogpj.sh');
    expect(p.command).toBe('vim');
    expect(p.claude?.alert?.text).toBe('limit reached');
    expect(p.session).toBe('a<U+202E>2:dorp');
    expect(p.target).toBe('a<U+202E>2:dorp:1.3');
    expect(JSON.stringify(p)).not.toMatch(/\p{Bidi_Control}/u);
  });

  it('keeps two sessions that differ only by a control in two windows', () => {
    const groups = groupWindows([cleanPane(pane({ session: 'a' })), cleanPane(pane({ id: '%4', session: `a${RLO}` }))]);
    expect(groups).toHaveLength(2);
  });

  it('keeps emoji sequences in a title', () => {
    const title = '\u{1F469}‍\u{1F4BB} ✳️';
    expect(cleanPane(pane({ title })).title).toBe(title);
  });

  it('cleans pane lists, event messages and ack errors as they arrive', async () => {
    const { store, sockets } = await connectStore();
    const socket = sockets[0]!;
    socket.deliver({ t: 'panes', panes: [hostile] });
    expect(store.getState().panes).toEqual([cleanPane(hostile)]);
    socket.deliver({ t: 'hello', protocol: PROTOCOL_VERSION, serverVersion: 'test', panes: [hostile] });
    expect(store.getState().panes).toEqual([cleanPane(hostile)]);

    const messages: (string | undefined)[] = [];
    store.onEvent((ev) => messages.push(ev.message));
    socket.deliver({ t: 'event', pane: '%3', kind: 'notification', message: `ok ${RLO}txt`, at: 1 });
    expect(messages).toEqual(['ok txt']);

    const sent = store.sendKeys('%3', ['Enter']);
    socket.deliver({ t: 'ack', id: sent.id, ok: false, error: `no ${RLO}pane` });
    expect((await sent.ack).error).toBe('no pane');
    store.stop();
  });
});
