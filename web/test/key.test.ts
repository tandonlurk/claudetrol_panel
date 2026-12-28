// The second secret of a sign-in on this Mac (SECURITY-REVIEW F18): from the sign-in page or the address bar to
// storage, and on into the requests. Node has no DOM, so the browser's parts are stubbed.
// @ts-expect-error no Node types in the web project; vitest runs in Node.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'abcdefghij_klmnopqrs-t';
const NEWER = 'ZYXWVUTSRQPONMLKJIHGFE';

let items: Map<string, string>;
let tab: Map<string, string>;
let blocked: boolean;
let url: { pathname: string; search: string; hash: string };
let replaced: string[];
/** A fresh module each test: it remembers a key that storage refused. */
let key: typeof import('../src/data/key');
let transport: typeof import('../src/data/transport').defaultTransport;

beforeEach(async () => {
  items = new Map();
  tab = new Map();
  blocked = false;
  url = { pathname: '/', search: '', hash: '' };
  replaced = [];
  const check = () => { if (blocked) throw new Error('SecurityError'); };
  const storage = (map: () => Map<string, string>) => ({
    getItem: (k: string) => { check(); return map().get(k) ?? null; },
    setItem: (k: string, v: string) => { check(); map().set(k, v); },
    removeItem: (k: string) => { check(); map().delete(k); },
  });
  vi.stubGlobal('localStorage', storage(() => items));
  vi.stubGlobal('sessionStorage', storage(() => tab));
  vi.stubGlobal('location', url);
  vi.stubGlobal('history', { state: null, replaceState: (_s: unknown, _t: string, to: string) => { replaced.push(to); url.hash = ''; } });
  await load();
});
afterEach(() => vi.unstubAllGlobals());

/** A page load: module state is gone, storage stays. */
async function load() {
  vi.resetModules();
  key = await import('../src/data/key');
  transport = (await import('../src/data/transport')).defaultTransport;
}

const boot = (hash: string) => { url.hash = hash; key.takeKey(); };
const save = (k: string) => items.set('ct_key', k);

describe('takeKey', () => {
  it('moves the key out of the address bar, keeping the path and query, and saves nothing yet', () => {
    url.search = '?x=1';
    save(KEY);
    boot(`#k=${NEWER}`);
    expect(key.candidateKey()).toBe(NEWER);
    expect(key.currentKey()).toBe(KEY);
    expect([...tab.values()]).toEqual([NEWER]);
    expect(replaced).toEqual(['/?x=1']);
  });

  it('removes a malformed key and takes no candidate from it', () => {
    save(KEY);
    for (const hash of ['#k=', '#k=short', '#k=has spaces in the value here', `#k=${'a'.repeat(5000)}`, '#k=%00%00%00%00%00%00%00%00']) {
      boot(hash);
      expect(key.candidateKey(), hash).toBeUndefined();
      expect(key.currentKey(), hash).toBe(KEY);
      expect(url.hash).toBe('');
    }
  });

  it('leaves the app\'s own routes alone', () => {
    for (const hash of ['', '#/', '#/pane/%251']) boot(hash);
    expect(replaced).toEqual([]);
  });

  it('ignores a stored value that could not go into a header', () => {
    save('bad value\n');
    tab.set('ct_key_new', 'bad value\n');
    expect(key.currentKey()).toBeUndefined();
    expect(key.candidateKey()).toBeUndefined();
  });
});

describe('transport', () => {
  const stubFetch = (status: number) => {
    const mock = vi.fn(async (_u: string, _i?: RequestInit) =>
      new Response(status === 204 ? null : JSON.stringify({ ok: true }), { status }));
    vi.stubGlobal('fetch', mock);
    return () => mock.mock.calls.at(-1)![1]!.headers as Record<string, string>;
  };

  function stubSocket(): unknown[][] {
    const made: unknown[][] = [];
    vi.stubGlobal('WebSocket', class { constructor(...args: unknown[]) { made.push(args); } });
    return made;
  }

  /** /api/session as a loopback server answers it: 200 only for `works`. Returns the keys it was sent. */
  function stubSession(works: string | undefined, otherwise = 401) {
    const sent: (string | undefined)[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init?: RequestInit) => {
      const given = (init!.headers as Record<string, string>)['x-claudetrol-key'];
      sent.push(given);
      return new Response(JSON.stringify({ ok: true }), { status: given === works ? 200 : otherwise });
    }));
    return sent;
  }

  it('the first check reads the fragment before it sends, saves a key that works, and uses it on the socket', async () => {
    url.hash = `#k=${KEY}`;
    const sent = stubSession(KEY);
    const answer = transport.checkSession();
    expect(url.hash).toBe(''); // before anything else can run
    await expect(answer).resolves.toMatchObject({ status: 'ok' });
    expect(sent).toEqual([KEY]);
    expect(items.get('ct_key')).toBe(KEY);
    expect(tab.size).toBe(0);
    const made = stubSocket();
    transport.createSocket('ws://x/ws');
    expect(made).toEqual([['ws://x/ws', ['claudetrol', `claudetrol.key.${KEY}`]]]);
  });

  it('the store\'s start takes it, so the app can\'t boot without', async () => {
    const { createStore } = await import('../src/data/store');
    url.hash = `#k=${KEY}`;
    const sent = stubSession(KEY);
    stubSocket();
    const store = createStore();
    store.start();
    expect(url.hash).toBe('');
    expect(sent).toEqual([KEY]);
    store.stop();
  });

  it('a junk fragment leaves a working key alone (F100)', async () => {
    save(KEY);
    url.hash = `#k=${NEWER}`;
    const sent = stubSession(KEY);
    await expect(transport.checkSession()).resolves.toMatchObject({ status: 'ok' });
    expect(sent).toEqual([NEWER, KEY]);
    expect(items.get('ct_key')).toBe(KEY);
    expect(tab.size).toBe(0);
  });

  it('is signed out only when neither key works', async () => {
    save(KEY);
    url.hash = `#k=${NEWER}`;
    const sent = stubSession('neither');
    await expect(transport.checkSession()).resolves.toEqual({ status: 'unauthorized' });
    expect(sent).toEqual([NEWER, KEY]);
    expect(items.size + tab.size).toBe(0);
  });

  it('a network error, 429 or 5xx loses neither key', async () => {
    save(KEY);
    url.hash = `#k=${NEWER}`;
    for (const status of [429, 500, 502]) {
      stubSession('neither', status);
      await transport.checkSession();
    }
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network'); }));
    await transport.checkSession();
    expect([items.get('ct_key'), key.candidateKey()]).toEqual([KEY, NEWER]);
  });

  it('a reload while the check is unanswered still has the candidate', async () => {
    url.hash = `#k=${NEWER}`;
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    void transport.checkSession();
    await load();
    const sent = stubSession(NEWER);
    await transport.checkSession();
    expect(sent).toEqual([NEWER]);
    expect(items.get('ct_key')).toBe(NEWER);
  });

  it('keeps the key in memory when storage is blocked', async () => {
    blocked = true;
    url.hash = `#k=${KEY}`;
    stubSession(KEY);
    await transport.checkSession();
    expect(key.currentKey()).toBe(KEY);
    key.forgetKey(KEY);
    expect(key.currentKey()).toBeUndefined();
  });

  it('connects as before without one', async () => {
    const sent = stubFetch(200);
    await transport.checkSession();
    expect(sent()).toEqual({ accept: 'application/json' });
    const made = stubSocket();
    transport.createSocket('ws://x/ws');
    expect(made).toEqual([['ws://x/ws']]);
  });

  it('a 401 and a sign out remove it', async () => {
    save(KEY);
    stubFetch(401);
    await transport.checkSession();
    expect(key.currentKey()).toBeUndefined();
    save(KEY);
    const sent = stubFetch(204);
    await transport.logout();
    expect(sent()['x-claudetrol-key']).toBe(KEY);
    expect(key.currentKey()).toBeUndefined();
  });

  it('a sign out the server can\'t match to the session is a failure, not a sign out (F101)', async () => {
    save(KEY);
    stubFetch(409);
    await expect(transport.logout()).resolves.toMatchObject({ status: 'error', error: expect.stringContaining('still live') });
    expect(key.currentKey()).toBe(KEY);
    stubFetch(401); // it had really ended
    await expect(transport.logout()).resolves.toEqual({ status: 'ok' });
  });

  it('a 401 doesn\'t remove the key of a sign-in another tab made meanwhile', async () => {
    save(KEY);
    vi.stubGlobal('fetch', vi.fn(async () => { save(NEWER); return new Response(null, { status: 401 }); }));
    await transport.checkSession();
    expect(key.currentKey()).toBe(NEWER);
  });

  // The sign-in page is a plain script on the server's side; this is what keeps its storage name ours (F106).
  it('reads the key the sign-in page saves, which then goes to / with no fragment', async () => {
    let tap = async () => {};
    const button = { addEventListener: (_t: string, f: () => Promise<void>) => { tap = f; } };
    const went: string[] = [];
    const run = () => new Function('document', 'location', 'fetch', readFileSync('../server/src/signin-client.js', 'utf8'))(
      { getElementById: () => button }, { search: '?code=c', replace: (to: string) => went.push(to) },
      async () => new Response(JSON.stringify({ location: `/#k=${KEY}` })));
    run();
    await tap();
    expect(went).toEqual(['/']);
    expect(key.currentKey()).toBe(KEY);
    blocked = true; // storage refuses: the fragment carries it
    run();
    await tap();
    expect(went).toEqual(['/', `/#k=${KEY}`]);
  });
});
