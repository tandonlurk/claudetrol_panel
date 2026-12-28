// The version check and stopping a capture, against a fake `tmux` first on PATH. No tmux server is touched.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTmuxClient, oldTmuxVersion, TmuxError, tooOldTmux } from '../src/tmux';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PATH = process.env.PATH!;
let dir: string;

/** `body` is the sh script that stands in for tmux. */
function fakeTmux(body: string): void {
  writeFileSync(join(dir, 'tmux'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, 'tmux'), 0o755);
  process.env.PATH = `${dir}${delimiter}${PATH}`;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ct-tv-'));
});
afterEach(() => {
  process.env.PATH = PATH;
  rmSync(dir, { recursive: true, force: true });
});

describe('tmux version', () => {
  it.each([
    ['tmux 2.9a\n', '2.9a'],
    ['tmux 2.6\n', '2.6'],
    ['tmux 1.8\n', '1.8'],
  ])('%j is too old', (out, version) => {
    expect(oldTmuxVersion(out)).toBe(version);
  });

  it.each([
    'tmux 3.0\n', 'tmux 3.0a\n', 'tmux 3.7\n', 'tmux 10.1\n', 'tmux next-3.8\n', 'tmux next-2.9\n', 'tmux master\n',
    'tmux openbsd-7.1\n', 'openbsd-6.6\n', '', 'garbage', `tmux ${' '.repeat(4000)}2.9`, 'tmux 2.'.repeat(600),
  ])('%j is let through', (out) => {
    expect(oldTmuxVersion(out)).toBeUndefined();
  });

  it('refuses only on a clear answer from the binary', async () => {
    fakeTmux('echo "tmux 2.9"');
    expect(await tooOldTmux()).toBe('2.9');
    fakeTmux('echo "tmux 3.4"');
    expect(await tooOldTmux()).toBeUndefined();
    fakeTmux('echo "tmux 2.9"; exit 1');
    expect(await tooOldTmux()).toBeUndefined();
    fakeTmux('echo "tmux 2.9"; exec sleep 30');
    expect(await tooOldTmux(200)).toBeUndefined();
    process.env.PATH = join(dir, 'nothing-here');
    expect(await tooOldTmux()).toBeUndefined();
  });

  it('the server refuses to start with one line', async () => {
    fakeTmux('if [ "$1" = -V ]; then echo "tmux 2.9a"; else exit 1; fi');
    const child = spawn(process.execPath, [join(root, 'node_modules/tsx/dist/cli.mjs'), 'server/src/index.ts', '--port', '0',
      '--socket', `ct-tv-${process.pid}`], { cwd: root, env: { ...process.env, CLAUDETROL_CONFIG_DIR: dir } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => child.kill('SIGTERM'), 15_000); // if it started after all
    const code = await new Promise((res) => child.on('close', res));
    clearTimeout(timer);
    expect(err).toBe('claudetrol: tmux 2.9a is too old; Claudetrol needs tmux 3.0 or later\n');
    expect(out).toBe('');
    expect(code).toBe(1);
  });
});

describe('stopping a capture', () => {
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const until = async (cond: () => boolean) => {
    const end = Date.now() + 5000;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it("kills the running tmux and rejects 'cancelled', not as a tmux failure", async () => {
    const pidFile = join(dir, 'pid');
    fakeTmux(`echo $$ > '${pidFile}'; exec sleep 30`);
    const stop = new AbortController();
    const capture = createTmuxClient().capture('%1', { history: 5000, signal: stop.signal });
    const failed = capture.then(() => undefined, (e: unknown) => e);
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const t0 = Date.now();
    stop.abort();
    const err = await failed;
    expect(Date.now() - t0).toBeLessThan(2000); // at once, not when the 3s tmux timeout gets it
    expect(err).toEqual(new Error('cancelled'));
    expect(err).not.toBeInstanceOf(TmuxError);
    await until(() => !alive(pid));
  });

  it('never starts tmux for a signal that is already aborted', async () => {
    const pidFile = join(dir, 'pid');
    fakeTmux(`echo $$ > '${pidFile}'`);
    await expect(createTmuxClient().capture('%1', { signal: AbortSignal.abort() })).rejects.toThrow('cancelled');
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(pidFile)).toBe(false);
  });
});
