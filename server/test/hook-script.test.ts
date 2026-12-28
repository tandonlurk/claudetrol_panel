// Runs hooks/claudetrol-hook.sh against a throwaway HTTP server on a Unix socket in a temp config dir.
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseHookRequest } from '../src/hooks';

const SCRIPT = fileURLToPath(new URL('../../hooks/claudetrol-hook.sh', import.meta.url));
const SECRET = 'c0ffee'.padEnd(64, '0');
const BODY = JSON.stringify({
  session_id: 'sess-1',
  transcript_path: '/tmp/t.jsonl',
  cwd: '/tmp',
  hook_event_name: 'Notification',
  message: 'Claude needs your permission to use Bash "rm -rf" & $HOME `x`',
});

/** What jq makes of BODY: the three fields the server reads. */
const TRIMMED = JSON.stringify((({ hook_event_name, session_id, message }) =>
  ({ hook_event_name, session_id, message }))(JSON.parse(BODY) as Record<string, string>));
const HAS_JQ = spawnSync('jq', ['--version']).status === 0;

interface Received { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }

// /bin/sh is bash on macOS; also run under dash (the strict POSIX sh on Debian/Ubuntu) when present.
const SHELLS = ['/bin/sh', ...['/bin/dash', '/usr/bin/dash'].filter((p) => existsSync(p)).slice(0, 1)];

function runHook(shell: string, env: Record<string, string>, stdin: string) {
  return new Promise<{ code: number | null; ms: number; stderr: string }>((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn(shell, [SCRIPT], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.stdout.resume();
    child.on('error', reject);
    // Like Claude Code, wait for 'close': the script must not leave our stdout/stderr pipes open.
    child.on('close', (code) => resolve({ code, ms: Date.now() - t0, stderr }));
    child.stdin.on('error', reject); // EPIPE here would mean the script didn't consume stdin
    child.stdin.end(stdin);
  });
}

/** Leave a socket file with no listener behind, like a server that was SIGKILLed. */
function makeStaleSocket(path: string): void {
  spawnSync(process.execPath, ['-e',
    `require('net').createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, 'SIGKILL'))`]);
}

describe.each(SHELLS)('claudetrol-hook.sh under %s', (shell) => {
  let dir: string;
  let server: Server;
  let received: Received[];
  let waiters: Array<() => void>;

  // $TMUX as tmux sets it inside a pane of the default server; the script derives hook-default.sock from it.
  const TMUX_DEFAULT = '/private/tmp/tmux-501/default,4242,0';

  const nextRequest = (ms = 3000) =>
    new Promise<Received>((resolve, reject) => {
      if (received.length) return resolve(received[0]);
      const t = setTimeout(() => reject(new Error('no request received')), ms);
      waiters.push(() => { clearTimeout(t); resolve(received[0]); });
    });

  const nothingSent = async () => {
    await new Promise((res) => setTimeout(res, 300));
    expect(received).toEqual([]);
  };

  const baseEnv = (extra: Record<string, string> = {}) => ({
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: dir,
    CLAUDETROL_CONFIG_DIR: dir,
    TMUX: TMUX_DEFAULT,
    ...extra,
  });

  const listen = (sock: string) => new Promise<void>((r) => server.listen(sock, r));

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ct-hook-'));
    received = [];
    waiters = [];
    server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.end('ok');
        waiters.splice(0).forEach((w) => w());
      });
    });
    await listen(join(dir, 'hook-default.sock'));
    writeFileSync(join(dir, 'hook-secret'), SECRET + '\n', { mode: 0o600 });
  });

  afterEach(async () => {
    await new Promise<void>((r) => (server.listening ? server.close(() => r()) : r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('posts the hook JSON with secret and pane headers over the Unix socket, and exits 0 fast', async () => {
    const r = await runHook(shell, baseEnv({ TMUX_PANE: '%9' }), BODY);
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(500);
    expect(r.stderr).toBe('');
    const req = await nextRequest();
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/api/hook');
    expect(req.headers['x-claudetrol-secret']).toBe(SECRET);
    expect(req.headers['x-tmux-pane']).toBe('%9');
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.body).toBe(HAS_JQ ? TRIMMED : BODY);
  });

  /** A PATH with what the script needs and no jq, or with `jq` as the given sh script. */
  function pathWith(jq?: string): string {
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    for (const tool of ['cat', 'curl', 'tr']) {
      const real = ['/usr/bin', '/bin'].map((d) => join(d, tool)).find((p) => existsSync(p))!;
      if (!existsSync(join(bin, tool))) symlinkSync(real, join(bin, tool));
    }
    if (jq !== undefined) {
      writeFileSync(join(bin, 'jq'), `#!/bin/sh\n${jq}\n`);
      chmodSync(join(bin, 'jq'), 0o755);
    }
    return bin;
  }

  const sent = async (stdin: string, env: Record<string, string> = {}) => {
    received.length = 0;
    const r = await runHook(shell, baseEnv({ TMUX_PANE: '%1', ...env }), stdin);
    expect(r).toMatchObject({ code: 0, stderr: '' });
    return (await nextRequest()).body;
  };

  it.runIf(HAS_JQ)('sends only the fields the server reads (F21)', async () => {
    const message = 'Claude needs permission:\n "quoted" \\ back\tslash, ünïcode 日本 😀 %s $(id)';
    const big = JSON.stringify({
      hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: 'secret prompt\n'.repeat(50_000), cwd: '/private',
    });
    expect(JSON.parse(await sent(big))).toEqual({ hook_event_name: 'UserPromptSubmit', session_id: 's', message: null });
    const body = await sent(JSON.stringify({ hook_event_name: 'Notification', message, transcript_path: '/t' }));
    expect(JSON.parse(body)).toEqual({ hook_event_name: 'Notification', session_id: null, message });
    // The server reads the trimmed form like the whole one.
    const parsed = parseHookRequest({ headers: { 'x-claudetrol-secret': SECRET, 'x-tmux-pane': '%1' }, body }, SECRET);
    expect(parsed).toMatchObject({ ok: true, event: { event: 'Notification', message } });
    expect(parsed).not.toHaveProperty('event.sessionId');
  });

  it('without jq, forwards the body as it came, large ones intact', async () => {
    const big = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'x\n'.repeat(200_000) });
    expect(await sent(big, { PATH: pathWith() })).toBe(big);
    expect(await sent(BODY, { PATH: pathWith() })).toBe(BODY);
  });

  it('forwards the body as it came when jq fails or prints nothing', async () => {
    for (const jq of ['cat >/dev/null; exit 1', 'echo partial; exit 5', 'cat >/dev/null', 'exit 127']) {
      expect(await sent(BODY, { PATH: pathWith(jq) })).toBe(BODY);
    }
  });

  it('forwards invalid and empty bodies as they came', async () => {
    for (const body of ['not json {"', '', '   ', '[1,2]', '"text"', '{"a":1} trailing']) {
      expect(await sent(body)).toBe(body);
    }
  });

  it('a slow jq does not hold Claude up', async () => {
    const r = await runHook(shell, baseEnv({ TMUX_PANE: '%1', PATH: `${pathWith('/bin/sleep 1')}` }), BODY);
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(500);
    expect((await nextRequest()).body).toBe(BODY);
  });

  it('routes by tmux server: a pane of `tmux -L ct-x` posts to hook-ct-x.sock only', async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await listen(join(dir, 'hook-ct-x.sock'));
    await runHook(shell, baseEnv({ TMUX_PANE: '%2', TMUX: '/private/tmp/tmux-501/ct-x,77,0' }), BODY);
    expect((await nextRequest()).headers['x-tmux-pane']).toBe('%2');
  });

  it('a pane of another tmux server sends nothing to this one', async () => {
    const r = await runHook(shell, baseEnv({ TMUX_PANE: '%9', TMUX: '/private/tmp/tmux-501/other,77,0' }), BODY);
    expect(r.code).toBe(0);
    await nothingSent();
  });

  it('without TMUX_PANE or TMUX: consumes stdin, exits 0, sends nothing', async () => {
    let r = await runHook(shell, baseEnv(), 'y'.repeat(1 << 20));
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(500);
    const { TMUX: _omit, ...noTmux } = baseEnv({ TMUX_PANE: '%9' });
    r = await runHook(shell, noTmux, 'y'.repeat(1 << 20));
    expect(r.code).toBe(0);
    await nothingSent();
  });

  it('with a malformed TMUX_PANE or tmux socket name: exits 0, sends nothing', async () => {
    let r = await runHook(shell, baseEnv({ TMUX_PANE: '%1\r\nx-evil: 1' }), BODY);
    expect(r.code).toBe(0);
    r = await runHook(shell, baseEnv({ TMUX_PANE: '%1', TMUX: '/tmp/tmux-501/de fault,1,0' }), BODY);
    expect(r.code).toBe(0);
    r = await runHook(shell, baseEnv({ TMUX_PANE: '%1', TMUX: '/tmp/tmux-501/,1,0' }), BODY);
    expect(r.code).toBe(0);
    await nothingSent();
  });

  it('without a hook-secret: consumes stdin, exits 0, sends nothing', async () => {
    rmSync(join(dir, 'hook-secret'));
    const r = await runHook(shell, baseEnv({ TMUX_PANE: '%9' }), 'z'.repeat(1 << 20));
    expect(r.code).toBe(0);
    await nothingSent();
  });

  it('Claudetrol not running (no socket, or a stale one): exits 0 quickly, sends nothing (SECURITY-REVIEW F3)', async () => {
    await new Promise<void>((r) => server.close(() => r()));
    expect(existsSync(join(dir, 'hook-default.sock'))).toBe(false);
    let r = await runHook(shell, baseEnv({ TMUX_PANE: '%9' }), BODY);
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(500);
    expect(r.stderr).toBe('');
    // A stale socket file left by a crashed server (SIGKILL skips cleanup): connect is refused.
    makeStaleSocket(join(dir, 'hook-default.sock'));
    expect(statSync(join(dir, 'hook-default.sock')).isSocket()).toBe(true);
    writeFileSync(join(dir, 'runtime.json'), JSON.stringify({ port: 7777, pid: process.pid, startedAt: 0 }));
    r = await runHook(shell, baseEnv({ TMUX_PANE: '%9' }), BODY);
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(500);
    await nothingSent();
  });

  it('never posts over TCP, even with a runtime.json naming a port', async () => {
    const tcp = createServer((req, res) => { received.push({ method: req.method, url: req.url, headers: req.headers, body: '' }); res.end(); });
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
    const port = (tcp.address() as { port: number }).port;
    writeFileSync(join(dir, 'runtime.json'), JSON.stringify({ port, pid: process.pid, startedAt: 0 }));
    await new Promise<void>((r) => server.close(() => r()));
    await runHook(shell, baseEnv({ TMUX_PANE: '%9' }), BODY);
    await nothingSent();
    await new Promise<void>((r) => tcp.close(() => r()));
  });
});
