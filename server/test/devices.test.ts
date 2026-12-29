// P19: the list of signed-in devices, links for more, signing one out, and the setup page's redirect file.
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { DeviceList, DevicesRequest, Invite, ServerMsg } from '@claudetrol/shared';
import { createAuth } from '../src/auth';
import { openInBrowser, redirectPage } from '../src/browser';
import { createDevicesService, describeDevice, parseDevicesRequest, type DevicesService } from '../src/devices';
import { createHostPolicy } from '../src/hosts';
import { createServer, type ClaudetrolServer } from '../src/http';
import { qrSquares } from '../src/qr';
import { SIGNIN_SCRIPT } from '../src/signin';
import type { FilesService } from '../src/files/service';
import type { Actions, PaneStore } from '../src/types';

const TOKEN = 'ab'.repeat(32);
const PHONE = 'abc-def.trycloudflare.com';
const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
  chrome: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  pixel: 'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
};

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ct-devices-'));
  process.env.CLAUDETROL_CONFIG_DIR = tmp;
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('describeDevice', () => {
  it('names common devices, and tells an iPad from a Mac by touch', () => {
    expect(describeDevice(UA.iphone, '5')).toEqual({ name: 'iPhone', type: 'phone', browser: 'Safari' });
    expect(describeDevice(UA.mac, '0')).toEqual({ name: 'Mac', type: 'computer', browser: 'Safari' });
    expect(describeDevice(UA.mac, '5')).toEqual({ name: 'iPad', type: 'tablet', browser: 'Safari' });
    expect(describeDevice(UA.chrome)).toEqual({ name: 'Mac', type: 'computer', browser: 'Chrome' });
    expect(describeDevice(UA.pixel, '5')).toEqual({ name: 'Android phone', type: 'phone', browser: 'Chrome' });
  });
  it('never repeats what the client sent', () => {
    expect(describeDevice('<img src=x> \u202e my phone')).toEqual({ name: 'Browser', type: 'computer' });
    expect(describeDevice(undefined, 'NaN')).toEqual({ name: 'Browser', type: 'computer' });
    expect(describeDevice(`${' '.repeat(100_000)}iPhone`).name).toBe('Browser'); // past the cap
  });
});

describe('parseDevicesRequest', () => {
  it('takes the three requests and nothing else', () => {
    expect(parseDevicesRequest({ op: 'list', extra: 1 })).toEqual({ op: 'list' });
    expect(parseDevicesRequest({ op: 'signOut', device: 'x' })).toEqual({ op: 'signOut', device: 'x' });
    for (const bad of [null, 'list', {}, { op: 'signOut' }, { op: 'signOut', device: '' }, { op: 'signOut', device: 'x'.repeat(65) }, { op: 'nope' }]) {
      expect(parseDevicesRequest(bad)).toBeUndefined();
    }
  });
});

describe('qrSquares', () => {
  it('is square, with the three finder patterns in their corners', () => {
    const qr = qrSquares(`https://${PHONE}/auth?code=CdHQCc9VTg24IitGGpBSnQ`);
    const n = qr.length;
    expect(qr.every((r) => r.length === n && /^[01]+$/.test(r))).toBe(true);
    for (const [r, c] of [[0, 0], [0, n - 7], [n - 7, 0]] as const) {
      expect(qr.slice(r, r + 7).map((row) => row.slice(c, c + 7))).toEqual([
        '1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111',
      ]);
    }
  });
});

describe('sessions', () => {
  const browser = { name: 'iPhone', type: 'phone' as const };
  it('lists the newest sign-in first, and shows neither the cookie nor the internal id', () => {
    let t = 1000;
    const auth = createAuth({ token: TOKEN, now: () => t });
    const { cookie } = auth.login(true, PHONE, { device: browser });
    t = 2000;
    auth.login(true, PHONE);
    const [second, first] = auth.sessions();
    expect(first).toMatchObject({ ...browser, signedInAt: 1000 });
    expect(second).toMatchObject({ name: 'Browser', signedInAt: 2000 });
    expect(first!.publicId).not.toBe(first!.id);
    expect(cookie).not.toContain(first!.publicId);
  });

  it('a browser that signs in again is listed once; its old session ends a little later', () => {
    vi.useFakeTimers();
    try {
      const auth = createAuth({ token: TOKEN });
      const ended: string[] = [];
      auth.onSessionEnd((id) => ended.push(id));
      const old = auth.login(true, PHONE).cookie.split(';')[0]!;
      const oldId = auth.sessionOf(old, PHONE)!;
      auth.login(true, PHONE, { replaces: old });
      expect(auth.sessions()).toHaveLength(1);
      expect(auth.isAuthed(old, PHONE)).toBe(true); // another tab still asking with the old cookie
      vi.advanceTimersByTime(30_000);
      expect(ended).toEqual([oldId]);
      expect(auth.sessions()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('removing a device ends the session it had just replaced too', () => {
    const auth = createAuth({ token: TOKEN });
    const old = auth.login(true, PHONE).cookie.split(';')[0]!;
    const older = auth.login(true, PHONE, { replaces: old }).cookie.split(';')[0]!;
    auth.login(true, PHONE, { replaces: older });
    expect(auth.endPublic(auth.sessions()[0]!.publicId)).toBe(true);
    expect([old, older].map((c) => auth.isAuthed(c, PHONE))).toEqual([false, false]);
  });

  it('a cookie from another Host replaces nothing', () => {
    const auth = createAuth({ token: TOKEN });
    const old = auth.login(true, PHONE).cookie.split(';')[0]!;
    auth.login(true, 'other.trycloudflare.com', { replaces: old });
    expect(auth.sessions()).toHaveLength(2);
  });

  it('ends one by public id, and all of a dead hostname', () => {
    const auth = createAuth({ token: TOKEN });
    auth.login(true, PHONE);
    auth.login(true, PHONE);
    auth.login(false, '127.0.0.1:7777');
    expect(auth.endPublic('nope')).toBe(false);
    expect(auth.endPublic(auth.sessions()[0]!.id)).toBe(false); // the internal id isn't one
    expect(auth.endPublic(auth.sessions()[0]!.publicId)).toBe(true);
    expect(auth.sessions()).toHaveLength(2);
    auth.endOnHost(PHONE);
    expect(auth.sessions()).toHaveLength(1);
  });
});

// ---------- over a real server ----------

let srv: ClaudetrolServer;
let port: number;
let auth: ReturnType<typeof createAuth>;
let devices: DevicesService;
let store: EventEmitter;
let input: ReturnType<typeof vi.fn>;
let handled: string[];
let files: FilesService;
const sockets: WebSocket[] = [];
/** One of this Mac's, and one of a Mac that this one shows. */
const PANES = [{ id: '%0' }, { id: 'mini:%0', host: 'mini' }];

beforeEach(async () => {
  auth = createAuth({ token: TOKEN });
  devices = createDevicesService({ auth });
  store = Object.assign(new EventEmitter(), {
    getPanes: () => PANES, getHosts: () => [{ name: 'studio', local: true, status: 'online' }, { name: 'mini', status: 'online' }],
    getScreen: (pane: string) => ({ pane, seq: 1, lines: [`on ${pane}`] }), setInterest: vi.fn(), removeClient() {}, hasPane: () => true,
  });
  input = vi.fn(async () => {});
  handled = [];
  files = Object.assign(new EventEmitter(), {
    addRemote() {}, removeRemote() {},
    handle: async (r: { op: string }) => { handled.push(r.op); return {}; }, handleHost: async (r: { op: string }) => { handled.push(r.op); return {}; },
    snapshot: () => ({ t: 'transfers', self: 'studio', transfers: [
      { id: 'x', from: 'studio', to: 'air' }, { id: 'n', from: 'iPhone', to: 'studio', by: 'nearby' }, { id: 'mini:x', from: 'mini', to: 'mini' },
      { id: 'z', from: 'mini', to: 'studio', title: 'secret.pdf' }, { id: 'old', from: 'studio', to: 'gone-mac', title: 'secret.pdf' },
    ], requests: [{ id: 'y' }, { id: 'mini:y' }] }),
  }) as unknown as FilesService;
  const hosts = createHostPolicy({ bindHost: '127.0.0.1' });
  hosts.addHost(PHONE);
  srv = createServer({
    store: store as unknown as PaneStore, auth, hosts, devices, files, actions: { input, history: async () => ({ lines: [] }) } as unknown as Actions, hookSecret: 'x', serverVersion: '1',
    parseHookRequest: () => ({ ok: false, status: 400, error: 'no' }), staticDir: join(tmp, 'dist'), memesDir: tmp,
  });
  port = await srv.listen(0, '127.0.0.1');
});
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  devices.stop();
  await srv.close();
});

function redeem(code: string, headers: Record<string, string> = {}): Promise<{ status: number; cookie: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/auth', method: 'POST',
      headers: { host: PHONE, 'x-forwarded-proto': 'https', 'x-claudetrol-signin': '1', ...headers },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode!, cookie: (res.headers['set-cookie']?.[0] ?? '').split(';')[0]! }));
    });
    req.on('error', reject);
    req.end(code);
  });
}

/** A signed-in browser with the app open. */
async function connect(headers: Record<string, string> = { 'user-agent': UA.iphone }, code = auth.issueCode().code) {
  const { status, cookie } = await redeem(code, headers);
  expect(status).toBe(200);
  return openSocket(cookie);
}
/** What another Mac's server gets once it's allowed (P20). */
const connectLink = () => openSocket(auth.login(true, PHONE, { link: 'c'.repeat(32), device: { name: 'air', type: 'computer' } }).cookie.split(';')[0]!);
async function openSocket(cookie: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { host: PHONE, origin: `https://${PHONE}`, cookie, 'x-forwarded-proto': 'https' } });
  sockets.push(ws);
  const got: ServerMsg[] = [];
  let closed: number | undefined;
  ws.on('message', (d) => got.push(JSON.parse(String(d)) as ServerMsg));
  ws.on('close', (c) => { closed = c; });
  await vi.waitFor(() => expect(got[0]?.t).toBe('hello'));
  let n = 0;
  return {
    cookie, got, send: (m: object) => ws.send(JSON.stringify(m)), terminate: () => ws.terminate(),
    closed: () => closed,
    lists: () => got.filter((m) => m.t === 'deviceList'),
    async ask<T>(req: DevicesRequest): Promise<T> {
      const id = `r${++n}`;
      ws.send(JSON.stringify({ t: 'devices', id, req }));
      return vi.waitFor(() => {
        const r = got.find((m) => m.t === 'devicesReply' && m.id === id);
        if (r?.t !== 'devicesReply') throw new Error('no reply yet');
        return r.ok ? r.result as T : { error: r.error } as T;
      });
    },
  };
}

describe('devices over /ws', () => {
  it('invites, sees the new device arrive, and signs it out with 4401', async () => {
    devices.setTunnel('up', `https://${PHONE}`);
    const mac = await connect({ 'user-agent': UA.chrome });
    expect(mac.got[0]).toMatchObject({ t: 'hello', features: ['files', 'devices'] });
    const before = await mac.ask<DeviceList>({ op: 'list' });
    expect(before).toMatchObject({ tunnel: 'up', tunnelHost: PHONE, devices: [{ name: 'Mac', browser: 'Chrome', current: true, online: true }] });

    const invite = await mac.ask<Invite>({ op: 'invite' });
    expect(invite.expiresIn).toBeGreaterThan(9 * 60_000);
    expect(invite.qr).toEqual(qrSquares(invite.url));
    const code = new URL(invite.url).searchParams.get('code')!;
    const phone = await connect({ 'user-agent': UA.iphone, 'x-claudetrol-touch': '5' }, code);
    expect((await redeem(code)).status).toBe(401); // once only

    const seen = await vi.waitFor(() => {
      const m = mac.lists().at(-1);
      if (m?.t !== 'deviceList' || m.devices.length !== 2 || !m.devices[0]!.online) throw new Error('not yet');
      return m.devices;
    });
    expect(seen[0]).toMatchObject({ name: 'iPhone', type: 'phone', online: true });
    expect(seen[0]!.current).toBeUndefined();
    expect(phone.lists()).toHaveLength(0); // it never asked

    expect(await mac.ask({ op: 'signOut', device: seen[0]!.id })).toEqual({});
    await vi.waitFor(() => expect(phone.closed()).toBe(4401));
    expect(auth.isAuthed(phone.cookie, PHONE)).toBe(false);
    expect(await mac.ask({ op: 'signOut', device: seen[0]!.id })).toEqual({ error: 'that device is no longer signed in' });
    await vi.waitFor(() => expect(mac.lists().at(-1)).toMatchObject({ devices: [{ name: 'Mac' }] }));
  });

  it('keeps a client\'s newest two links, so a refresh doesn\'t break one just scanned', async () => {
    devices.setTunnel('up', `https://${PHONE}`);
    const c = await connect();
    const codes: string[] = [];
    for (let i = 0; i < 3; i++) codes.push(new URL((await c.ask<Invite>({ op: 'invite' })).url).searchParams.get('code')!);
    expect((await redeem(codes[0]!)).status).toBe(401);
    expect((await redeem(codes[1]!)).status).toBe(200);
    expect((await redeem(codes[2]!)).status).toBe(200);
  });

  it('a device that is signed out can\'t come back with a link it made, even over another socket (F111)', async () => {
    devices.setTunnel('up', `https://${PHONE}`);
    const mac = await connect({ 'user-agent': UA.chrome });
    const lost = await connect();
    const codeOf = async (c: typeof lost): Promise<string> => new URL((await c.ask<Invite>({ op: 'invite' })).url).searchParams.get('code')!;
    const other = await openSocket(lost.cookie);
    const [first, second, mine] = [await codeOf(lost), await codeOf(other), await codeOf(mac)];
    other.terminate();
    const { devices: all } = await mac.ask<DeviceList>({ op: 'list' });
    await mac.ask({ op: 'signOut', device: all.find((d) => !d.current)!.id });
    expect((await redeem(first)).status).toBe(401);
    expect((await redeem(second)).status).toBe(401);
    expect((await redeem(mine)).status).toBe(200);
  });

  it('a linked Mac never gets the list, not even after asking (F110)', async () => {
    const link = await connectLink();
    expect(await link.ask({ op: 'list' })).toEqual({ error: 'not allowed' });
    const mac = await connect({ 'user-agent': UA.chrome });
    await mac.ask({ op: 'list' });
    await connect();
    await vi.waitFor(() => expect(mac.lists().length).toBeGreaterThan(0));
    link.send({ t: 'ping' });
    await vi.waitFor(() => expect(link.got.at(-1)).toEqual({ t: 'pong' }));
    expect(link.lists()).toEqual([]);
  });

  it('a linked Mac gets this Mac, not the ones it shows (F109)', async () => {
    const link = await connectLink();
    const phone = await connect();
    expect(phone.got[0]).toMatchObject({ panes: PANES, hosts: [{ name: 'studio' }, { name: 'mini' }] });
    expect(link.got[0]).toMatchObject({ t: 'hello', panes: [PANES[0]] });
    expect(link.got[0]).not.toHaveProperty('hosts');

    link.send({ t: 'filesOffer', name: 'mini' }); // it goes by the name it was paired under (F113)
    store.emit('panes', PANES);
    store.emit('event', { pane: 'mini:%0', kind: 'stopped', at: 1 });
    link.send({ t: 'subscribe', live: ['%0', 'mini:%0'], preview: ['mini:%0'] });
    link.send({ t: 'input', id: 'i1', pane: 'mini:%0', text: 'x', submit: true });
    link.send({ t: 'history', id: 'i2', pane: 'mini:%0', lines: 10 });
    link.send({ t: 'input', id: 'i3', pane: '%0', text: 'x', submit: true });
    const asks = [{ op: 'devices' }, { op: 'list', host: 'mini', path: '' }, { op: 'cancel', transfer: 'mini:x' }, { op: 'answer', request: 'mini:y', answer: 'accept' },
      { op: 'cancel', transfer: 'x' }, { op: 'host.space' }];
    asks.forEach((req, i) => link.send({ t: 'files', id: `f${i}`, req }));
    await vi.waitFor(() => expect(link.got.filter((m) => m.t === 'filesReply')).toHaveLength(asks.length));
    store.emit('screen', { pane: 'mini:%0', seq: 2, lines: ['secret'] });
    files.emit('transfers', files.snapshot());
    link.send({ t: 'ping' });
    await vi.waitFor(() => expect(link.got.at(-1)).toEqual({ t: 'pong' }));

    expect(JSON.stringify(link.got)).not.toMatch(/mini|secret|gone-mac/);
    const lists = link.got.flatMap((m) => (m.t === 'transfers' ? [m.transfers.map((t) => t.id)] : []));
    expect(lists).toEqual([['n'], ['x', 'n']]); // `air` is known by that name once it offered its files
    expect(link.got.filter((m) => m.t === 'ack')).toEqual([
      { t: 'ack', id: 'i1', ok: false, error: 'unknown pane' }, { t: 'ack', id: 'i2', ok: false, error: 'unknown pane' }, { t: 'ack', id: 'i3', ok: true },
    ]);
    expect(input.mock.calls).toEqual([['%0', 'x', true]]);
    expect(handled).toEqual(['cancel', 'host.space']);
    expect(phone.got.filter((m) => m.t === 'event' || m.t === 'panes')).toHaveLength(2); // a phone still gets everything
  });

  it('a linked Mac stays one while its session is being replaced', async () => {
    const link = auth.login(true, PHONE, { link: 'c'.repeat(32), device: { name: 'air', type: 'computer' } }).cookie.split(';')[0]!;
    const id = auth.peekSession(link, PHONE)!;
    auth.login(true, PHONE, { replaces: link });
    await expect(devices.handle({ id: 'x', sessionId: id }, { op: 'list' })).rejects.toThrow('not allowed');
    expect((await openSocket(link)).got[0]).toMatchObject({ panes: [PANES[0]] });
  });

  it('has no link to give without a tunnel, and says why', async () => {
    const c = await connect();
    expect(await c.ask({ op: 'invite' })).toEqual({ error: expect.stringContaining('without a tunnel') });
    devices.setTunnel('starting');
    expect(await c.ask({ op: 'invite' })).toEqual({ error: expect.stringContaining('isn’t up yet') });
  });

  it('a tunnel that comes back at a new address drops the sessions of the old one', async () => {
    devices.setTunnel('up', `https://${PHONE}`);
    const c = await connect();
    auth.login(false, `127.0.0.1:${port}`);
    devices.setTunnel('retrying');
    await vi.waitFor(() => expect(c.closed()).toBe(4401));
    expect(auth.sessions()).toHaveLength(1);
  });

  it('answers a malformed request instead of leaving it hanging', async () => {
    const c = await connect();
    expect(await c.ask({ op: 'nope' } as unknown as DevicesRequest)).toEqual({ error: 'invalid request' });
  });

  it('a sign-in with the token is listed as that', async () => {
    const c = await connect();
    await new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: `/auth?token=${TOKEN}` }, (r) => { r.resume(); r.on('end', resolve); }));
    const { devices: all } = await c.ask<DeviceList>({ op: 'list' });
    expect(all.find((d) => !d.current)).toMatchObject({ name: 'Access token', type: 'script', online: false });
  });
});

describe('the setup page', () => {
  it('reaches the browser through a private file, never the command line', async () => {
    const log = join(tmp, 'opened');
    const fake = join(tmp, 'fake-open');
    writeFileSync(fake, `#!/bin/sh\nprintf %s "$*" > "${log}"\n`, { mode: 0o755 });
    const url = 'http://127.0.0.1:7777/auth?code=SECRET&x=1#/devices';
    await openInBrowser(url, fake);
    const arg = readFileSync(log, 'utf8');
    expect(arg).not.toContain('SECRET');
    expect(statSync(arg).mode & 0o777).toBe(0o600);
    expect(readFileSync(arg, 'utf8')).toContain('0;url=http://127.0.0.1:7777/auth?code=SECRET&#38;x=1#/devices');
    rmSync(arg);
    await expect(openInBrowser(url, join(tmp, 'missing'))).rejects.toThrow();
    expect(existsSync(arg)).toBe(true); // goes with the process, or after a minute
    rmSync(arg);
  });
  it('escapes the address', () => {
    expect(redirectPage('http://x/"><script>')).not.toContain('<script>');
  });

  /** Runs the sign-in page's script against a fake page at `href`. */
  async function run(href: string) {
    const el = () => ({ disabled: true, hidden: false, textContent: '', listeners: [] as (() => void)[],
      addEventListener(_: string, l: () => void) { this.listeners.push(l); }, click() { for (const l of this.listeners) l(); } });
    const els: Record<string, ReturnType<typeof el>> = { go: el(), msg: el(), app: el() };
    const u = new URL(href);
    const went: string[] = [];
    const calls: { headers: Record<string, string>; body: string }[] = [];
    vm.runInNewContext(SIGNIN_SCRIPT, {
      URLSearchParams, AbortController, setTimeout, clearTimeout, String,
      navigator: { maxTouchPoints: 5 }, localStorage: { setItem() {} },
      location: { search: u.search, hash: u.hash, hostname: u.hostname, replace: (to: string) => went.push(to) },
      document: { getElementById: (id: string) => els[id] },
      fetch: async (_: string, init: { headers: Record<string, string>; body: string }) => {
        calls.push(init);
        return { ok: true, status: 200, json: async () => ({ location: u.hostname === PHONE ? '/' : '/#k=abc' }) };
      },
    });
    await new Promise((r) => setTimeout(r, 5));
    return { calls, went, button: els.go! };
  }
  it('signs in by itself on this Mac and goes on to the setup page', async () => {
    const { calls, went } = await run('http://127.0.0.1:7777/auth?code=abc#/devices');
    expect(calls).toMatchObject([{ body: 'abc', headers: { 'x-claudetrol-touch': '5' } }]);
    expect(went).toEqual(['/#/devices']);
  });
  it('waits for the tap anywhere else, and follows no other fragment (F21)', async () => {
    const page = await run(`https://${PHONE}/auth?code=abc#//evil.example`);
    expect(page.calls).toEqual([]);
    page.button.click();
    await vi.waitFor(() => expect(page.went).toEqual(['/']));
  });
});
