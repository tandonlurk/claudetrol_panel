// P20: pairing two Macs. Real listeners on this machine, with a stand-in for multicast: an agent's shell may be denied it.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PairState } from '@claudetrol/shared';
import { createFinder, parseAnnouncement, type FinderOptions } from '../src/link/discovery';
import { createPairing, type PairingInternals } from '../src/link/pairing';
import { commitment, newKeyPair, session, type Session } from '../src/link/pairing-crypto';
import type { Paired, Pairing, PairingOptions } from '../src/link/types';
import type { MulticastOptions } from '../src/multicast';

/** What createFinder opened, for the tests to feed. Everything else here brings its own finder. */
const fakeNet = vi.hoisted(() => ({ opts: undefined as unknown, sent: [] as string[], works: true }));
vi.mock('../src/multicast', async (real) => ({
  ...await real<typeof import('../src/multicast')>(),
  openMulticast: async (o: unknown) => {
    fakeNet.opts = o;
    return fakeNet.works ? { send: (m: Buffer) => { fakeNet.sent.push(m.toString()); }, stop() {} } : undefined;
  },
}));

const LOCAL = '127.0.0.1';
const FAST = { pollMs: 20, stepMs: 500, silenceMs: 400, lingerMs: 300, peopleMs: 4000, quietMs: 0 };

/** Everyone with the screen open, instead of multicast. */
const air = new Map<string, FinderOptions>();
const find: NonNullable<PairingInternals['find']> = (o) => {
  air.set(o.id, o);
  for (const x of air.values()) x.onChange();
  return {
    list: () => [...air.values()].filter((x) => x.id !== o.id).map(({ id, name, port }) => ({ id, name, port, ip: LOCAL })),
    blocked: () => false,
    stop: () => { air.delete(o.id); },
  };
};

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const f of cleanup.splice(0)) f();
  air.clear();
});

interface Mac { p: Pairing; paired: Paired[]; steps: string[]; port: () => number; s: () => PairState }
function mac(name: string, over: Partial<PairingOptions> = {}, timing: Partial<typeof FAST> & { openMs?: number } = {}, extra: PairingInternals = {}): Mac {
  const paired: Paired[] = [];
  const steps: string[] = [];
  const p = createPairing({
    name, address: () => ({ url: `https://${name}.trycloudflare.com`, at: 1000 }), onPaired: (x) => { paired.push(x); }, ...over,
  }, { timing: { ...FAST, ...timing }, find, isLocal: () => true, ...extra });
  p.onChange(() => { const s = p.state()?.step ?? 'closed'; if (steps.at(-1) !== s) steps.push(s); });
  cleanup.push(() => p.close());
  let last = 0;
  return {
    p, paired, steps,
    port: () => (last = [...air.values()].find((x) => x.name === name)?.port ?? last),
    s: () => p.state()!,
  };
}
async function both(a = mac('studio'), b = mac('air')): Promise<[Mac, Mac]> {
  await Promise.all([a.p.open(), b.p.open()]);
  a.port(); b.port();
  return [a, b];
}
const pick = (a: Mac, name: string): void => a.p.add(a.s().found.find((f) => f.name === name)!.id);
/** The person taps yes under the code they see. */
const yes = (m: Mac): void => m.p.confirm(m.s().code!);
const at = (m: Mac, step: PairState['step']): Promise<void> => vi.waitFor(() => { expect(m.p.state()?.step).toBe(step); }, 3000);

const listening = (port: number): Promise<boolean> => new Promise((resolve) => {
  const s = net.connect(port, LOCAL, () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
});
const gone = (port: number): Promise<void> => vi.waitFor(async () => { expect(await listening(port)).toBe(false); }, 3000);

interface Answer { status: number; body: Record<string, unknown> }
function post(port: number, path: string, body: object | string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: LOCAL, port, path, method: 'POST', agent: false, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let s = '';
      res.on('data', (d) => { s += d; });
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(s || '{}') as Answer['body'] }));
    });
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}
const b64 = (b: Buffer): string => b.toString('base64url');
const raw = (v: unknown): Buffer => Buffer.from(v as string, 'base64url');

/** Asks like a Mac would, by hand. */
async function byHand(port: number, name = 'hand'): Promise<{ id: string; s: Session; say: (v: object) => Promise<Answer>; box: (v: object) => Promise<Answer> }> {
  const keys = newKeyPair();
  const nonce = randomBytes(32);
  const hello = await post(port, '/pair/hello', { v: 1, name, key: b64(keys.publicKey) });
  expect(hello).toMatchObject({ status: 200 });
  const id = hello.body.attempt as string;
  const theirs = raw(hello.body.key);
  const nb = raw((await post(port, '/pair/nonce', { attempt: id, nonce: b64(nonce) })).body.nonce);
  expect(commitment({ publicKey: theirs, nonce: nb }, keys.publicKey).equals(raw(hello.body.commit))).toBe(true);
  const s = session({ name, publicKey: keys.publicKey, nonce }, { name: hello.body.name as string, publicKey: theirs, nonce: nb }, keys.shared(theirs), 'a');
  const box = (v: object): Promise<Answer> => post(port, '/pair/say', { attempt: id, box: s.seal(v) });
  return { id, s, box, say: async (v) => { const r = await box(v); return { ...r, body: s.open(r.body.box) ?? r.body }; } };
}

describe('two Macs', () => {
  it('find each other, show one code, and share a secret once both people said yes', async () => {
    const [a, b] = await both();
    expect(a.s()).toMatchObject({ step: 'looking', found: [{ name: 'air' }] });
    expect(a.s().closesIn).toBeGreaterThan(299_000);
    pick(a, 'air');
    expect(a.s()).toMatchObject({ step: 'connecting', role: 'adding', mac: 'air' });
    await Promise.all([at(a, 'compare'), at(b, 'compare')]);
    expect(a.s().code).toMatch(/^\d{6}$/);
    expect(b.s()).toMatchObject({ role: 'added', mac: 'studio', code: a.s().code });

    yes(a);
    expect(a.s().step).toBe('waiting');
    await new Promise((r) => setTimeout(r, 100));
    expect([a.paired, b.paired]).toEqual([[], []]); // air's person hasn't answered
    yes(b);
    await Promise.all([at(a, 'done'), at(b, 'done')]);

    expect(a.paired).toHaveLength(1);
    expect(b.paired).toHaveLength(1);
    const [x, y] = [a.paired[0]!, b.paired[0]!];
    expect(x).toMatchObject({ name: 'air', role: 'adding', address: { url: 'https://air.trycloudflare.com', at: 1000 } });
    expect(y).toMatchObject({ name: 'studio', role: 'added', address: { url: 'https://studio.trycloudflare.com', at: 1000 } });
    expect(x.id).toMatch(/^[0-9a-f]{32}$/);
    expect(x.key).toMatch(/^[0-9a-f]{64}$/);
    expect([y.id, y.key]).toEqual([x.id, x.key]);
    expect(a.steps).toEqual(['looking', 'connecting', 'compare', 'waiting', 'done']);
    expect(b.steps).toEqual(['looking', 'compare', 'waiting', 'done']);
    await Promise.all([gone(a.port()), gone(b.port())]);
  });

  it('it does not matter who says yes first, and another pairing gets another secret', async () => {
    const [a, b] = await both();
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      await Promise.all([a.p.open(), b.p.open()]);
      pick(a, 'air');
      await at(b, 'compare');
      yes(b);
      await at(a, 'compare');
      yes(a);
      yes(a); // a double tap
      await Promise.all([at(a, 'done'), at(b, 'done')]);
      ids.push(a.paired[i]!.id, a.paired[i]!.key);
    }
    expect(new Set(ids).size).toBe(4);
  });

  it('cleans the names, and shows the one the code vouches for', async () => {
    const [a, b] = await both(mac('studio'), mac(`a\u202eir\n${'x'.repeat(100)}`));
    for (const o of air.values()) if (o.name !== 'studio') o.name = 'a lie in the packet';
    pick(a, 'a lie in the packet');
    await at(a, 'compare');
    expect(a.s().mac).toBe(`a ir ${'x'.repeat(27)}`);
    expect(b.s().code).toBe(a.s().code);
  });

  it('reports a change once, not on every packet', async () => {
    const [a] = await both();
    let n = 0;
    a.p.onChange(() => { n++; });
    for (const o of air.values()) for (let i = 0; i < 5; i++) o.onChange();
    expect(n).toBe(0);
  });
});

describe('saying no', () => {
  it('the asked Mac refuses: the other hears it, and has to wait before it asks again', async () => {
    const [a, b] = await both();
    pick(a, 'air');
    await at(a, 'compare');
    yes(a);
    await at(b, 'compare');
    b.p.cancel();
    expect(b.s()).toMatchObject({ step: 'looking', found: [{ name: 'studio' }] });
    await at(a, 'failed');
    expect(a.s().error).toBe('air didn’t allow it, so nothing was added.');
    await a.p.open();
    pick(a, 'air');
    await at(a, 'failed');
    expect(a.s().error).toMatch(/Try again in [123] seconds?\.$/);
    expect([a.paired, b.paired]).toEqual([[], []]);
  });

  it('the asking Mac cancels: the other one says so, whether somebody had said yes there or not', async () => {
    const [a, b] = await both();
    pick(a, 'air');
    await at(b, 'compare');
    a.p.cancel();
    expect(a.s().step).toBe('looking');
    await at(b, 'failed');
    expect(b.s().error).toContain('It was cancelled on studio');

    const [c, d] = await both(mac('mini'), mac('pro'));
    pick(c, 'pro');
    await at(d, 'compare');
    yes(d);
    await at(c, 'compare');
    c.p.cancel();
    await at(d, 'failed');
    expect(d.s().error).toContain('It was cancelled on mini, so nothing was added.');
    expect(d.paired).toEqual([]);
    await gone(d.port());
  });

  it('closing tells the other Mac, then nothing listens', async () => {
    const [a, b] = await both();
    pick(a, 'air');
    await at(a, 'compare');
    b.p.close();
    expect(b.p.state()).toBeUndefined();
    await at(a, 'failed');
    expect(a.s().error).toContain('was closed on air');
    await gone(b.port());

    const [c, d] = await both(mac('mini'), mac('pro'));
    pick(c, 'pro');
    await at(d, 'compare');
    c.p.close();
    await at(d, 'failed');
    await gone(c.port());
  });

  it('closes by itself, and opening again prolongs it', async () => {
    const a = mac('studio', {}, { openMs: 300 });
    await a.p.open();
    a.port();
    await new Promise((r) => setTimeout(r, 200));
    await a.p.open();
    await new Promise((r) => setTimeout(r, 200));
    expect(a.p.state()?.step).toBe('looking');
    await vi.waitFor(() => expect(a.p.state()).toBeUndefined());
    expect(a.steps.at(-1)).toBe('closed');
    await gone(a.port());
  });

  it('closed while it was opening, it stays closed', async () => {
    const a = mac('studio');
    const opening = a.p.open();
    a.p.close();
    await opening;
    expect(a.p.state()).toBeUndefined();
    expect(air.size).toBe(0);
  });
});

describe('when something goes wrong', () => {
  it('nobody answers', async () => {
    const [a, b] = await both(mac('studio', {}, { peopleMs: 200 }), mac('air'));
    pick(a, 'air');
    await at(a, 'failed');
    expect(a.s().error).toMatch(/^Nobody answered here in time/);
    await at(b, 'failed');
    expect(b.s().error).toBe('Nobody answered on studio in time. Try again.');

    const [c, d] = await both(mac('mini'), mac('pro', {}, { peopleMs: 200 }));
    pick(c, 'pro');
    await at(c, 'compare');
    yes(c);
    await at(c, 'failed');
    expect(c.s().error).toBe('Nobody answered on pro in time. Try again.');
    expect(d.s().error).toMatch(/^Nobody answered here in time/);
  });

  it('the other Mac vanishes', async () => {
    const [, b] = await both();
    const h = await byHand(b.port());
    await at(b, 'compare');
    await at(b, 'failed'); // silence
    expect(b.s().error).toBe('hand stopped answering, so nothing was added. Try again.');

    const [c, d] = await both(mac('mini'), mac('pro'));
    const g = await byHand(d.port());
    yes(d);
    await g.say({ n: 1, say: 'wait' });
    await at(d, 'failed');
    expect(d.s().error).toBe('hand stopped answering, so nothing was added. Try again.');
    expect(c.s().step).toBe('looking');
  });

  it('it cannot be reached', async () => {
    const [a] = await both();
    for (const o of air.values()) if (o.name === 'air') o.port = 1;
    pick(a, 'air');
    await at(a, 'failed');
    expect(a.s().error).toMatch(/^Couldn’t reach air\./);
    expect(() => a.p.add('x')).toThrow(/isn’t there any more/);
  });

  it('saving fails on the asked Mac: both show it', async () => {
    const [a, b] = await both(mac('studio'), mac('air', { onPaired: () => { throw new Error('Disk is full.'); } }));
    pick(a, 'air');
    await at(b, 'compare');
    yes(b);
    await at(a, 'compare');
    yes(a);
    await Promise.all([at(a, 'failed'), at(b, 'failed')]);
    expect(b.s().error).toBe('Disk is full.');
    expect(a.s().error).toBe('air couldn’t finish, so it wasn’t added. Try again.');
    expect(a.paired).toEqual([]);
  });

  it('saving fails on the asking Mac: both show it', async () => {
    const [a, b] = await both(mac('studio', { onPaired: () => { throw new Error('Disk is full.'); } }));
    pick(a, 'air');
    await at(b, 'compare');
    yes(b);
    await at(a, 'compare');
    yes(a);
    await Promise.all([at(a, 'failed'), at(b, 'failed')]);
    expect(a.s().error).toBe('Disk is full.');
    expect(b.s().error).toBe('studio couldn’t finish, so it wasn’t added. Try again.');
  });

  it('without a tunnel, on either side', async () => {
    const [a, b] = await both(mac('studio', { address: () => undefined }), mac('air'));
    expect(() => pick(a, 'air')).toThrow('This Mac has no tunnel yet.');
    expect(a.s().step).toBe('looking');
    pick(b, 'studio');
    await at(b, 'failed');
    expect(b.s().error).toMatch(/^studio has no tunnel yet\./);
    expect(a.s().step).toBe('looking');
  });

  it('both tap Add at once', async () => {
    const [a, b] = await both();
    pick(a, 'air');
    pick(b, 'studio');
    await Promise.all([at(a, 'failed'), at(b, 'failed')]);
    expect(a.s().error).toBe('air was adding this Mac at the same moment. Tap Add on one of them only.');
  });

  it('there is nothing to confirm', async () => {
    const [a] = await both();
    expect(() => a.p.confirm('123456')).toThrow('That request is over.');
    a.p.cancel();
    expect(a.s().step).toBe('looking');
  });
});

describe('somebody else on the network', () => {
  it('in the middle, gets two different codes', async () => {
    // The best it can do: a full exchange with each Mac, passing on the names.
    let toAir: Awaited<ReturnType<typeof byHand>> | undefined;
    const keys = newKeyPair();
    const nonce = randomBytes(32);
    const b = mac('air');
    await b.p.open();
    const middle = http.createServer((req, res) => {
      let s = '';
      req.on('data', (d) => { s += d; });
      req.on('end', () => void (async () => {
        const v = JSON.parse(s) as Record<string, string>;
        const out = (o: object): void => void res.end(JSON.stringify(o));
        if (req.url === '/pair/hello') return out({ attempt: 'm', name: 'air', key: b64(keys.publicKey), commit: b64(commitment({ publicKey: keys.publicKey, nonce }, raw(v.key))) });
        if (req.url === '/pair/nonce') { toAir = await byHand(b.port(), 'studio'); return out({ nonce: b64(nonce) }); }
      })());
    });
    await new Promise<void>((r) => middle.listen(0, LOCAL, r));
    cleanup.push(() => middle.close());
    const a = mac('studio');
    await a.p.open();
    air.set('m', { id: 'm', name: 'air', port: (middle.address() as AddressInfo).port, onChange() {} });
    a.p.add('m');
    await Promise.all([at(a, 'compare'), at(b, 'compare')]);
    expect([a.s().mac, b.s().mac]).toEqual(['air', 'studio']);
    expect(b.s().code).toBe(toAir!.s.code);
    expect(a.s().code).not.toBe(b.s().code); // one in a million it does
  });

  it('cannot reveal another nonce than it promised', async () => {
    const keys = newKeyPair();
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => res.end(JSON.stringify(req.url === '/pair/hello'
        ? { attempt: 'x', name: 'air', key: b64(keys.publicKey), commit: b64(randomBytes(32)) } : { nonce: b64(randomBytes(32)) })));
    });
    await new Promise<void>((r) => server.listen(0, LOCAL, r));
    cleanup.push(() => server.close());
    const a = mac('studio');
    await a.p.open();
    air.set('x', { id: 'x', name: 'air', port: (server.address() as AddressInfo).port, onChange() {} });
    a.p.add('x');
    await at(a, 'failed');
    expect(a.s().error).toMatch(/interfered, so nothing was added/);
    expect(a.steps).not.toContain('compare');
  });

  it('cannot replay, reorder or forge a message, nor say yes for the person', async () => {
    const [, b] = await both();
    const h = await byHand(b.port());
    // Not twice: with our nonce known, a second one could choose the digits.
    expect((await post(b.port(), '/pair/nonce', { attempt: h.id, nonce: b64(randomBytes(32)) })).status).toBe(409);
    expect((await h.say({ n: 5, say: 'wait' })).body).toEqual({ n: 5, say: 'wait' });
    for (const n of [5, 4, -1, 1.5, '6', undefined]) expect((await h.box({ n, say: 'yes', url: 'https://x.example', at: 1 })).status).toBe(409);
    const other = await byHandSession();
    expect((await post(b.port(), '/pair/say', { attempt: h.id, box: other.seal({ n: 99, say: 'no' }) })).status).toBe(409);
    // A message sent back to its sender doesn't open: each direction has its own key.
    const echo = (await h.box({ n: 6, say: 'wait' })).body.box;
    expect((await post(b.port(), '/pair/say', { attempt: h.id, box: echo })).status).toBe(409);
    expect((await h.say({ n: 7, say: 'yes', url: 'https://x.example', at: 1 })).body).toEqual({ n: 7, say: 'wait' });
    expect((await h.say({ n: 8, say: 'done' })).body).toEqual({ n: 8, say: 'wait' });
    expect(b.s()).toMatchObject({ step: 'compare', code: h.s.code });
    expect(b.paired).toEqual([]);
  });

  it('gets no link without a real address', async () => {
    const [, b] = await both();
    const h = await byHand(b.port());
    yes(b);
    let n = 0;
    for (const bad of [{}, { url: 'ftp://x', at: 1 }, { url: 'https://x.example', at: 'x' }, { url: `https://${'x'.repeat(300)}.example`, at: 1 }]) {
      expect((await h.say({ n: ++n, say: 'yes', ...bad })).body).toMatchObject({ say: 'wait' });
    }
    expect(b.paired).toEqual([]);
    expect((await h.say({ n: ++n, say: 'yes', url: 'https://x.example/path?q', at: 7 })).body).toEqual({ n, say: 'yes', url: 'https://air.trycloudflare.com', at: 1000 });
    expect(b.paired).toMatchObject([{ name: 'hand', address: { url: 'https://x.example', at: 7 } }]);
    expect((await h.say({ n: ++n, say: 'yes', url: 'https://y.example', at: 9 })).body).toMatchObject({ say: 'yes' }); // the answer got lost
    expect(b.paired).toHaveLength(1);
    b.p.cancel(); // too late
    expect((await h.say({ n: ++n, say: 'done' })).body).toMatchObject({ say: 'done' });
    expect(b.s().step).toBe('done');
  });

  it('cannot take the place of a running attempt, or hold ours up', async () => {
    const [a, b] = await both();
    pick(a, 'air');
    await at(b, 'compare');
    const key = b64(newKeyPair().publicKey);
    expect(await post(b.port(), '/pair/hello', { v: 1, name: 'x', key })).toMatchObject({ status: 409, body: { error: 'busy' } });
    expect(b.s()).toMatchObject({ mac: 'studio' });

    // A stranger who said hello and nothing more is on nobody's screen, and the person here comes first.
    const [c] = await both(mac('mini'), mac('pro'));
    expect((await post(c.port(), '/pair/hello', { v: 1, name: 'x', key })).status).toBe(200);
    expect(c.s().step).toBe('looking');
    pick(c, 'pro');
    await at(c, 'compare');
  });

  it('gets one code per tap here: whoever saw it and gave up can\'t come back for another (F108)', async () => {
    // In the middle it knows this Mac's code first, and could ask again until it equals the one on the other Mac.
    const key = b64(newKeyPair().publicKey);
    const ends: Record<string, (h: Awaited<ReturnType<typeof byHand>>) => unknown> = {
      cancels: (h) => h.say({ n: 1, say: 'no', why: 'cancelled' }), silent: () => { /* says nothing more */ },
    };
    for (const [name, end] of Object.entries(ends)) {
      const b = mac(name);
      await b.p.open();
      const port = b.port();
      await end(await byHand(port));
      await at(b, 'failed');
      const again = await post(port, '/pair/hello', { v: 1, name: 'x', key }).catch(() => ({ status: 0, body: {} }));
      expect(again.body).not.toHaveProperty('commit');
      expect(b.steps).toEqual(['looking', 'compare', 'failed']);
      await gone(port);
    }
  });

  it('a yes counts only for the code it was given for (F112)', async () => {
    const [, b] = await both();
    const h = await byHand(b.port());
    const other = String((Number(h.s.code) + 1) % 1_000_000).padStart(6, '0');
    expect(() => b.p.confirm(other)).toThrow('That request is over.');
    expect(b.s().step).toBe('compare');
    b.p.confirm(h.s.code);
    expect(b.s().step).toBe('waiting');
  });

  it('waits longer after each attempt that came to nothing', async () => {
    const [, b] = await both();
    const key = b64(newKeyPair().publicKey);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const waits: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      const h = await byHand(b.port());
      await h.say({ n: 1, say: 'no', why: 'cancelled' });
      expect(b.s().step).toBe('failed');
      await b.p.open();
      const r = await post(b.port(), '/pair/hello', { v: 1, name: 'x', key });
      expect(r).toMatchObject({ status: 429, body: { error: 'wait' } });
      waits.push(r.body.seconds);
      vi.setSystemTime(Date.now() + (r.body.seconds as number) * 1000);
    }
    expect(waits).toEqual([3, 10, 30, 120]);
  });

  it('gets nothing out of malformed, oversized or foreign requests', async () => {
    const [, b] = await both();
    const port = b.port();
    const key = b64(newKeyPair().publicKey);
    const hello = { v: 1, name: 'x', key };
    expect((await post(port, '/pair/hello', '{')).status).toBe(400);
    expect((await post(port, '/pair/hello', '[1]')).status).toBe(400);
    expect((await post(port, '/pair/hello', 'x'.repeat(5000))).status).toBe(413);
    expect((await post(port, '/pair/hello', { ...hello, name: 7 })).status).toBe(400);
    expect((await post(port, '/pair/hello', { ...hello, name: 'x'.repeat(200) })).status).toBe(400);
    expect((await post(port, '/pair/hello', { ...hello, key: 'AAAA' })).status).toBe(400);
    expect(await post(port, '/pair/hello', { ...hello, v: 2 })).toMatchObject({ body: { error: 'version' } });
    expect((await post(port, '/pair/hello', hello, { 'content-type': 'text/plain' })).status).toBe(403); // a web page's form
    expect((await post(port, '/pair/hello', hello, { origin: 'http://evil.example' })).status).toBe(403);
    expect((await post(port, '/auth', hello)).status).toBe(404);
    expect((await post(port, '/pair/nonce', { attempt: 'nope', nonce: key })).status).toBe(409);
    expect((await post(port, '/pair/say', { attempt: '__proto__', box: 'x' })).status).toBe(409);
    expect(b.s().step).toBe('looking');
    // An all-zero key would make the secret zero.
    const zero = await post(port, '/pair/hello', { ...hello, key: b64(Buffer.alloc(32)) });
    expect((await post(port, '/pair/nonce', { attempt: zero.body.attempt, nonce: key })).status).toBe(409);
    expect(b.steps).toEqual(['looking']);
  });

  it('is not heard from another network', async () => {
    const b = mac('air', {}, {}, { isLocal: () => false });
    await b.p.open();
    await expect(post(b.port(), '/pair/hello', {})).rejects.toThrow();
  });
});

describe('the list of Macs', () => {
  const ID = '00'.repeat(16);
  const hex = (n: number): string => n.toString(16).padStart(32, '0');
  const multicast = () => fakeNet.opts as MulticastOptions;
  const hear = (n: number, ip: string, name = `mac${n}`): void => multicast().onMessage(Buffer.from(JSON.stringify({ claudetrol: 1, t: 'pair', id: hex(n), name, port: 5 })), ip);
  async function finder(works = true) {
    vi.useFakeTimers();
    Object.assign(fakeNet, { sent: [], works });
    const f = createFinder({ id: ID, name: 'studio', port: 7, onChange() {} });
    cleanup.push(() => f.stop());
    await vi.advanceTimersByTimeAsync(0);
    return f;
  }

  it('says hello, leaves us out, and drops who fell silent', async () => {
    const f = await finder();
    expect(JSON.parse(fakeNet.sent[0]!)).toEqual({ claudetrol: 1, t: 'pair', id: ID, name: 'studio', port: 7 });
    hear(0, '10.0.0.1', 'studio');
    hear(1, '10.0.0.2');
    expect(f.list()).toEqual([{ id: hex(1), name: 'mac1', ip: '10.0.0.2', port: 5 }]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.list()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.list()).toEqual([]);
    expect(fakeNet.sent.length).toBeGreaterThan(4);
  });

  it('says goodbye when it closes, and takes a Mac off the list at once when that one does', async () => {
    const f = await finder();
    hear(1, '10.0.0.2', 'air');
    const bye = (ip: string) => (fakeNet.opts as MulticastOptions).onMessage(Buffer.from(JSON.stringify({ claudetrol: 1, t: 'bye', id: hex(1) })), ip);
    bye('10.0.0.66'); // somebody else's word
    expect(f.list()).toHaveLength(1);
    bye('10.0.0.2');
    expect(f.list()).toEqual([]);
    f.stop();
    expect(JSON.parse(fakeNet.sent.at(-1)!)).toEqual({ claudetrol: 1, t: 'bye', id: ID });
  });

  it('one address can neither fill it nor take over another\'s place', async () => {
    const f = await finder();
    hear(1, '10.0.0.2', 'air');
    for (let i = 10; i < 60; i++) hear(i, '10.0.0.66', 'air');
    expect(f.list()).toHaveLength(5);
    hear(1, '10.0.0.66', 'air');
    expect(f.list().find((m) => m.id === hex(1))).toMatchObject({ ip: '10.0.0.2', name: 'air (10.0.0.2)' });
    for (let i = 100; i < 200; i++) hear(i, `10.0.1.${i}`);
    expect(f.list()).toHaveLength(32);
  });

  it('notices when nothing gets out, but not when one of several networks refuses', async () => {
    const f = await finder();
    const fail = (): void => multicast().onError(new Error('send EHOSTUNREACH'), 'send');
    fail();
    hear(0, '10.0.0.1');
    await vi.advanceTimersByTimeAsync(1600);
    expect(f.blocked()).toBe(false);
    fail();
    await vi.advanceTimersByTimeAsync(1600);
    expect(f.blocked()).toBe(true);
    hear(0, '10.0.0.1');
    expect(f.blocked()).toBe(false);
    await vi.advanceTimersByTimeAsync(5100); // no error, but not a word of ours comes back
    expect(f.blocked()).toBe(true);
  });

  it('is blocked when it cannot listen', async () => {
    const f = await finder(false);
    multicast().onError(new Error('bind EADDRINUSE'), 'listen');
    expect(f.blocked()).toBe(true);
  });
});

describe('announcements', () => {
  const id = 'ab'.repeat(16);
  const parse = (v: unknown) => parseAnnouncement(Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)));
  it('are cleaned, and dropped when they are anything else', () => {
    expect(parse({ claudetrol: 1, t: 'pair', id, name: 'a\u202eir', port: 80, x: 1 })).toEqual({ id, name: 'a ir', port: 80 });
    for (const bad of ['{', 'null', '[]', {}, { claudetrol: 1, t: 'here', id, name: 'x', port: 1 }, { claudetrol: 1, t: 'pair', id: 'x', name: 'x', port: 1 },
      { claudetrol: 1, t: 'pair', id, name: 'x', port: 0 }, { claudetrol: 1, t: 'pair', id, name: 'x'.repeat(2000), port: 1 }]) expect(parse(bad)).toBeUndefined();
  });
});

function byHandSession(): Session {
  const [x, y] = [newKeyPair(), newKeyPair()];
  const n = randomBytes(32);
  return session({ name: 'x', publicKey: x.publicKey, nonce: n }, { name: 'y', publicKey: y.publicKey, nonce: n }, x.shared(y.publicKey), 'a');
}
