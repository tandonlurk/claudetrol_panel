import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_TRANSFER_FILES } from '@claudetrol/shared';
import { readFilesConfig, saveFilesConfig, readPeers, savePeer } from '../src/config';
import { collect, listDir, numbered, searchFiles } from '../src/files/browse';
import { formatBytes } from '../src/files/errors';
import { createInbox, safeName } from '../src/files/inbox';
import { parseAgentRequest, parseFilesRequest, parseHostRequest } from '../src/files/parse';
import { createScope, nameAllowed, pathAllowed, type Scope } from '../src/files/scope';
import { createSpace } from '../src/files/space';

let home: string;
let outside: string;
let scope: Scope;
const put = (rel: string, data = 'x'): void => {
  mkdirSync(join(home, rel, '..'), { recursive: true });
  writeFileSync(join(home, rel), data);
};

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ct-files-')));
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'ct-out-')));
  process.env.CLAUDETROL_CONFIG_DIR = join(outside, 'config');
  scope = createScope(home);
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('scope', () => {
  it('knows names that usually hold secrets', () => {
    for (const n of ['.ssh', '.env', 'prod.env', 'app.env.local', 'cert.pem', 'ID_RSA', 'id_ed25519.pub', 'login.keychain-db',
      'credentials.json', 'aws-credentials.csv', 'my_secrets.yaml', 'client_secret_123.json', 'vault.kdbx', 'Passwords.csv', 'x\n.txt']) {
      expect(nameAllowed(n), n).toBe(false);
    }
    for (const n of ['report.pdf', 'environment.md', 'secretary.txt', 'monkey.png', 'talk.key', 'passwords-explained.md', 'keys.ts']) {
      expect(nameAllowed(n), n).toBe(true);
    }
  });

  it('keeps ~/Library out in any case, but not a Library folder elsewhere', () => {
    expect(pathAllowed('Library/Keychains')).toBe(false);
    expect(pathAllowed('LIBRARY')).toBe(false);
    expect(pathAllowed('dev/Library/a.txt')).toBe(true);
    expect(pathAllowed('dev/.git/config')).toBe(false);
  });

  it('refuses every way out of the home folder', async () => {
    put('a.txt');
    put('.ssh/config');
    writeFileSync(join(outside, 'secret.txt'), 's');
    symlinkSync(join(outside, 'secret.txt'), join(home, 'link.txt'));
    symlinkSync(outside, join(home, 'linkdir'));
    symlinkSync(join(home, '.ssh'), join(home, 'notssh'));
    for (const p of ['../x', 'a/../../x', '/etc/passwd', `${home}/a.txt`, 'link.txt', 'linkdir/secret.txt', '.ssh/config', 'notssh/config', 'a.txt\0']) {
      await expect(scope.resolve(p), p).rejects.toThrow();
    }
    expect((await scope.resolve('./a.txt')).rel).toBe('a.txt');
  });

  it('tells a Keynote deck from a private key', async () => {
    put('talk.key', 'PK\x03\x04rest');
    put('server.key', '-----BEGIN PRIVATE KEY-----');
    await expect(scope.resolve('server.key')).rejects.toThrow('not shared');
    expect((await scope.resolve('talk.key')).rel).toBe('talk.key');
  });
});

describe('browse', () => {
  it('lists folders first and counts what it leaves out', async () => {
    put('b.txt', 'hello');
    put('zdir/x');
    put('.hidden');
    symlinkSync('/nowhere', join(home, 'dead'));
    const l = await listDir(scope, '');
    expect(l.entries.map((e) => [e.name, e.dir, e.size])).toEqual([['zdir', true, 0], ['b.txt', false, 5]]);
    expect(l.hidden).toBe(2);
    await expect(listDir(scope, 'b.txt')).rejects.toThrow('not a folder');
  });

  it('finds by name without Spotlight, best match first, and never a protected file', async () => {
    put('deep/er/my budget 2026.xlsx');
    put('budget.xlsx');
    put('.config/budget.xlsx');
    put('app/node_modules/budget/index.js');
    const r = await searchFiles(scope, 'budget');
    expect(r.entries.map((e) => e.path)).toEqual(['budget.xlsx', 'deep/er/my budget 2026.xlsx']);
    expect((await searchFiles(scope, '2026 BUDGET')).entries).toHaveLength(1);
    expect((await searchFiles(scope, '*.xlsx')).entries).toHaveLength(2);
    await expect(searchFiles(scope, ' * ')).rejects.toThrow('nothing to search');
  });

  it('collects a folder with the names the receiver sees, and says what it skipped', async () => {
    put('proj/src/a.ts', 'aa');
    put('proj/b.ts', 'b');
    put('proj/.env', 'KEY=1');
    put('proj/node_modules/x/i.js');
    put('other/b.ts', 'bbb');
    symlinkSync(join(outside), join(home, 'proj/out'));
    const m = await collect(scope, ['proj', 'proj/b.ts', 'other/b.ts']);
    expect(m.files.map((f) => f.name)).toEqual(['proj/b.ts', 'proj/src/a.ts', 'b.ts', 'b (2).ts']);
    expect(m).toMatchObject({ bytes: 7, skipped: 3 });
    await expect(collect(scope, [''])).rejects.toThrow('home folder');
    await expect(collect(scope, ['gone'])).rejects.toThrow();
  });

  it('refuses a folder with too many files', async () => {
    mkdirSync(join(home, 'many'));
    for (let i = 0; i <= MAX_TRANSFER_FILES; i++) writeFileSync(join(home, 'many', `${i}`), '');
    await expect(collect(scope, ['many'])).rejects.toThrow('zip the folder');
  });
});

describe('space', () => {
  const make = (free: number, cap = 100, keep = 10) => createSpace({
    inbox: join(home, 'inbox'), name: 'air', limits: () => ({ maxInboxBytes: cap, keepFreeBytes: keep }), freeBytes: async () => free,
  });

  it('is limited by the cap and by the disk, whichever is tighter', async () => {
    put('inbox/air/x', 'x'.repeat(30));
    expect(await make(1000).info()).toMatchObject({ used: 30, cap: 100, available: 70 });
    expect(await make(50).info()).toMatchObject({ available: 40 });
    expect(await make(5).info()).toMatchObject({ available: 0 });
    await expect(make(1000).reserve(71)).rejects.toThrow(/received files use 30 B of 100 B/);
    await expect(make(50).reserve(41)).rejects.toThrow(/50 B free on the disk, 10 B of it kept free/);
  });

  it('never promises the same room twice', async () => {
    const s = make(1000);
    const [a, b] = await Promise.allSettled([s.reserve(60), s.reserve(60)]);
    expect([a.status, b.status]).toEqual(['fulfilled', 'rejected']);
    const r = (a as PromiseFulfilledResult<Awaited<ReturnType<typeof s.reserve>>>).value;
    r.arrived(20);
    expect((await s.info()).available).toBe(60);
    r.release();
    r.release();
    expect((await s.info()).available).toBe(100);
  });

  it('formats sizes', () => {
    expect([0, 999, 1500, 20e9, 999_960].map(formatBytes)).toEqual(['0 B', '999 B', '1.5 kB', '20 GB', '1.0 MB']);
  });
});

describe('inbox', () => {
  const save = async (landing: ReturnType<ReturnType<typeof createInbox>['landing']>, name: string, data: string): Promise<void> => {
    const p = await landing.begin();
    await new Promise<void>((r) => { p.stream.end(data, () => r()); });
    await landing.commit(p, name);
  };

  it('never overwrites, and keeps one folder together', async () => {
    const box = createInbox(join(home, 'inbox'));
    const one = box.landing('air');
    await save(one, 'a.txt', '1');
    await save(one, 'p/x.txt', '1');
    const two = box.landing('air');
    await save(two, 'a.txt', '2');
    await save(two, 'p/x.txt', '2');
    await save(two, 'p/sub/y.txt', '2');
    const at = (p: string): string => readFileSync(join(home, 'inbox/air', p), 'utf8');
    expect([at('a.txt'), at('a (2).txt'), at('p/x.txt'), at('p (2)/x.txt'), at('p (2)/sub/y.txt')]).toEqual(['1', '2', '1', '2', '2']);
    expect(two.saved()).toEqual([join(home, 'inbox/air/a (2).txt'), join(home, 'inbox/air/p (2)')]);
    expect(readdirSync(join(home, 'inbox/.partial'))).toEqual([]);
  });

  it('defuses hostile names', () => {
    expect(safeName('../../etc/passwd')).toEqual(['_.', '_.', 'etc', 'passwd']);
    expect(safeName('/abs/.zshrc')).toEqual(['abs', '_zshrc']);
    expect(safeName('a\\b\u202egpj.exe\n')).toEqual(['a_bgpj.exe_']);
    expect(Buffer.byteLength(safeName(`${'é'.repeat(300)}.pdf`)[0]!)).toBeLessThanOrEqual(200);
    expect(safeName('///')).toEqual(['file']);
    expect(numbered('a.tar.gz', 2)).toBe('a.tar (2).gz');
  });

  it('deletes only what is inside it', async () => {
    const box = createInbox(join(home, 'inbox'));
    await save(box.landing('air'), 'd/a.txt', '1');
    put('keep/me.txt');
    symlinkSync(join(home, 'keep'), join(home, 'inbox/air/link'));
    await expect(box.remove(join(home, 'keep/me.txt'))).rejects.toThrow('only received files');
    await expect(box.remove(join(home, 'inbox'))).rejects.toThrow('only received files');
    await expect(box.remove(join(home, 'inbox/air/link/me.txt'))).rejects.toThrow('only received files');
    await box.remove(join(home, 'inbox/air/link'));
    expect(readFileSync(join(home, 'keep/me.txt'), 'utf8')).toBe('x');
    await box.remove(join(home, 'inbox/air/d'));
    expect(readdirSync(join(home, 'inbox/air'))).toEqual([]);
  });
});

describe('requests', () => {
  it('are taken apart strictly', () => {
    expect(parseFilesRequest({ op: 'list', host: 'air', path: '', extra: 1 })).toEqual({ op: 'list', host: 'air', path: '' });
    expect(parseFilesRequest({ op: 'send', from: 'a', to: 'b', paths: [] })).toBeUndefined();
    expect(parseFilesRequest({ op: 'send', from: 'a', to: 'b', paths: ['x\0'] })).toBeUndefined();
    expect(parseFilesRequest({ op: 'host.list', path: '' })).toBeUndefined();
    expect(parseFilesRequest({ op: '__proto__' })).toBeUndefined();
    expect(parseFilesRequest(null)).toBeUndefined();
    const ticket = { id: 't', addresses: ['192.168.1.2'], port: 53317, fingerprint: 'A'.repeat(64) };
    const files = [{ name: 'a', path: 'a', size: 1 }];
    expect(parseHostRequest({ op: 'host.push', files, ticket })).toBeDefined();
    expect(parseHostRequest({ op: 'host.push', files, ticket: { ...ticket, addresses: ['evil.example'] } })).toBeUndefined();
    expect(parseHostRequest({ op: 'host.push', files: [{ name: 'a', path: 'a', size: -1 }], ticket })).toBeUndefined();
  });

  it('from agents are limited to looking and fetching', () => {
    expect(parseAgentRequest({ op: 'get', host: 'air', path: 'a' })).toBeDefined();
    for (const op of ['send', 'remove', 'answer', 'cancel', 'host.list']) {
      expect(parseAgentRequest({ op, host: 'a', path: 'a', from: 'a', to: 'near:x', paths: ['a'], request: 'r', answer: 'accept', transfer: 't' })).toBeUndefined();
    }
  });
});

describe('config', () => {
  it('is off by default, survives bad values, and keeps the share flag', () => {
    expect(readFilesConfig()).toMatchObject({ enabled: false, maxInboxBytes: 20e9, keepFreeBytes: 10e9 });
    saveFilesConfig({ enabled: true, maxInboxBytes: -5, trusted: [{ fingerprint: 'bad', name: 'x' }] });
    expect(readFilesConfig()).toMatchObject({ enabled: true, maxInboxBytes: 20e9, trusted: [] });
    savePeer({ name: 'air', url: 'http://a:1', token: 'ab'.repeat(32), share: true });
    savePeer({ name: 'mini', url: 'http://b:1', token: 'ab'.repeat(32) });
    expect(readPeers().file.peers.map((p) => p.share)).toEqual([true, undefined]);
  });
});
