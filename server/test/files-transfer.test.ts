// Real transfers between two hosts in this process: LocalSend over TLS on loopback.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FileDevice, Transfer, TransferCheck } from '@claudetrol/shared';
import { readFilesConfig, saveFilesConfig } from '../src/config';
import { createLocalHost, type LocalHost } from '../src/files/host';
import { loadIdentity, type Identity } from '../src/files/localsend/identity';
import { post, sendFiles } from '../src/files/localsend/sender';
import { createScope } from '../src/files/scope';
import { createFilesService, type FilesService } from '../src/files/service';

interface Mac { name: string; root: string; config: string; host: LocalHost; svc: FilesService; id: Identity }
let tmp: string;
let a: Mac;
let b: Mac;
let free = 1e12;

async function mac(name: string): Promise<Mac> {
  const root = join(tmp, name);
  const config = join(tmp, `${name}-config`);
  mkdirSync(root);
  process.env.CLAUDETROL_CONFIG_DIR = config;
  saveFilesConfig({ port: 0 });
  let svc: FilesService | undefined;
  const host = createLocalHost({
    name, scope: createScope(root), inboxDir: join(root, 'claudetrol-inbox'), discover: false, bindHost: '0.0.0.0', pauseScale: 0,
    freeBytes: async () => free, onChange: () => svc?.touched(), onNearby: (r) => svc?.nearbyReceive(r), log: () => {},
  });
  await host.start();
  svc = createFilesService(host);
  return { name, root, config, host, svc, id: await loadIdentity() };
}
const until = async <T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 10_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};
const outcome = (m: Mac, id: string): Promise<Transfer> =>
  until(() => m.svc.snapshot().transfers.find((t) => t.id === id && t.endedAt !== undefined));
const send = async (m: Mac, from: string, to: string, paths: string[]): Promise<Transfer> =>
  outcome(m, ((await m.svc.handle({ op: 'send', from, to, paths })) as { transfer: string }).transfer);
const partials = (m: Mac): string[] => {
  const d = join(m.root, 'claudetrol-inbox/.partial');
  return existsSync(d) ? readdirSync(d) : [];
};
const sha = (f: string): string => createHash('sha256').update(readFileSync(f)).digest('hex');

beforeEach(async () => {
  free = 1e12;
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ct-xfer-')));
  a = await mac('studio');
  b = await mac('air');
  a.svc.addRemote({ name: 'air', direct: true, device: () => ({ status: 'online' }), call: ((r: never) => b.svc.handleHost(r)) as never });
  // b reaches a like a shared hub connection: reading ops only.
  b.svc.addRemote({ name: 'studio', device: () => ({ status: 'online', readOnly: true }), call: ((r: never) => a.svc.handleHost(r, true)) as never });
});
afterEach(async () => {
  await a.svc.stop();
  await b.svc.stop();
  rmSync(tmp, { recursive: true, force: true });
});

describe('Mac to Mac', () => {
  it('makes a v3 certificate: LocalSend refuses v1', async () => {
    const { cert } = await loadIdentity();
    const text = execFileSync('/usr/bin/openssl', ['x509', '-noout', '-text'], { input: cert, encoding: 'utf8' });
    expect(text).toMatch(/Version: 3/);
  });

  it('sends a folder and a big file, intact, both ways', async () => {
    mkdirSync(join(a.root, 'proj/src'), { recursive: true });
    writeFileSync(join(a.root, 'proj/src/a.bin'), randomBytes(3_000_000));
    writeFileSync(join(a.root, 'proj/empty'), '');
    writeFileSync(join(a.root, 'big.bin'), randomBytes(20_000_000));
    const t = await send(a, 'studio', 'air', ['proj', 'big.bin']);
    expect(t).toMatchObject({ state: 'done', files: 3, bytes: 23_000_000, done: 23_000_000, title: 'proj and 1 more', by: 'panel' });
    const inbox = join(b.root, 'claudetrol-inbox/studio');
    expect(t.saved).toEqual([join(inbox, 'proj'), join(inbox, 'big.bin')]);
    expect(sha(join(inbox, 'big.bin'))).toBe(sha(join(a.root, 'big.bin')));
    expect(sha(join(inbox, 'proj/src/a.bin'))).toBe(sha(join(a.root, 'proj/src/a.bin')));
    expect(readFileSync(join(inbox, 'proj/empty'))).toHaveLength(0);
    expect(partials(b)).toEqual([]);

    writeFileSync(join(b.root, 'note.txt'), 'hi');
    expect((await send(a, 'air', 'studio', ['note.txt'])).state).toBe('done');
    expect(readFileSync(join(a.root, 'claudetrol-inbox/air/note.txt'), 'utf8')).toBe('hi');
  });

  it('warns before, and refuses, when it does not fit, without sending anything', async () => {
    writeFileSync(join(a.root, 'big.bin'), randomBytes(5000));
    process.env.CLAUDETROL_CONFIG_DIR = b.config;
    saveFilesConfig({ maxInboxBytes: 1000 });
    const c = (await a.svc.handle({ op: 'check', from: 'studio', to: 'air', paths: ['big.bin'] })) as TransferCheck;
    expect(c).toMatchObject({ fits: false, bytes: 5000, space: { available: 1000 } });
    expect(c.reason).toMatch(/Not enough room on air: this needs 5.0 kB and 1.0 kB is available/);
    await expect(a.svc.handle({ op: 'send', from: 'studio', to: 'air', paths: ['big.bin'] })).rejects.toMatchObject({ code: 'no_space' });
    expect(existsSync(join(b.root, 'claudetrol-inbox/studio'))).toBe(false);
    saveFilesConfig({ maxInboxBytes: 1e9, keepFreeBytes: 1e9 });
    free = 1e9 + 4999;
    await expect(a.svc.handle({ op: 'send', from: 'studio', to: 'air', paths: ['big.bin'] })).rejects.toThrow(/kept free/);
  });

  it('cancels a running transfer and leaves nothing behind', async () => {
    writeFileSync(join(a.root, 'big.bin'), '');
    truncateSync(join(a.root, 'big.bin'), 8e9); // sparse
    const { transfer } = (await a.svc.handle({ op: 'send', from: 'studio', to: 'air', paths: ['big.bin'] })) as { transfer: string };
    await until(() => partials(b).length > 0);
    await a.svc.handle({ op: 'cancel', transfer });
    expect((await outcome(a, transfer)).state).toBe('cancelled');
    await until(() => partials(b).length === 0);
    expect(existsSync(join(b.root, 'claudetrol-inbox/studio'))).toBe(false);
    expect(await b.svc.handleHost({ op: 'host.space' })).toMatchObject({ used: 0, available: 20e9 });
  });

  it('lets an agent fetch from the other Mac, and not send, delete or read protected files', async () => {
    writeFileSync(join(a.root, 'data.csv'), '1,2');
    writeFileSync(join(a.root, '.env'), 'K=1');
    const found = (await b.svc.handleAgent({ op: 'search', host: 'studio', query: 'data' })) as { entries: { path: string }[] };
    expect(found.entries.map((e) => e.path)).toEqual(['data.csv']);
    const { transfer } = (await b.svc.handleAgent({ op: 'get', host: 'studio', path: '~/data.csv' })) as { transfer: string };
    const t = await outcome(b, transfer);
    expect(t).toMatchObject({ state: 'done', by: 'agent', from: 'studio', to: 'air' });
    expect(readFileSync(t.saved![0]!, 'utf8')).toBe('1,2');
    await expect(b.svc.handleAgent({ op: 'get', host: 'studio', path: '.env' })).rejects.toMatchObject({ code: 'denied' });
    // Over a shared connection: reading only.
    await expect(a.svc.handleHost({ op: 'host.remove', path: 'data.csv' }, true)).rejects.toMatchObject({ code: 'denied' });
    await expect(b.svc.handle({ op: 'send', from: 'air', to: 'studio', paths: ['claudetrol-inbox'] })).rejects.toMatchObject({ code: 'denied' });
  });

  it("shows the other Mac's own transfers under the names used here", async () => {
    a.svc.addRemote({
      name: 'mini', device: () => ({ status: 'online' }), call: (async () => ({})) as never,
      transfers: () => ({
        t: 'transfers', self: 'mac-mini-2', requests: [],
        transfers: [
          { id: 'x', from: 'studio', to: 'mac-mini-2', title: 't', files: 1, bytes: 1, done: 1, state: 'done', by: 'agent', startedAt: 1 },
          { id: 'air:y', from: 'q', to: 'z', title: 't', files: 1, bytes: 1, done: 1, state: 'done', by: 'agent', startedAt: 1 },
        ],
      }),
    });
    expect(a.svc.snapshot().transfers.map((t) => [t.id, t.from, t.to])).toEqual([['mini:x', 'studio', 'mini']]);
  });
});

describe('the LocalSend port', () => {
  const push = (from: Identity, opts: Partial<Parameters<typeof sendFiles>[0]> = {}): Promise<number> => sendFiles({
    identity: from, scope: createScope(a.root), files: [{ name: 'n.txt', path: 'n.txt', size: 2 }], signal: new AbortController().signal, acceptMs: 5000,
    info: { alias: 'Phone', version: '2.1', fingerprint: from.fingerprint, port: 1, protocol: 'https', download: false },
    target: { addresses: ['127.0.0.1'], port: b.host.port(), fingerprint: b.host.fingerprint() },
    onProgress() {}, onAccepted() {}, ...opts,
  });
  beforeEach(() => {
    writeFileSync(join(a.root, 'n.txt'), 'hi');
    process.env.CLAUDETROL_CONFIG_DIR = b.config;
  });

  it('sends nothing to a device with another certificate', async () => {
    await expect(push(a.id, { target: { addresses: ['127.0.0.1'], port: b.host.port(), fingerprint: 'A'.repeat(64) } })).rejects.toMatchObject({ code: 'offline' });
    expect(b.host.requests()).toEqual([]);
  });

  it('asks before taking files from an unknown device, and remembers "always"', async () => {
    const declined = push(a.id);
    const [r] = await until(() => { const x = b.svc.snapshot().requests; return x.length ? x : undefined; });
    expect(r).toMatchObject({ host: 'air', device: 'Phone (127.0.0.1)', names: ['n.txt'], files: 1, bytes: 2 });
    await expect(push(a.id)).rejects.toThrow('busy'); // one question at a time
    await b.svc.handle({ op: 'answer', request: r!.id, answer: 'decline' });
    await expect(declined).rejects.toThrow('declined');
    expect(existsSync(join(b.root, 'claudetrol-inbox/Phone'))).toBe(false);

    const ok = push(a.id);
    const [r2] = await until(() => { const x = b.svc.snapshot().requests; return x.length ? x : undefined; });
    await b.svc.handle({ op: 'answer', request: r2!.id, answer: 'always' });
    await ok;
    expect(readFilesConfig().trusted).toEqual([{ fingerprint: a.id.fingerprint, name: 'Phone' }]);
    await push(a.id); // no question this time
    expect(readdirSync(join(b.root, 'claudetrol-inbox/Phone')).sort()).toEqual(['n (2).txt', 'n.txt']);
    const done = await until(() => { const t = b.svc.snapshot().transfers; return t.length === 2 && t.every((x) => x.state === 'done') && t; });
    expect(done[0]).toMatchObject({ from: 'Phone', to: 'air', by: 'nearby' });
  });

  it('applies the space limit to trusted devices too', async () => {
    saveFilesConfig({ trusted: [{ fingerprint: a.id.fingerprint, name: 'Phone' }], maxInboxBytes: 1 });
    await expect(push(a.id)).rejects.toMatchObject({ code: 'no_space' });
    expect(b.svc.snapshot().transfers[0]).toMatchObject({ state: 'failed' });
  });

  it('accepts only the announced files for a ticket', async () => {
    const ticket = (await b.svc.handleHost({ op: 'host.receive', from: 'studio', fingerprint: a.id.fingerprint, files: [{ name: 'n.txt', size: 3 }] })) as { id: string };
    const other = push(a.id); // same sender, another size: not the ticket's files, so it has to ask
    await until(() => b.host.requests().length === 1);
    b.host.answer(b.host.requests()[0]!.id, 'decline');
    await expect(other).rejects.toThrow('declined');
    await expect(b.svc.handleHost({ op: 'host.received', ticket: ticket.id })).rejects.toThrow('did not finish');
  });

  it('refuses a client without a certificate, a stolen session, and extra bytes', async () => {
    const raw = (path: string, body: string | Buffer, id?: Identity): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
      const socket = tls.connect({ host: '127.0.0.1', port: b.host.port(), rejectUnauthorized: false, ...(id ? { cert: id.cert, key: id.key } : {}) }, () => {
        const req = http.request({ createConnection: () => socket, method: 'POST', path: `/api/localsend/v2${path}`, headers: { 'Content-Length': Buffer.byteLength(body) } }, (res) => {
          let s = '';
          res.on('data', (c) => { s += String(c); });
          res.on('end', () => { socket.destroy(); resolve({ status: res.statusCode!, body: s }); });
        });
        req.on('error', reject);
        req.end(body);
      });
      socket.on('error', reject);
    });
    const ask = (id: Identity): string => JSON.stringify({
      info: { alias: 'P', fingerprint: id.fingerprint, port: 1, protocol: 'https' }, files: { x: { id: 'x', fileName: '../../e.txt', size: 2, fileType: 'a/b' } },
    });
    expect((await raw('/prepare-upload', ask(a.id))).status).toBe(403);
    expect((await raw('/prepare-upload', ask(b.id), a.id)).status).toBe(403); // claims to be someone else
    saveFilesConfig({ trusted: [{ fingerprint: a.id.fingerprint, name: 'P' }] });
    const open = async (): Promise<string> => {
      const r = JSON.parse((await raw('/prepare-upload', ask(a.id), a.id)).body) as { sessionId: string; files: { x: string } };
      return `/upload?sessionId=${r.sessionId}&fileId=x&token=${r.files.x}`;
    };
    const q = await open();
    expect((await raw(q, 'hi')).status).toBe(403); // right token, no certificate
    expect((await raw(q, 'hi', b.id)).status).toBe(403); // right token, another device
    expect((await raw(q, 'hello', a.id)).status).toBe(500);
    expect((await raw(q, 'hi', a.id)).status).toBe(403); // the session ended with the bad upload
    expect(partials(b)).toEqual([]);
    expect((await raw(await open(), 'hi', a.id)).status).toBe(200);
    expect(readFileSync(join(b.root, 'claudetrol-inbox/P/_./_./e.txt'), 'utf8')).toBe('hi');
  });

  it('answers register like any LocalSend device', async () => {
    const info = await post(a.id, { addresses: ['127.0.0.1'], port: b.host.port(), fingerprint: b.host.fingerprint() }, '/register', '{"alias":"x","fingerprint":"y"}');
    expect(info).toMatchObject({ alias: 'air', fingerprint: b.host.fingerprint(), protocol: 'https' });
    const d = (await b.svc.handle({ op: 'devices' })) as FileDevice[];
    expect(d.map((x) => x.id)).toEqual(['air', 'studio']); // an unproven fingerprint is not listed
  });
});
