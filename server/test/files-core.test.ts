import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_TRANSFER_FILES } from '@claudetrol/shared';
import { readFilesConfig, saveFilesConfig, readPeers, savePeer } from '../src/config';
import { collect, listDir, numbered, searchFiles } from '../src/files/browse';
import { describeError, formatBytes } from '../src/files/errors';
import { createInbox, safeName } from '../src/files/inbox';
import { parseAgentRequest, parseFilesRequest, parseHostRequest } from '../src/files/parse';
import { createScope, nameAllowed, pathAllowed, type Scope } from '../src/files/scope';
import { createSpace } from '../src/files/space';

/** Stand-ins for Spotlight and for something changing the disk mid-request; unset means the real thing. */
const fake = vi.hoisted(() => ({
  mdfind: undefined as undefined | ((query: string, signal: AbortSignal, done: (err: Error | null, out: string) => void) => void),
  before: {} as { stat?: (p: string) => void; readdir?: (p: string) => void },
  /** A promise returned here stands in for the disk call. */
  hang: undefined as undefined | ((name: string, p: string) => Promise<unknown> | undefined),
  after: {} as { stat?: (p: string) => void; readdir?: (p: string) => void },
}));
vi.mock('node:child_process', async (actual) => {
  const real = await actual<typeof import('node:child_process')>();
  const execFile = (...a: any[]): unknown => (fake.mdfind && a[0] === '/usr/bin/mdfind'
    ? fake.mdfind(a[1].at(-1), a[2].signal, a[3])
    : (real.execFile as (...x: any[]) => unknown)(...a));
  return { ...real, execFile };
});
vi.mock('node:fs/promises', async (actual) => {
  const real = await actual<typeof import('node:fs/promises')>();
  const hooked = (name: 'stat' | 'readdir' | 'realpath') => async (p: string, ...rest: unknown[]) => {
    const stuck = fake.hang?.(name, String(p));
    if (stuck) await stuck;
    if (name !== 'realpath') fake.before[name]?.(String(p));
    try {
      return await (real[name] as (...x: unknown[]) => Promise<unknown>)(p, ...rest);
    } finally {
      if (name !== 'realpath') fake.after[name]?.(String(p));
    }
  };
  return { ...real, stat: hooked('stat'), readdir: hooked('readdir'), realpath: hooked('realpath') };
});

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
  fake.mdfind = undefined;
  fake.before = {};
  fake.after = {};
  fake.hang = undefined;
  vi.useRealTimers();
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

  it('knows the backups and copies of them, and the other common names', async () => {
    for (const n of ['credentials.json.bak', 'secrets.yaml.old', 'passwords.txt~', 'server.pem.bak', 'vault.kdbx.zip', 'prod.env_backup',
      'server.pem.', 'server.pem ', 'server.pem.orig.gz', 'cert.p12 (1)', 'credentials', 'Credentials.old', 'private_key.txt', 'my-private-key',
      'passwords.docx', 'Work Passwords 2026.xlsx', 'passwords.md', 'secrets.pdf', 'kubeconfig', 'prod.kubeconfig', 'terraform.tfstate',
      'terraform.tfstate.backup', 'recovery-codes.txt', 'github-recovery-codes', 'backup codes.pdf']) {
      expect(nameAllowed(n), n).toBe(false);
    }
    for (const n of ['passwords-explained.md', 'passwords-explained.md.bak', 'credentials-ui.png', 'keynote.key', 'report.pdf.zip',
      'notes copy.txt', 'Secret Santa.xlsx', 'The Secret Garden.pages', 'private-key-rotation.md', 'privateKey.ts', 'recovery-codes.ts',
      'kubeconfig.go', 'backup.tar.gz', 'photos (2)', 'old', 'environment.md.old']) {
      expect(nameAllowed(n), n).toBe(true);
    }
    put('server.key.bak', '-----BEGIN PRIVATE KEY-----');
    put('keynote.key', 'PK\x03\x04rest');
    put('keynote.key.old', 'PK\x03\x04rest');
    await expect(scope.resolve('server.key.bak')).rejects.toThrow('not shared');
    expect((await scope.resolve('keynote.key')).rel).toBe('keynote.key');
    expect((await scope.resolve('keynote.key.old')).rel).toBe('keynote.key.old');
  });

  it('knows duplicates and rotated copies too', () => {
    for (const n of ['passwords (1).docx', 'passwords copy.docx', 'kubeconfig (1).yaml', 'private_key (1).txt', 'github-recovery-codes (1).txt',
      'wallet (1).dat', 'wallet copy.dat', 'env (1).local', 'prod.env copy 2', 'credentials copy 2', 'credentials.json.1', 'credentials.json.tmp',
      'credentials.json.prev', 'server.pem.1', 'vault.kdbx - Copy', 'passwords - Copy (2).xlsx']) {
      expect(nameAllowed(n), n).toBe(false);
    }
    for (const n of ['report (1).pdf', 'notes copy 2.txt', 'chapter.2', 'photo - Copy.jpg', 'passwords-explained (1).md', 'log.txt.1', 'IMG (12).png']) {
      expect(nameAllowed(n), n).toBe(true);
    }
  });

  it('refuses names without an extension for files, not for folders', async () => {
    for (const d of ['src/auth/credentials', 'recovery-codes', 'lib/private_key', 'recovery_keys']) put(`${d}/index.ts`);
    put('src/auth/credentials/secrets.json');
    put('proj/credentials');
    put('proj/recovery-codes');
    put('proj/a.txt');
    symlinkSync(join(home, 'proj/credentials'), join(home, 'innocent'));
    for (const d of ['src/auth/credentials', 'recovery-codes', 'lib/private_key', 'recovery_keys']) {
      expect((await scope.resolve(`${d}/index.ts`)).rel).toBe(`${d}/index.ts`);
    }
    expect((await listDir(scope, 'src/auth')).entries.map((e) => e.name)).toEqual(['credentials']);
    expect((await collect(scope, ['src'])).files.map((f) => f.name)).toEqual(['src/auth/credentials/index.ts']);
    expect((await listDir(scope, 'proj')).entries.map((e) => e.name)).toEqual(['a.txt']);
    expect(await collect(scope, ['proj'])).toMatchObject({ skipped: 2 });
    for (const p of ['proj/credentials', 'proj/recovery-codes', 'proj/gone/credentials', 'innocent']) {
      await expect(scope.resolve(p), p).rejects.toMatchObject({ code: 'denied' });
    }
    expect((await searchFiles(scope, 'credentials')).entries.map((e) => e.path)).toEqual(['src/auth/credentials']);
  });

  it('does not say through a link whether an excluded file exists', async () => {
    put('Library/Keychains/login.db');
    symlinkSync(home, join(home, 'me'));
    symlinkSync(outside, join(home, 'ext'));
    for (const p of ['me/Library/Keychains/login.db', 'me/Library/Keychains/nope', 'ext/nope', 'ext/nope/deeper']) {
      await expect(scope.resolve(p), p).rejects.toMatchObject({ code: 'denied' });
    }
    await expect(scope.resolve('me/gone/x')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('sends no path in an error, and says a lost connection in words', async () => {
    symlinkSync('loopb', join(home, 'loopa'));
    symlinkSync('loopa', join(home, 'loopb'));
    for (const p of ['loopa', Array(6).fill('a'.repeat(200)).join('/')]) { // a loop, and a path too long as a whole
      const sent = describeError(await scope.resolve(p).catch((e: unknown) => e));
      expect(sent.code).toBe('failed');
      expect(sent.error).not.toContain('/');
    }
    for (const code of ['EPIPE', 'ECONNRESET']) {
      expect(describeError(Object.assign(new Error(`write ${code}`), { code }))).toEqual({ code: 'failed', error: 'the connection was lost' });
    }
  });

  // What another process on the Mac could do between a check and the use of its result.
  describe.skipIf(process.platform !== 'darwin')('with a folder swapped for a link to a hidden one', () => {
    let d: string;
    const swap = (): void => {
      renameSync(d, `${d}.keep`);
      symlinkSync(join(home, '.ssh'), d);
    };
    const restore = (): void => {
      unlinkSync(d);
      renameSync(`${d}.keep`, d);
    };
    const once = (match: (p: string) => boolean, fn: () => void) => {
      let done = false;
      return (p: string): void => {
        if (!done && match(p)) { done = true; fn(); }
      };
    };
    beforeEach(() => {
      d = join(home, 'work/d');
      put('work/d/notes', 'fine');
      put('.ssh/notes', 'TOPSECRET');
      put('.ssh/only_in_ssh');
    });

    it('does not open the hidden file', async () => {
      fake.before.stat = once((p) => p === join(d, 'notes'), swap);
      await expect(scope.open('work/d/notes')).rejects.toThrow('changed while');
    });

    it('does not list the hidden folder, whether it stays swapped or not', async () => {
      fake.before.stat = once((p) => p === d, swap);
      await expect(listDir(scope, 'work/d')).rejects.toThrow('changed while');
      restore();
      fake.before.stat = once((p) => p === d, swap);
      fake.after.stat = once((p) => p === d, restore);
      await expect(listDir(scope, 'work/d')).rejects.toThrow('changed while');
    });

    it('lists the folder that was checked even when the swap comes during the listing', async () => {
      const listing = (p: string): boolean => p === d || p.startsWith('/.vol/');
      fake.before.readdir = once(listing, swap);
      fake.after.readdir = once(listing, restore);
      const l = await listDir(scope, 'work/d');
      expect([l.entries.map((e) => e.name), l.hidden]).toEqual([['notes'], 0]);
    });

    it('still lists on a volume that cannot list by inode', async () => {
      fake.before.readdir = (p) => {
        if (p.startsWith('/.vol/')) throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
      };
      expect((await listDir(scope, 'work/d')).entries.map((e) => e.name)).toEqual(['notes']);
    });
  });

  it('checks hostile names in linear time, and none longer than a disk can hold', async () => {
    const names = [' ', '.~ ', '.bak', 'secret ', '_password.', 'private-', 'recovery-', 'backup codes ', 'recovery key 1']
      .map((unit) => `a${unit.repeat(4096 / unit.length)}x`);
    const started = performance.now();
    // Far more than one request can carry. Quadratic matching took several seconds here; this takes milliseconds.
    for (let i = 0; i < 1000; i++) pathAllowed(`${i}${names[i % names.length]!}`);
    expect(performance.now() - started).toBeLessThan(1000);
    expect([nameAllowed('a'.repeat(255)), nameAllowed('a'.repeat(256))]).toEqual([true, false]);
    await expect(scope.resolve('a'.repeat(256))).rejects.toMatchObject({ code: 'bad_request', message: 'that name is too long' });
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

  it('does not take the whole home folder through a link, or read folders for ever', async () => {
    put('d/a.txt');
    symlinkSync(home, join(home, 'me'));
    await expect(collect(scope, ['me'])).rejects.toThrow('home folder');
    await expect(collect(scope, ['d'], -1)).rejects.toThrow('takes too long');
  });

  it('refuses a folder with too many files', async () => {
    mkdirSync(join(home, 'many'));
    for (let i = 0; i <= MAX_TRANSFER_FILES; i++) writeFileSync(join(home, 'many', `${i}`), '');
    await expect(collect(scope, ['many'])).rejects.toThrow('zip the folder');
  });
});

describe('search', () => {
  type Done = (err: Error | null, out: string) => void;
  const hits = (...rel: string[]): string => rel.map((r) => `${join(home, r)}\0`).join('');
  /** A Spotlight that answers when told to, or when the search makes it give up. */
  const held = (): { query: string; done: () => void }[] => {
    const calls: { query: string; done: () => void }[] = [];
    fake.mdfind = (query, signal, done: Done) => {
      let over = false;
      const end = (err: Error | null): void => {
        if (!over) { over = true; calls.splice(calls.indexOf(call), 1); done(err, ''); }
      };
      const call = { query, done: () => end(null) };
      calls.push(call);
      signal?.addEventListener('abort', () => end(new Error('aborted')));
    };
    return calls;
  };

  it('ranks only so many hits, and says there may be more', async () => {
    put('a_real');
    put('a_late');
    const filler = Array.from({ length: 4999 }, (_, i) => `zz/a${i}`);
    fake.mdfind = (_q, _s, done) => done(null, hits('a_real', ...filler, 'a_late'));
    const r = await searchFiles(scope, 'a');
    expect(r.entries.map((e) => e.path)).toEqual(['a_real']); // 'a_late' is the 5001st
    expect(r.partial).toBe(true);
  });

  it('still finds the exact name past that', async () => {
    put('deep/wanted.txt');
    const filler = Array.from({ length: 6000 }, (_, i) => `zz/old wanted.txt ${i}`);
    fake.mdfind = (_q, _s, done) => done(null, hits(...filler, 'deep/wanted.txt'));
    expect(await searchFiles(scope, 'wanted.txt')).toMatchObject({ entries: [{ path: 'deep/wanted.txt' }], partial: true });
  });

  it('says so when Spotlight was cut off, and drops the half path at the end', async () => {
    put('budget');
    put('budget-2');
    fake.mdfind = (_q, _s, done) => done(Object.assign(new Error('timed out'), { killed: true }), `${hits('budget-2')}${join(home, 'budget')}`);
    expect(await searchFiles(scope, 'budget')).toMatchObject({ entries: [{ path: 'budget-2' }], partial: true });
  });

  it('looks further when everything Spotlight found is refused', async () => {
    put('keys/prodserver.key', '-----BEGIN PRIVATE KEY-----');
    put('deep/prodserver-notes.txt');
    fake.mdfind = (_q, _s, done) => done(null, hits('keys/prodserver.key'));
    expect((await searchFiles(scope, 'prodserver')).entries.map((e) => e.path)).toEqual(['deep/prodserver-notes.txt']);
  });

  /** Makes the matching disk calls hang until they are let go. */
  const stick = (match: (name: string, p: string) => boolean): (() => void) => {
    let release!: () => void;
    const stuck = new Promise<void>((r) => { release = r; });
    fake.hang = (name, p) => (match(name, p) ? stuck : undefined);
    return () => { fake.hang = undefined; release(); };
  };

  // Every disk call a search waits for.
  it.each([
    ['finding the home folder', (name: string, p: string) => name === 'realpath' && p === home, []],
    ['reading a folder', (name: string, p: string) => name === 'readdir' && p === join(home, 'stuck'), ['b-match', 'stuck']],
    ['looking up a hit', (name: string, p: string) => name === 'stat' && p === join(home, 'stuck'), ['b-match']],
  ])('gives up its turn when %s never returns', async (_what, match, found) => {
    put('b-match'); // both names have a "t", which the first search asks for
    mkdirSync(join(home, 'stuck'));
    fake.mdfind = (q, _s, done) => done(null, '');
    const release = stick(match);
    const first = searchFiles(scope, 't');
    const second = searchFiles(scope, 'b-match');
    const a = await first; // cut 2 s after the start, since another is waiting
    expect(a.partial).toBe(true);
    expect(a.entries.map((e) => e.name).sort()).toEqual(found);
    release();
    expect((await second).entries.map((e) => e.name)).toEqual(['b-match']);
  }, 15_000);

  it('gives up by itself when nothing is waiting', async () => {
    put('match');
    mkdirSync(join(home, 'stuck'));
    fake.mdfind = (_q, _s, done) => done(null, '');
    let reached = false;
    stick((name, p) => name === 'readdir' && p === join(home, 'stuck') && (reached = true));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let answer: unknown;
    void searchFiles(scope, 'match').then((r) => { answer = r; });
    while (!reached) await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(11_000); // the second of grace after it then passes unused
    vi.useRealTimers();
    await vi.waitFor(() => expect(answer).toMatchObject({ entries: [{ path: 'match' }], partial: true }));
  });

  it('runs one search at a time, and drops the oldest waiting ones', async () => {
    const calls = held();
    const all = ['q0', 'q1', 'q2', 'q3', 'q4', 'q5', 'q6'].map((q) => searchFiles(scope, q, 0).then(() => q, (e: Error) => e.message));
    const ran: string[] = [];
    for (let i = 0; i < 5; i++) {
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      ran.push(calls[0]!.query);
      calls[0]!.done();
      await vi.waitFor(() => expect(calls[0]?.query).not.toBe(ran.at(-1)));
    }
    expect(ran).toEqual(['q0', 'q3', 'q4', 'q5', 'q6']);
    const dropped = 'too many searches at once: try again';
    expect(await Promise.all(all)).toEqual(['q0', dropped, dropped, 'q3', 'q4', 'q5', 'q6']);
  });

  it('cuts a slow search short when another is waiting', async () => {
    const calls = held();
    const slow = searchFiles(scope, 'slow', 0);
    const next = searchFiles(scope, 'next', 0);
    await vi.waitFor(() => expect(calls[0]?.query).toBe('next'), { timeout: 3000 });
    calls[0]!.done();
    expect(await slow).toMatchObject({ partial: true });
    await next;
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
