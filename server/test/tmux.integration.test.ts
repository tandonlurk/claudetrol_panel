// Runs against an ISOLATED tmux server (-L ct-a1). Never point these tests at the default server:
// one of its panes is a live Claude session and sending keys to it would corrupt it.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectKind } from '../src/status.js';
import { capTitle, createTmuxClient, parsePaneList } from '../src/tmux.js';
import type { RawPane } from '../src/types.js';

const SOCKET = `ct-a1-${process.pid}`; // unique per run so parallel `npm test`s don't kill each other's server

function hasTmux(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Raw tmux on the isolated server only (-f /dev/null: ignore the user's config for stable indexes). */
function tmuxIso(...args: string[]): string {
  return execFileSync('tmux', ['-L', SOCKET, '-f', '/dev/null', ...args], { encoding: 'utf8' });
}

function killServer(): void {
  try {
    execFileSync('tmux', ['-L', SOCKET, 'kill-server'], { stdio: 'ignore' });
  } catch { /* not running */ }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!hasTmux())('tmux client (isolated server)', () => {
  const tmux = createTmuxClient({ socket: SOCKET });
  let panes: RawPane[] = [];
  let first = '';

  async function waitForScreen(pane: string, re: RegExp, history = 0): Promise<string[]> {
    const end = Date.now() + 5000;
    for (;;) {
      const { lines } = await tmux.capture(pane, { ansi: false, history });
      if (re.test(lines.join('\n'))) return lines;
      if (Date.now() > end) throw new Error(`timed out waiting for ${re}; screen:\n${lines.join('\n')}`);
      await sleep(50);
    }
  }

  beforeAll(async () => {
    killServer();
    const env: NodeJS.ProcessEnv = { ...process.env, PS1: '$ ' };
    delete env.TMUX;
    execFileSync('tmux', ['-L', SOCKET, '-f', '/dev/null', 'new-session', '-d', '-s', 't', '-x', '100', '-y', '30',
      'bash --norc --noprofile'], { env });
    tmuxIso('split-window', '-t', 't', 'bash --norc --noprofile');
    // tmux starts the command via `$SHELL -c`, so for a moment pane_current_command is the login shell
    // (e.g. zsh) before it execs bash. Wait for both panes to settle.
    const end = Date.now() + 5000;
    do {
      panes = await tmux.listPanes();
      if (panes.length === 2 && panes.every((p) => p.command === 'bash')) break;
      await sleep(50);
    } while (Date.now() < end);
    first = panes[0].id;
    await waitForScreen(first, /\$/);
  });

  afterAll(() => {
    killServer();
  });

  it('lists panes with all fields', () => {
    expect(panes).toHaveLength(2);
    for (const [i, p] of panes.entries()) {
      expect(p.id).toMatch(/^%\d+$/);
      expect(p.session).toBe('t');
      expect(p.window).toBe(0);
      expect(p.index).toBe(i);
      expect(p.command).toBe('bash');
      expect(p.pid).toBeGreaterThan(0);
      expect(p.cols).toBe(100);
      expect(typeof p.title).toBe('string');
      expect(p.cwd).toMatch(/^\//);
      expect(typeof p.active).toBe('boolean');
      expect(p.left).toBe(0);
      expect(p.windowActive).toBe(true);
    }
    expect(panes.map((p) => p.top)).toEqual([0, panes[0].rows + 1]); // stacked, one border row between
    expect(panes[0].rows + panes[1].rows).toBeGreaterThanOrEqual(28); // split of a 30-row window
    expect(panes.filter((p) => p.active)).toHaveLength(1);
  });

  it('reports left, top and windowActive like display-message, for a 2x2 split in a background window', async () => {
    const tl = tmuxIso('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 't:', 'sleep 60').trim();
    const created = [tl];
    try {
      created.push(tmuxIso('split-window', '-d', '-h', '-P', '-F', '#{pane_id}', '-t', tl, 'sleep 60').trim());
      created.push(tmuxIso('split-window', '-d', '-v', '-P', '-F', '#{pane_id}', '-t', tl, 'sleep 60').trim());
      created.push(tmuxIso('split-window', '-d', '-v', '-P', '-F', '#{pane_id}', '-t', created[1], 'sleep 60').trim());
      const listed = await listUntil((l) => created.every((id) => l.some((p) => p.id === id)));
      const lefts = new Set<number>();
      const tops = new Set<number>();
      for (const id of created) {
        const p = listed.find((r) => r.id === id)!;
        const [left, top, wa] = tmuxIso('display-message', '-p', '-t', id, '#{pane_left} #{pane_top} #{window_active}')
          .trim().split(' ').map(Number);
        expect({ left: p.left, top: p.top, windowActive: p.windowActive }).toEqual({ left, top, windowActive: wa === 1 });
        lefts.add(p.left);
        tops.add(p.top);
      }
      expect(lefts.size).toBe(2); // two columns
      expect(tops.size).toBe(2); // two rows
      expect(listed.find((p) => p.id === tl)!.windowActive).toBe(false);
      expect(listed.find((p) => p.id === first)!.windowActive).toBe(true);
    } finally {
      for (const id of created) try { tmuxIso('kill-pane', '-t', id); } catch { /* already gone */ }
    }
  });

  it('reports zoomed for every pane of a zoomed window, and only there', async () => {
    const tl = tmuxIso('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 't:', 'sleep 60').trim();
    const created = [tl];
    try {
      created.push(tmuxIso('split-window', '-d', '-h', '-P', '-F', '#{pane_id}', '-t', tl, 'sleep 60').trim());
      tmuxIso('resize-pane', '-Z', '-t', tl);
      const listed = await listUntil((l) => created.every((id) => l.some((p) => p.id === id)));
      for (const p of listed) expect(p.zoomed).toBe(created.includes(p.id));
      tmuxIso('resize-pane', '-Z', '-t', tl);
      expect((await tmux.listPanes()).some((p) => p.zoomed)).toBe(false);
    } finally {
      for (const id of created) try { tmuxIso('kill-pane', '-t', id); } catch { /* already gone */ }
    }
  });

  it('sendLiteral + sendKeys(Enter) runs a command', async () => {
    await tmux.sendLiteral(first, 'echo hello-$((40+2))');
    await tmux.sendKeys(first, ['Enter']);
    const lines = await waitForScreen(first, /^hello-42$/m);
    expect(lines).toContain('hello-42');
    // Trailing blank rows are trimmed.
    expect(lines[lines.length - 1].trim()).not.toBe('');
  });

  it('sends special keys (C-c clears the line)', async () => {
    await tmux.sendLiteral(first, 'echo should-not-run');
    await tmux.sendKeys(first, ['C-c']);
    await tmux.sendLiteral(first, 'echo after-ctrl-c');
    await tmux.sendKeys(first, ['Enter']);
    const lines = await waitForScreen(first, /^after-ctrl-c$/m);
    expect(lines).not.toContain('should-not-run');
  });

  it('pastes multi-line text and the buffer is deleted afterwards', async () => {
    const text = "printf 'line1-%s\\n' alpha\nprintf 'line2-%s\\n' 'with \"quotes\" & $dollar'";
    await tmux.paste(first, text);
    await tmux.sendKeys(first, ['Enter']);
    const lines = await waitForScreen(first, /^line2-with "quotes" & \$dollar$/m);
    // macOS bash 3.2 has no bracketed paste: line 1 runs as soon as it's pasted, and the tty may echo the
    // still-arriving line 2 onto the same row as line 1's output. Only require that it ran.
    expect(lines.join('\n')).toContain('line1-alpha');
    expect(tmuxIso('list-buffers').trim()).toBe('');
  });

  it('captures with ANSI escapes when asked', async () => {
    await tmux.sendLiteral(first, "printf '\\033[31mred-text\\033[0m\\n'");
    await tmux.sendKeys(first, ['Enter']);
    await waitForScreen(first, /^red-text$/m);
    const { lines } = await tmux.capture(first); // ansi defaults to true
    expect(lines.some((l) => l.includes('\x1b[31m') && l.includes('red-text'))).toBe(true);
  });

  it('captures scrollback with history', async () => {
    await tmux.sendLiteral(first, 'for i in $(seq 1 80); do echo "hist-$i"; done');
    await tmux.sendKeys(first, ['Enter']);
    await waitForScreen(first, /^hist-80$/m);
    const visible = (await tmux.capture(first, { ansi: false })).lines;
    expect(visible).not.toContain('hist-1');
    const withHistory = (await tmux.capture(first, { ansi: false, history: 200 })).lines;
    expect(withHistory).toContain('hist-1');
    expect(withHistory).toContain('hist-80');
    expect(withHistory.length).toBeGreaterThan(visible.length);
  });

  it('joins wrapped lines (-J)', async () => {
    const long = 'w'.repeat(150);
    await tmux.sendLiteral(first, `echo ${long}`);
    await tmux.sendKeys(first, ['Enter']);
    const lines = await waitForScreen(first, new RegExp(`^${long}$`, 'm'));
    expect(lines).toContain(long);
  });

  it('rejects for a pane that does not exist', async () => {
    await expect(tmux.capture('%9999')).rejects.toThrow();
    await expect(tmux.sendKeys('%9999', ['Enter'])).rejects.toThrow();
  });

  it('listPanes on a socket with no server returns []', async () => {
    const none = createTmuxClient({ socket: `ct-a1-none-${process.pid}` });
    expect(await none.listPanes()).toEqual([]);
  });

  /**
   * Runs `fn` against a throwaway window whose `cat` writes everything typed into it to a file, then returns
   * the file once `done` says it's complete. raw=false: a canonical tty, so each Enter flushes one exact line.
   * raw=true: `stty raw`, so control keys arrive as bytes instead of signals.
   */
  async function typedInto(raw: boolean, fn: (pane: string) => Promise<void>, done: (got: string) => boolean): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'ct-h8-'));
    const out = join(dir, 'out');
    const cmd = `${raw ? 'stty raw -echo; ' : ''}exec cat > '${out}'`;
    // `t:` is the session. A bare `t` first matches any window whose name starts with t, and a window is
    // briefly named `tmux` while its command starts, so it could fail with "index 0 in use".
    const pane = tmuxIso('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 't:', cmd).trim();
    try {
      const ready = Date.now() + 5000;
      while (tmuxIso('display-message', '-p', '-t', pane, '#{pane_current_command}').trim() !== 'cat') {
        if (Date.now() > ready) throw new Error('cat did not start');
        await sleep(50);
      }
      await fn(pane);
      const end = Date.now() + 5000;
      for (;;) {
        const got = existsSync(out) ? readFileSync(out, 'latin1') : '';
        if (done(got)) return got;
        if (Date.now() > end) throw new Error(`timed out; got ${JSON.stringify(got)}`);
        await sleep(50);
      }
    } finally {
      try { tmuxIso('kill-pane', '-t', pane); } catch { /* already gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // H8 / F8: tmux reads an argv element ending in `;` as a command separator (and `\;` as `;`), even via
  // execFile. Unescaped, `x;` arrives as `x` and `{} \;` as `{} ;`.
  it('sendLiteral delivers trailing semicolons and backslashes byte for byte', async () => {
    const cases = ['x;', ';', ';;', 'a\\;', '\\;', 'find . -exec rm {} \\;', 'no-semicolon', 'foo\\'];
    const got = await typedInto(false, async (pane) => {
      for (const c of cases) {
        await tmux.sendLiteral(pane, c);
        await tmux.sendKeys(pane, ['Enter']);
      }
    }, (s) => s.split('\n').length > cases.length);
    expect(got.split('\n').slice(0, -1)).toEqual(cases);
    expect(got).toBe(`${cases.join('\n')}\n`);
  });

  it('sendKeys with `--` still sends Enter, BTab and C-c', async () => {
    const got = await typedInto(true, (pane) => tmux.sendKeys(pane, ['Enter', 'BTab', 'C-c']), (s) => s.length >= 5);
    expect(got).toBe('\r\x1b[Z\x03');
  });

  it('refuses a `;`-terminated key name and a non-%N pane id without running tmux', async () => {
    // Unguarded, `Enter;` would end send-keys and tmux would run the rest of argv as a new command.
    await expect(tmux.sendKeys(first, ['Enter;', 'set-buffer', '-b', 'ct-injected', 'x'])).rejects.toThrow(/invalid key name/);
    expect(tmuxIso('list-buffers', '-F', '#{buffer_name}')).not.toContain('ct-injected');
    // tmux itself would accept both targets (`%N;` loses its `;`, and `t:0.0` is the first pane), so these
    // rejections come from the guard, and nothing reaches the pane.
    for (const bad of [`${first};`, 't:0.0']) {
      await expect(tmux.capture(bad)).rejects.toThrow(/invalid pane id/);
      await expect(tmux.sendLiteral(bad, 'echo guard-leak')).rejects.toThrow(/invalid pane id/);
      await expect(tmux.sendKeys(bad, ['Enter'])).rejects.toThrow(/invalid pane id/);
      await expect(tmux.paste(bad, 'echo guard-leak\n')).rejects.toThrow(/invalid pane id/);
    }
    await sleep(200);
    expect((await tmux.capture(first, { ansi: false })).lines.join('\n')).not.toContain('guard-leak');
  });

  it('caps pane titles at 256 code points', async () => {
    const titleOf = async () => (await tmux.listPanes()).find((p) => p.id === first)?.title;
    tmuxIso('select-pane', '-t', first, '-T', 'a'.repeat(256));
    expect(await titleOf()).toBe('a'.repeat(256));
    tmuxIso('select-pane', '-t', first, '-T', `a${'😀'.repeat(300)}`); // tmux refuses a command over ~16 KB
    expect(await titleOf()).toBe(`a${'😀'.repeat(255)}`);
  });

  /** A detached window running argv `cmd` (tmux execs it directly, no shell). Returns its pane id. */
  function openWindow(cmd: string[], cwd?: string): string {
    return tmuxIso('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 't:', ...(cwd ? ['-c', cwd] : []), ...cmd).trim();
  }

  async function listUntil(ok: (listed: RawPane[]) => boolean): Promise<RawPane[]> {
    const end = Date.now() + 5000;
    for (;;) {
      const listed = await tmux.listPanes();
      if (ok(listed) || Date.now() > end) return listed;
      await sleep(50);
    }
  }

  /** Every pane listed exactly once: the two from beforeAll plus `opened`. Then each opened one checked by `check`. */
  function expectListed(listed: RawPane[], opened: string[], check: (p: RawPane, i: number) => void): void {
    const ids = listed.map((p) => p.id);
    expect(ids).toHaveLength(new Set(ids).size);
    expect([...ids].sort()).toEqual([...panes.map((p) => p.id), ...opened].sort());
    for (const [i, id] of opened.entries()) {
      const p = listed.find((r) => r.id === id)!;
      const [pid, cols, rows] = tmuxIso('display-message', '-p', '-t', id, '#{pane_pid} #{pane_width} #{pane_height}')
        .trim().split(' ').map(Number);
      expect({ pid: p.pid, cols: p.cols, rows: p.rows }).toEqual({ pid, cols, rows });
      check(p, i);
    }
    expect(listed.find((p) => p.id === first)).toMatchObject({ pid: panes[0].pid, command: 'bash' });
  }

  // A directory name can hold any byte but NUL. Uncleaned, a `\n` in a cwd ended the pane's record and the rest
  // read as another pane, and a SEP shifted every field after it.
  it('a cwd with control characters can neither shift fields nor forge a pane', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ct-2c-')));
    // In the pre-2c format (id, session, window, index, title, cwd, command, pid, width, height, active), these
    // read as a pane %99 that runs claude, and as a second record for `first`. Also tried in the current format.
    const forge = (id: string) => [id, 't', '0', '0', 'forged', 'fake', 'claude', '1', '80', '24', '1'].join('\x1f');
    const forgeNow = (id: string) => [id, '0', '0', '1', '80', '24', '1', '0', '0', '1', 't', 'forged', 'claude', 'fake'].join('\x1f');
    const names = ['x\x1fy', `x\n${forge('%99')}`, `x\n${forge(first)}`, `x\n${forgeNow('%99')}`, `x\n${forgeNow(first)}`, 'x\ry\x01\x7f'];
    const opened: string[] = [];
    try {
      for (const n of names) {
        mkdirSync(join(dir, n));
        opened.push(openWindow(['bash', '--norc', '--noprofile'], join(dir, n)));
      }
      const listed = await listUntil((l) => opened.every((id) => l.find((p) => p.id === id)?.command === 'bash'));
      expectListed(listed, opened, (p, i) => {
        expect(p).toMatchObject({ session: 't', command: 'bash', cwd: join(dir, names[i].replace(/[\x01-\x1f\x7f]/g, '_')) });
        expect(p.title).not.toBe('forged');
        expect(detectKind(p)).toBe('shell');
      });
    } finally {
      for (const id of opened) try { tmuxIso('kill-pane', '-t', id); } catch { /* already gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a command name with control characters can neither shift fields nor split the record', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ct-2c-'));
    const opened: string[] = [];
    try {
      for (const name of ['c\x1fclaude', 'c\nclaude']) {
        // macOS names a process after its executable's file name (Linux after argv[0]), so run node as `name`.
        const bin = join(dir, name);
        try { linkSync(process.execPath, bin); } catch { copyFileSync(process.execPath, bin); }
        opened.push(openWindow([bin, '-e', 'console.log("ready"); setInterval(() => {}, 1e9)']));
      }
      for (const id of opened) await waitForScreen(id, /^ready$/m);
      expectListed(await tmux.listPanes(), opened, (p) => {
        expect(['', 'c_claude']).toContain(p.command); // tmux 3.7 blanks such a name; older ones pass it on
        expect(p.cwd).toMatch(/^\//);
        expect(detectKind(p)).not.toBe('claude');
      });
    } finally {
      for (const id of opened) try { tmuxIso('kill-pane', '-t', id); } catch { /* already gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists a pane once when it is in several sessions', async () => {
    tmuxIso('new-session', '-d', '-t', 't', '-s', 'g'); // grouped with t: the same windows
    try {
      const raw = tmuxIso('list-panes', '-a', '-F', '#{pane_id}').trim().split('\n');
      expect(raw).toHaveLength(2 * panes.length); // tmux lists each pane once per session
      expect((await tmux.listPanes()).map((p) => p.id)).toEqual([...new Set(raw)]);
    } finally {
      tmuxIso('kill-session', '-t', 'g');
    }
  });
});

describe('capTitle', () => {
  it('keeps the first `max` code points and never splits a surrogate pair', () => {
    expect(capTitle('')).toBe('');
    expect(capTitle('short')).toBe('short');
    expect(capTitle('x'.repeat(300))).toBe('x'.repeat(256));
    expect(capTitle(`a${'😀'.repeat(300)}`)).toBe(`a${'😀'.repeat(255)}`); // a UTF-16 cut would keep 127
    expect(capTitle('😀é😀', 2)).toBe('😀é');
    expect(capTitle('ab', 0)).toBe('');
  });
});

describe('parsePaneList', () => {
  const N = '0123456789abcdef';
  const NUMS = ['0', '1', '123', '80', '24', '1', '5', '7', '1', '0']; // window, index, pid, width, height, active, left, top, window active, zoomed
  const TEXT = ['t', 'host', 'bash', '/home/x']; // session, title, command, cwd
  const rec = (id: string, text = TEXT, nums = NUMS, nonce = N) => `${[nonce, id, ...nums, ...text, nonce].join('\x1f')}\n`;
  const withNum = (i: number, v: string) => NUMS.map((n, j) => (j === i ? v : n));
  const pane = (id: string, o: Partial<RawPane> = {}): RawPane => ({
    id, session: 't', window: 0, index: 1, title: 'host', cwd: '/home/x', command: 'bash', pid: 123, cols: 80, rows: 24,
    active: true, left: 5, top: 7, windowActive: true, zoomed: false, ...o,
  });

  it('reads each record, numbers as numbers', () => {
    const out = rec('%1') + rec('%2', ['s', '', 'claude', '/'], ['3', '0', '9', '100', '30', '0', '51', '0', '0', '1']);
    expect(parsePaneList(out, N)).toEqual([
      pane('%1'),
      pane('%2', { session: 's', window: 3, index: 0, title: '', cwd: '/', command: 'claude', pid: 9, cols: 100, rows: 30, active: false, left: 51, top: 0, windowActive: false, zoomed: true }),
    ]);
    expect(parsePaneList('', N)).toEqual([]);
  });

  // As before tmux 3.0, which can't clean the text fields: only `SEP nonce \n` ends a record.
  it('a `\n` in uncleaned text neither ends the record nor starts a forged one', () => {
    const forged = rec('%99', ['t', 'forged', 'claude', 'fake'], NUMS, 'guessed-nonce').slice(0, -1);
    expect(parsePaneList(rec('%1', ['t', 'host', 'bash', '/a\nb']) + rec('%2', ['t', 'host', 'bash', `/x\n${forged}`]), N))
      .toEqual([pane('%1', { cwd: '/a\nb' }), pane('%2', { session: '', title: '', command: '', cwd: '' })]);
  });

  it('blanks all text, but keeps the pane, when a SEP in it shifts the fields', () => {
    for (const text of [['t', 'host', 'c\x1fclaude', '/x'], ['t', 'host', 'bash', '/x\x1fclaude']]) {
      expect(parsePaneList(rec('%1', text), N)).toEqual([pane('%1', { session: '', title: '', command: '', cwd: '' })]);
    }
  });

  it('skips a record with a bad id or number, and anything that is not a whole record', () => {
    const bad = [
      rec('%x'), rec('1'), rec(''), rec('%1', TEXT, withNum(2, '12a')),
      rec('%1', TEXT, withNum(2, '')), rec('%1', TEXT, withNum(5, '2')), rec('%1', TEXT.slice(1)),
      rec('%1', TEXT, withNum(6, 'x')), rec('%1', TEXT, withNum(7, '-1')), rec('%1', TEXT, withNum(7, '')),
      rec('%1', TEXT, withNum(8, '2')), rec('%1', TEXT, withNum(8, '')),
      rec('%1', TEXT, withNum(9, '2')), rec('%1', TEXT, withNum(9, '')),
    ];
    for (const b of bad) expect(parsePaneList(b + rec('%1'), N)).toEqual([pane('%1')]);
    // Another nonce, the pre-2c format, the pre-P9 one (no left, top and window_active) and the one without zoomed.
    expect(parsePaneList(rec('%1', TEXT, NUMS, 'other'), N)).toEqual([]);
    expect(parsePaneList(`${['%1', 't', '0', '1', 'host', '/x', 'bash', '123', '80', '24', '1'].join('\x1f')}\n`, N)).toEqual([]);
    expect(parsePaneList(`${[N, '%1', '0', '1', '123', '80', '24', '1', ...TEXT, N].join('\x1f')}\n`, N)).toEqual([]);
    expect(parsePaneList(rec('%1', TEXT, NUMS.slice(0, -1)), N)).toEqual([]);
  });

  it('lists an id once, as its first record', () => {
    expect(parsePaneList(rec('%1', ['g', 'host', 'bash', '/home/x']) + rec('%1') + rec('%2'), N))
      .toEqual([pane('%1', { session: 'g' }), pane('%2')]);
  });
});
