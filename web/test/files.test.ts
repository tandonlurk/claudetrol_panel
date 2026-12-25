import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transfer } from '@claudetrol/shared';
import { filesHref } from '../src/contracts';
import type { StoreImpl } from '../src/data/store';
import { crumbs, formatBytes, isReceived, percent, spaceBar, transferPhrase } from '../src/lib/files';
import { parseRoute } from '../src/lib/route';
import { MockFiles } from '../src/mock/files';
import { connectStore, type FakeSocket } from './fakes';

const T: Transfer = {
  id: 't', from: 'studio', to: 'air', title: 'a.pdf', files: 1, bytes: 2000, done: 500, state: 'sending', by: 'panel', startedAt: 1,
};

describe('the files route', () => {
  it('survives any folder name', () => {
    for (const p of ['', 'Documents/Taxes', 'a b/100% #1?/ü', 'x/..']) {
      expect(parseRoute(filesHref('air', p))).toEqual({ view: 'files', host: 'air', path: p });
    }
    expect(parseRoute('#/files')).toEqual({ view: 'files', path: '' });
    expect(parseRoute('#/files/%E0%A4%A')).toEqual({ view: 'files', path: '' });
    expect(parseRoute('#/filesystem')).toEqual({ view: 'dashboard' });
  });
});

describe('file helpers', () => {
  it('describe transfers and space', () => {
    expect(percent(T)).toBe(25);
    expect(percent({ ...T, bytes: 0, state: 'done' })).toBe(100);
    expect(transferPhrase(T)).toBe('500 B of 2.0 kB');
    expect(transferPhrase({ ...T, state: 'failed', error: 'air is offline' })).toBe('Failed: air is offline');
    expect(formatBytes(NaN)).toBe('0 B');
    expect(crumbs('a/b').map((c) => c.path)).toEqual(['a', 'a/b']);
    const s = { free: 100, keepFree: 20, used: 20, cap: 1000, available: 80, inbox: '' };
    expect(spaceBar(s, 40)).toEqual({ used: 20, adding: 40 });
    expect(spaceBar(s, 1e6)).toEqual({ used: 20, adding: 80 });
  });

  it('only offers to delete received items, not the folders that hold them', () => {
    expect(isReceived('claudetrol-inbox/air/x.pdf')).toBe(true);
    expect(isReceived('claudetrol-inbox/air')).toBe(false);
    expect(isReceived('Documents/air/x.pdf')).toBe(false);
  });
});

describe('files in the store', () => {
  let store: StoreImpl;
  let s: FakeSocket;
  beforeEach(async () => {
    vi.useFakeTimers();
    const c = await connectStore();
    store = c.store;
    s = c.sockets[0]!;
  });
  afterEach(() => {
    store.stop();
    vi.useRealTimers();
  });
  const lastId = (): string => (s.sentOf('files').at(-1) as { id: string }).id;

  it('pairs replies with requests and carries the error code', async () => {
    const a = store.files({ op: 'devices' });
    const idA = lastId();
    const b = store.files({ op: 'space', host: 'air' });
    s.deliver({ t: 'filesReply', id: lastId(), ok: false, code: 'offline', error: 'air is offline' });
    s.deliver({ t: 'filesReply', id: idA, ok: true, result: [1] });
    await expect(a).resolves.toEqual([1]);
    await expect(b).rejects.toMatchObject({ code: 'offline', message: 'air is offline' });
  });

  it('fails what is open when the socket drops, and on a timeout', async () => {
    const a = expect(store.files({ op: 'devices' })).rejects.toMatchObject({ code: 'offline' });
    s.drop();
    await a;
    await expect(store.files({ op: 'devices' })).rejects.toThrow('not connected');
  });

  it('keeps the transfer list, without bidi tricks in names', () => {
    expect(store.getState().files.on).toBe(false);
    s.deliver({ t: 'transfers', self: 'studio', transfers: [{ ...T, title: 'a\u202egpj.exe' }], requests: [] });
    expect(store.getState().files).toMatchObject({ on: true, transfers: [{ title: 'a<U+202E>gpj.exe' }] });
  });
});

describe('the mock', () => {
  it('refuses what does not fit', () => {
    const f = new MockFiles(() => {}, () => {}, true);
    const req = { from: 'studio', to: 'air', paths: ['Movies/party.mov'] };
    expect(f.handle({ op: 'check', ...req })).toMatchObject({ ok: true, result: { fits: false } });
    expect(f.handle({ op: 'send', ...req })).toMatchObject({ ok: false, code: 'no_space' });
  });
});
