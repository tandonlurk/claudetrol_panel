// Runs against an ISOLATED tmux server (-L ct-a1). Never point these tests at the default server:
// one of its panes is a live Claude session and sending keys to it would corrupt it.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTmuxClient } from '../src/tmux.js';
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
    }
    expect(panes[0].rows + panes[1].rows).toBeGreaterThanOrEqual(28); // split of a 30-row window
    expect(panes.filter((p) => p.active)).toHaveLength(1);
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
    const pane = tmuxIso('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 't', cmd).trim();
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
});
