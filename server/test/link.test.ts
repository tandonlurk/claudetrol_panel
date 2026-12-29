// P20/P21: linked Macs sign in with a key that never travels, and tell each other where they are. Two "Macs" share this
// process: each has its own storage and a real HTTP server; multicast is a stand-in.
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAuth } from '../src/auth';
import type { HubConfig, PeersFile } from '../src/config';
import { createHostPolicy } from '../src/hosts';
import { createServer, type ClaudetrolServer } from '../src/http';
import { BEACON_BYTES, createBeacon, openBeacon, sealBeacon } from '../src/link/beacon';
import { buildRequest, CLOCK_ERROR, linkUrl, LINK_PATH, parseRequest, usableAddress } from '../src/link/messages';
import { createLinkService, type LinkServiceDeps } from '../src/link/service';
import type { Address, LinkService } from '../src/link/types';
import type { MulticastOptions } from '../src/multicast';
import type { Actions, PaneStore } from '../src/types';

const ID = 'ab'.repeat(16);
const KEY = 'cd'.repeat(32);
const TUNNEL = 'https://some-tunnel.trycloudflare.com';
const MIN = 60_000;

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ct-link-'));
  process.env.CLAUDETROL_CONFIG_DIR = tmp;
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** peers.json in memory, with config.ts's rules. */
function storage(start: Partial<PeersFile>) {
  const file: PeersFile = { peers: [], hubs: [], ...start };
  return {
    file,
    readPeers: () => ({ file: structuredClone(file) }),
    moveLink(id: string, url: string, at: number): 'peer' | 'hub' | false {
      for (const [role, list] of [['peer', file.peers], ['hub', file.hubs]] as const) {
        const e = list.find((x) => x.id === id);
        if (!e || at <= (e.at ?? 0) || url === e.url) continue;
        Object.assign(e, { url, at });
        return role;
      }
      return false;
    },
  };
}

/** Everyone who opens it hears every packet, the sender too, as with real multicast. */
function network(ip = '192.168.1.20') {
  const members = new Set<MulticastOptions>();
  const sent: Buffer[] = [];
  return {
    members, sent,
    open: async (o: MulticastOptions) => {
      members.add(o);
      return {
        send(msg: Buffer) { sent.push(msg); for (const m of [...members]) m.onMessage(msg, ip); },
        stop() { members.delete(o); },
      };
    },
  };
}

interface Mac {
  links: LinkService; url: string; port: number; auth: ReturnType<typeof createAuth>; store: ReturnType<typeof storage>;
  moved: string[]; removed: string[]; requests: string[]; clock: { offset: number }; close(): Promise<void>;
  /** Bodies of the requests it got. */
  bodies: string[];
}
const macs: Mac[] = [];
afterEach(async () => {
  for (const m of macs.splice(0)) await m.close();
  vi.restoreAllMocks();
});

async function mac(start: Partial<PeersFile>, more: LinkServiceDeps & { unreachable?: () => string[]; port?: number; store?: Mac['store'] } = {}): Promise<Mac> {
  const { unreachable, port: wanted, store: old, ...deps } = more;
  const store = old ?? storage(start);
  const auth = createAuth({ token: 'ef'.repeat(32) });
  const m = { store, auth, moved: [] as string[], removed: [] as string[], requests: [] as string[], bodies: [] as string[], clock: { offset: 0 } } as unknown as Mac;
  m.links = createLinkService({
    onMoved: (l) => m.moved.push(`${l.role} ${l.id}`), onRemoved: (l) => m.removed.push(`${l.role} ${l.id}`),
    unreachable: unreachable ?? (() => []), log: () => {},
  }, {
    readPeers: store.readPeers, moveLink: store.moveLink, openMulticast: network().open, networks: () => 'home',
    now: () => Date.now() + m.clock.offset, settleMs: 0, retryMs: [15], ...deps,
  });
  const handle = m.links.handle;
  m.links.handle = (body, host) => { m.bodies.push(body); return handle(body, host); };
  const server: ClaudetrolServer = createServer({
    store: Object.assign(new EventEmitter(), { getPanes: () => [], getScreen: () => undefined, setInterest() {}, removeClient() {}, hasPane: () => false }) as unknown as PaneStore,
    auth, links: m.links, hosts: createHostPolicy({ bindHost: '127.0.0.1', extraHosts: ['some-tunnel.trycloudflare.com'] }),
    actions: {} as Actions, hookSecret: 'x', serverVersion: '1', parseHookRequest: () => ({ ok: false, status: 400, error: 'no' }),
    staticDir: join(tmp, 'dist'), memesDir: tmp,
  });
  m.port = await server.listen(wanted ?? 0, '127.0.0.1');
  m.url = `http://127.0.0.1:${m.port}`;
  let open = true;
  m.close = async () => {
    if (!open) return;
    open = false;
    m.links.stop();
    await server.close();
  };
  macs.push(m);
  return m;
}

const hubEntry = (over: Partial<HubConfig> = {}): HubConfig => ({ id: ID, key: KEY, name: 'studio', ...over });
/** `studio` shows the panes of `air`. */
async function pair(more: { studio?: Parameters<typeof mac>[1]; air?: Parameters<typeof mac>[1] } = {}) {
  const air = await mac({ hubs: [hubEntry()] }, more.air);
  const studio = await mac({ peers: [{ name: 'air', url: air.url, id: ID, key: KEY, at: 1 }] }, more.studio);
  return { air, studio, peer: { id: ID, key: KEY, url: air.url } };
}
const soon = () => AbortSignal.timeout(3000);

function post(url: string, body: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; cookies: string[] }> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${url}${LINK_PATH}`, { method: 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode!, body: text, cookies: res.headers['set-cookie'] ?? [] }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
/** A bare server in place of a Mac: a stranger who has its old address, or a proxy in between. */
async function stranger(answer: (body: string, res: http.ServerResponse) => void | Promise<void>): Promise<string> {
  const s = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => void answer(body, res));
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  macs.push({ close: () => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); }) } as Mac);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

describe('signing in over a link', () => {
  it('gives the hub a session of its own, which the last one makes way for', async () => {
    const { air, studio, peer } = await pair();
    const first = await studio.links.signIn(peer, soon());
    const host = `127.0.0.1:${air.port}`;
    expect(first.key).toBeDefined(); // a loopback Host
    expect(air.auth.isAuthed(first.cookie, host, first.key)).toBe(true);
    expect(air.auth.sessions()).toMatchObject([{ link: ID, name: 'studio' }]);
    const second = await studio.links.signIn(peer, soon());
    expect(air.auth.isAuthed(first.cookie, host, first.key)).toBe(false);
    expect(air.auth.isAuthed(second.cookie, host, second.key)).toBe(true);
    expect(air.bodies.join()).not.toContain(KEY);
  });

  it('refuses a wrong key, an unknown id and a Mac whose panes we show, all alike', async () => {
    const { air, studio, peer } = await pair();
    const refused = { refused: true, message: expect.stringContaining('refuses this Mac') };
    await expect(studio.links.signIn({ ...peer, key: 'ee'.repeat(32) }, soon())).rejects.toMatchObject(refused);
    await expect(studio.links.signIn({ ...peer, id: 'ee'.repeat(16) }, soon())).rejects.toMatchObject(refused);
    await expect(air.links.signIn({ id: ID, key: KEY, url: studio.url }, soon())).rejects.toMatchObject(refused);
    const wrongKey = await post(air.url, buildRequest({ id: ID, key: 'ee'.repeat(32) }, 'signIn', air.url, undefined, Date.now()).body);
    const unknownId = await post(air.url, buildRequest({ id: 'ee'.repeat(16), key: KEY }, 'signIn', air.url, undefined, Date.now()).body);
    expect(wrongKey).toEqual(unknownId);
    expect(wrongKey).toMatchObject({ status: 401, cookies: [] });
    expect([air.auth.sessions(), studio.auth.sessions()]).toEqual([[], []]);
  });

  it('a request works once, at the host it names, and only as it was signed', async () => {
    const { air } = await pair();
    const link = { id: ID, key: KEY };
    const { body } = buildRequest(link, 'signIn', air.url, undefined, Date.now());
    expect((await post(air.url, body)).status).toBe(200);
    expect((await post(air.url, body)).status).toBe(401); // again
    // Somebody who now has the Mac's old address passes on what arrives there.
    const relayed = buildRequest(link, 'signIn', TUNNEL, undefined, Date.now()).body;
    expect((await post(air.url, relayed)).status).toBe(401);
    expect((await post(air.url, relayed, { host: 'some-tunnel.trycloudflare.com' })).status).toBe(200); // the right one
    const other = JSON.parse(buildRequest(link, 'address', air.url, undefined, Date.now()).body) as Record<string, unknown>;
    expect((await post(air.url, JSON.stringify({ ...other, op: 'signIn' }))).status).toBe(401);
    expect((await post(air.url, JSON.stringify({ ...other, url: TUNNEL, at: 5 }))).status).toBe(401);
  });

  it('says when it is the clocks, and only to a Mac that has the key', async () => {
    const { air, studio, peer } = await pair();
    studio.clock.offset = 6 * MIN;
    await expect(studio.links.signIn(peer, soon())).rejects.toMatchObject({ message: CLOCK_ERROR, refused: true });
    studio.clock.offset = -6 * MIN;
    await expect(studio.links.signIn(peer, soon())).rejects.toThrow(CLOCK_ERROR);
    const forged = await post(air.url, buildRequest({ id: ID, key: 'ee'.repeat(32) }, 'signIn', air.url, undefined, Date.now() - 6 * MIN).body);
    expect(forged.body).not.toContain('clock');
    studio.clock.offset = 4 * MIN;
    await expect(studio.links.signIn(peer, soon())).resolves.toBeDefined();
  });

  it('trusts no answer that the key didn\'t make', async () => {
    const { air, studio, peer } = await pair();
    const via = (change: (body: Record<string, unknown>, cookie: string) => { body: object; cookie: string }) => stranger(async (body, res) => {
      // Passes the request on with the Host it was meant for, then changes the answer.
      const real = await post(air.url, body, { host: (JSON.parse(body) as { host: string }).host });
      const out = change(JSON.parse(real.body) as Record<string, unknown>, real.cookies[0] ?? '');
      res.writeHead(real.status, { 'set-cookie': out.cookie });
      res.end(JSON.stringify(out.body));
    });
    const at = async (url: string) => studio.links.signIn({ ...peer, url }, soon());
    // Untouched, the relay works (this is what a tunnel is), so what fails below fails for the change.
    await expect(at(await via((body, cookie) => ({ body, cookie })))).resolves.toBeDefined();
    await expect(at(await via((body) => ({ body, cookie: 'ct_auth=evil' })))).rejects.toThrow('Another server answers');
    await expect(at(await via((body, cookie) => ({ body: { ...body, key: 'evil' }, cookie })))).rejects.toThrow('Another server answers');
    await expect(at(await via((body, cookie) => ({ body: { ...body, mac: '0'.repeat(64) }, cookie })))).rejects.toThrow('Another server answers');
    await expect(at(await stranger((_b, res) => void res.end('x'.repeat(100_000))))).rejects.toThrow('Another server answers');
    let followed = false;
    const target = await stranger((_b, res) => { followed = true; res.end(); });
    await expect(at(await stranger((_b, res) => void res.writeHead(307, { location: `${target}/auth/link` }).end()))).rejects.toThrow('Not reachable');
    expect(followed).toBe(false);
  });

  it('says so when nobody answers', async () => {
    const { air, studio, peer } = await pair();
    await air.close();
    await expect(studio.links.signIn(peer, soon())).rejects.toMatchObject({ message: expect.stringContaining('same network once'), refused: false });
    await expect(studio.links.signIn({ ...peer, url: await stranger(() => {}) }, AbortSignal.timeout(50))).rejects.toThrow('timed out');
  });
});

describe('addresses', () => {
  it('a new one is told to the other side at once, both ways', async () => {
    const { air, studio } = await pair();
    air.store.file.hubs[0]!.url = studio.url;
    air.links.setAddress(TUNNEL);
    await vi.waitFor(() => expect(studio.store.file.peers[0]!.url).toBe(TUNNEL));
    expect(studio.moved).toEqual([`peer ${ID}`]);

    studio.store.file.peers[0]!.url = air.url;
    studio.links.setAddress('https://other-one.trycloudflare.com');
    await vi.waitFor(() => expect(air.store.file.hubs[0]!.url).toBe('https://other-one.trycloudflare.com'));
    expect(air.moved).toEqual([`hub ${ID}`]);
  });

  it('comes along with a sign-in, and with the answer to an update', async () => {
    const { air, studio, peer } = await pair();
    studio.links.setAddress(studio.url);
    await studio.links.signIn(peer, soon());
    expect(air.store.file.hubs[0]!.url).toBe(studio.url);
    air.links.setAddress(TUNNEL);
    await vi.waitFor(() => expect(studio.store.file.peers[0]!.url).toBe(TUNNEL));
  });

  it('is sent again until the other Mac has it, then no more', async () => {
    const { air, studio } = await pair();
    const { port, url } = studio;
    air.store.file.hubs[0]!.url = url;
    await studio.close();
    air.links.setAddress(TUNNEL);
    await new Promise((r) => setTimeout(r, 60));
    const again = await mac({}, { store: studio.store, port });
    await vi.waitFor(() => expect(again.store.file.peers[0]!.url).toBe(TUNNEL));
    await new Promise((r) => setTimeout(r, 60));
    expect(again.bodies).toHaveLength(1);
  });

  it('a restart of either side with a new address heals by itself', async () => {
    const { air, studio } = await pair();
    studio.links.setAddress(studio.url);
    await vi.waitFor(() => expect(air.store.file.hubs[0]!.url).toBe(studio.url));
    await air.close();
    const air2 = await mac({}, { store: air.store });
    air2.links.setAddress(air2.url);
    await vi.waitFor(() => expect(studio.store.file.peers[0]!.url).toBe(air2.url));
    await expect(studio.links.signIn({ id: ID, key: KEY, url: air2.url }, soon())).resolves.toBeDefined();

    await studio.close();
    const studio2 = await mac({}, { store: studio.store });
    studio2.links.setAddress(studio2.url);
    await vi.waitFor(() => expect(air2.store.file.hubs[0]!.url).toBe(studio2.url));
  });

  it('an older one changes nothing, nor does one from the future or outside the rules', async () => {
    const { air } = await pair();
    const tell = (address: Address) => post(air.url, buildRequest({ id: ID, key: KEY }, 'address', air.url, address, Date.now()).body);
    expect((await tell({ url: TUNNEL, at: 2000 })).status).toBe(200);
    for (const a of [
      { url: 'https://older.trycloudflare.com', at: 1999 }, { url: 'https://future.trycloudflare.com', at: Date.now() + 60 * MIN },
      { url: 'https://example.com', at: 3000 }, { url: 'http://93.184.216.34', at: 3000 },
    ]) expect((await tell(a)).status).toBe(200);
    expect(air.store.file.hubs[0]).toMatchObject({ url: TUNNEL, at: 2000 });
    expect(air.moved).toHaveLength(1);
  });

  it('only a quick tunnel or a private network will do', () => {
    for (const good of [TUNNEL, 'http://127.0.0.1:7777', 'http://localhost:1', 'http://192.168.1.4:7777', 'http://10.0.0.1', 'http://172.16.0.1', 'http://[::1]:7777']) {
      expect(linkUrl(good), good).toBe(good);
    }
    for (const bad of [
      undefined, 7, '', 'x', 'https://example.com', 'https://trycloudflare.com', 'https://api.trycloudflare.com', 'https://a.b.trycloudflare.com',
      'https://evil.com/.trycloudflare.com', 'https://a.trycloudflare.com.evil.com', 'https://a.trycloudflare.com:8443', 'http://a.trycloudflare.com',
      'http://8.8.8.8', 'http://172.32.0.1', 'http://192.169.0.1', 'http://169.254.169.254', 'http://router.local', 'file:///etc/passwd',
      `https://${'a'.repeat(300)}.trycloudflare.com`,
    ]) expect(linkUrl(bad), String(bad)).toBeUndefined();
    expect(linkUrl('https://user:pw@some-tunnel.trycloudflare.com/x?y')).toBe(TUNNEL);
    expect(usableAddress({ url: TUNNEL, at: 10 * MIN }, 4 * MIN)).toBeUndefined();
  });
});

describe('removing a link', () => {
  it('tells the other side, whichever it is', async () => {
    const { air, studio, peer } = await pair();
    await studio.links.sendRemove(peer);
    expect(air.removed).toEqual([`hub ${ID}`]);
    await air.links.sendRemove({ id: ID, key: KEY, url: studio.url });
    expect(studio.removed).toEqual([`peer ${ID}`]);
  });
  it('never fails, and needs the key', async () => {
    const { air, studio, peer } = await pair();
    await studio.links.sendRemove({ ...peer, key: 'ee'.repeat(32) });
    await studio.links.sendRemove({ id: ID, key: KEY });
    await studio.links.sendRemove({ ...peer, url: 'http://127.0.0.1:1' });
    expect(air.removed).toEqual([]);
  });
});

describe('POST /auth/link', () => {
  it('turns away browsers, other methods, junk and long bodies, and limits wrong tries but not right ones', async () => {
    const { air } = await pair();
    const good = () => buildRequest({ id: ID, key: KEY }, 'address', air.url, undefined, Date.now()).body;
    expect((await post(air.url, good(), { origin: air.url })).status).toBe(403);
    expect((await fetch(`${air.url}${LINK_PATH}`)).status).toBe(405);
    expect((await post(air.url, 'x'.repeat(5000))).status).toBe(413);
    const fields = JSON.parse(good()) as Record<string, unknown>;
    const wrong = [
      '', 'null', '[]', '{', '"x"', JSON.stringify({ ...fields, v: 2 }), JSON.stringify({ ...fields, op: 'constructor' }), JSON.stringify({ ...fields, id: 5 }),
      JSON.stringify({ ...fields, time: 'now' }), JSON.stringify({ ...fields, nonce: 'short' }), JSON.stringify({ ...fields, url: TUNNEL }),
    ];
    const statuses: number[] = [];
    for (const body of wrong) statuses.push((await post(air.url, body)).status);
    expect(statuses).toEqual([...Array<number>(10).fill(400), 429]);
    expect((await post(air.url, good())).status).toBe(200);
    expect(parseRequest('['.repeat(4096))).toBeUndefined();
  });

  it('is not there without the link service', async () => {
    const { air } = await pair();
    const bare = createServer({
      store: Object.assign(new EventEmitter(), { getPanes: () => [] }) as unknown as PaneStore, auth: air.auth, actions: {} as Actions, hookSecret: 'x',
      serverVersion: '1', parseHookRequest: () => ({ ok: false, status: 400, error: 'no' }), staticDir: tmp, memesDir: tmp,
    });
    const port = await bare.listen(0, '127.0.0.1');
    try {
      expect((await post(`http://127.0.0.1:${port}`, '{}')).status).toBe(404);
      await expect(air.links.signIn({ id: ID, key: KEY, url: `http://127.0.0.1:${port}` }, soon())).rejects.toThrow('too old');
    } finally {
      await bare.close();
    }
  });

  it('4,000 characters of junk cost nothing', async () => {
    const { air } = await pair();
    const t = performance.now();
    for (const junk of [' '.repeat(4000), '{"a":'.repeat(800), 'a-'.repeat(2000), `"${'\\u0000'.repeat(660)}"`]) {
      for (let i = 0; i < 50; i++) {
        air.links.handle(junk, '127.0.0.1');
        air.links.handle(JSON.stringify({ v: 1, op: 'address', id: ID, host: junk.slice(0, 300), time: 1, nonce: ID, mac: KEY }), junk);
        linkUrl(`https://${junk.slice(0, 180)}.trycloudflare.com`);
      }
    }
    expect(performance.now() - t).toBeLessThan(400);
  });
});

describe('the beacon', () => {
  const link = { id: ID, key: KEY };
  it('is read by the other side of its link only, and tells nobody else anything', () => {
    const a: Address = { url: TUNNEL, at: 5 };
    const packet = sealBeacon({ ...link, side: 'hub' }, a);
    expect(openBeacon({ ...link, side: 'mac' }, packet)).toEqual(a);
    expect(openBeacon({ ...link, side: 'hub' }, packet)).toBeUndefined(); // its own, heard back
    expect(openBeacon({ ...link, key: 'ee'.repeat(32), side: 'mac' }, packet)).toBeUndefined();
    expect(openBeacon({ ...link, side: 'mac' }, packet.subarray(1))).toBeUndefined();
    const bent = Buffer.from(packet);
    bent[40]! ^= 1;
    expect(openBeacon({ ...link, side: 'mac' }, bent)).toBeUndefined();
    const other = sealBeacon({ ...link, side: 'hub' }, { url: 'http://10.0.0.1', at: 1_800_000_000_000 });
    expect([packet.length, other.length]).toEqual([BEACON_BYTES, BEACON_BYTES]);
    expect(packet.toString('latin1')).not.toMatch(/tryclou|abab/);
    expect(packet.subarray(1, 40).equals(other.subarray(1, 40))).toBe(false);
  });

  it('brings two Macs together that both moved while apart', async () => {
    const lan = network();
    const { air, studio } = await pair({
      air: { openMulticast: lan.open, beaconMs: 20 }, studio: { openMulticast: lan.open, beaconMs: 20, unreachable: () => [ID] },
    });
    studio.store.file.peers[0]!.url = 'http://127.0.0.1:1';
    air.store.file.hubs[0]!.url = 'http://127.0.0.1:1';
    await Promise.all([air.links.start(), studio.links.start()]);
    studio.links.setAddress(studio.url);
    air.links.setAddress(air.url);
    await vi.waitFor(() => {
      expect(studio.store.file.peers[0]!.url).toBe(air.url);
      expect(air.store.file.hubs[0]!.url).toBe(studio.url);
    });
    expect([...studio.moved, ...air.moved].sort()).toEqual([`hub ${ID}`, `peer ${ID}`]);
  });

  it('is silent once everyone is in touch, and there is no socket without links', async () => {
    const lan = network();
    const { air, studio, peer } = await pair({ studio: { openMulticast: lan.open, beaconMs: 10 } });
    await studio.links.start();
    expect(lan.members.size).toBe(1);
    studio.links.setAddress(studio.url);
    await studio.links.signIn(peer, soon());
    await vi.waitFor(() => expect(lan.sent).toHaveLength(1)); // the address is new
    await new Promise((r) => setTimeout(r, 50));
    expect(lan.sent).toHaveLength(1);
    await air.close();
    await expect(studio.links.signIn(peer, soon())).rejects.toThrow();
    await vi.waitFor(() => expect(lan.sent.length).toBeGreaterThan(2));
    studio.store.file.peers.length = 0;
    await vi.waitFor(() => expect(lan.members.size).toBe(0));
  });

  it('listens anew on another network, and after its socket failed', async () => {
    const lan = network();
    let here = 'home';
    const b = createBeacon({
      links: () => [{ ...link, side: 'hub' }], address: () => undefined, wanted: () => new Set(), onAddress: () => {}, log: () => {},
      open: lan.open, networks: () => here, everyMs: 10,
    });
    await b.start();
    const [first] = lan.members;
    here = 'office';
    await vi.waitFor(() => { expect(lan.members.size).toBe(1); expect([...lan.members][0]).not.toBe(first); });
    const [second] = lan.members;
    lan.members.delete(second!);
    second!.onError(new Error('gone'), 'listen');
    await vi.waitFor(() => expect(lan.members.size).toBe(1));
    b.stop();
    expect(lan.members.size).toBe(0);
  });

  it('gives one address a limited share of its attention', async () => {
    const lan = network();
    let heard = 0;
    const b = createBeacon({
      links: () => [{ ...link, side: 'mac' }], address: () => undefined, wanted: () => new Set(), onAddress: () => { heard++; }, log: () => {},
      open: lan.open, networks: () => '',
    });
    await b.start();
    const [me] = lan.members;
    const packet = sealBeacon({ ...link, side: 'hub' }, { url: TUNNEL, at: 1 });
    for (let i = 0; i < 100; i++) me!.onMessage(packet, '192.168.1.66');
    expect(heard).toBe(32);
    me!.onMessage(packet, '192.168.1.67');
    expect(heard).toBe(33);
    b.stop();
  });
});
