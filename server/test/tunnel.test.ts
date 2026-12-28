// Never launches the real cloudflared (that would open a public URL): startTunnel runs a fake script.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseTunnelUrl, startTunnel } from '../src/tunnel';

const LOG = `2026-12-04T18:00:00Z INF Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment and try it out. However, be aware that these account-less Tunnels have no uptime guarantee, are subject to the Cloudflare Online Services Terms of Use (https://www.cloudflare.com/website-terms/), and Cloudflare reserves the right to investigate your use of Tunnels for violations of such terms. If you intend to use Tunnels in production you should use a pre-created named tunnel by following: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/get-started/
2026-12-04T18:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...
2026-12-04T18:00:01Z INF +--------------------------------------------------------------------------------------------+
2026-12-04T18:00:01Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |
2026-12-04T18:00:01Z INF |  https://seasonal-deck-organisms-sf.trycloudflare.com                                      |
2026-12-04T18:00:01Z INF +--------------------------------------------------------------------------------------------+
2026-12-04T18:00:01Z INF Cannot determine default configuration path. No file [config.yml config.yaml] in [~/.cloudflared ~/.cloudflare-warp ~/cloudflare-warp /etc/cloudflared /usr/local/etc/cloudflared]
2026-12-04T18:00:01Z INF Version 2025.11.1 (Checksum abc)
2026-12-04T18:00:02Z INF Registered tunnel connection connIndex=0 connection=1b2c event=0 ip=198.41.192.7 location=sjc01 protocol=quic
`;

describe('parseTunnelUrl', () => {
  it('finds the quick tunnel URL in a realistic cloudflared log', () => {
    expect(parseTunnelUrl(LOG)).toBe('https://seasonal-deck-organisms-sf.trycloudflare.com');
  });

  it('works line by line', () => {
    const found = LOG.split('\n').map(parseTunnelUrl).filter(Boolean);
    expect(found).toEqual(['https://seasonal-deck-organisms-sf.trycloudflare.com']);
  });

  it('ignores lines without a tunnel URL', () => {
    expect(parseTunnelUrl('2026-12-04T18:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...')).toBeUndefined();
    expect(parseTunnelUrl('see https://developers.cloudflare.com/cloudflare-one/')).toBeUndefined();
    expect(parseTunnelUrl('')).toBeUndefined();
  });

  it('ignores the API host in error lines', () => {
    const err = '2026-12-04T18:00:00Z ERR Error unmarshaling QuickTunnel response: failed to request quick Tunnel: '
      + 'Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com: no such host';
    expect(parseTunnelUrl(err)).toBeUndefined();
  });

  it('rejects look-alike hosts and partial URLs', () => {
    expect(parseTunnelUrl('https://abc.trycloudflare.com.evil.example')).toBeUndefined();
    expect(parseTunnelUrl('https://abc.trycloudflare.co')).toBeUndefined();
    expect(parseTunnelUrl('http://abc.trycloudflare.com')).toBeUndefined();
    expect(parseTunnelUrl('https://-abc.trycloudflare.com')).toBeUndefined();
  });

  it('accepts a URL followed by punctuation or a path and normalizes case', () => {
    expect(parseTunnelUrl('visit https://Foo-Bar-9.trycloudflare.com/ now')).toBe('https://foo-bar-9.trycloudflare.com');
    expect(parseTunnelUrl('"https://a-b.trycloudflare.com"')).toBe('https://a-b.trycloudflare.com');
  });
});

describe('startTunnel (fake cloudflared)', () => {
  let dir: string;
  const script = (name: string, body: string): string => {
    const p = join(dir, name);
    writeFileSync(p, body);
    return p;
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ct-tunnel-'));
    process.env.CLAUDETROL_CONFIG_DIR = dir;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('resolves with the URL (split across writes) and passes the cloudflared args; stop() kills it', async () => {
    const pidFile = join(dir, 'args.json');
    const fake = script('ok.mjs', `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }));
      process.stderr.write('INF Requesting new quick Tunnel on trycloudflare.com...\\nINF |  https://tidy-');
      setTimeout(() => {
        process.stderr.write('owl-42.trycloudflare.com   |\\n');
        setInterval(() => process.stderr.write('INF heartbeat\\n'), 20);
      }, 50);
    `);
    const t = await startTunnel(4321, { bin: process.execPath, binArgs: [fake], timeoutMs: 5000 });
    expect(t.url).toBe('https://tidy-owl-42.trycloudflare.com');
    const info = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid: number; args: string[] };
    expect(info.args).toEqual(['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:4321']);
    t.stop();
    const alive = (): boolean => { try { process.kill(info.pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(alive()).toBe(false);
  });

  it('rejects with the last output lines if the process exits first', async () => {
    const fake = script('exit.mjs', `
      process.stderr.write('ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": EOF\\n');
      process.exit(1);
    `);
    await expect(startTunnel(1, { bin: process.execPath, binArgs: [fake], timeoutMs: 5000 }))
      .rejects.toThrow(/exited \(code 1\) before printing a tunnel URL:\n.*api\.trycloudflare\.com/);
  });

  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const gone = async (pid: number): Promise<boolean> => {
    for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
    return !alive(pid);
  };
  /** A fake that writes its pid to `pidFile`, then runs `body`. */
  const withPid = (name: string, body: string): { fake: string; pid: () => Promise<number> } => {
    const pidFile = join(dir, `${name}.pid`);
    const fake = script(`${name}.mjs`, `
      import { writeFileSync } from 'node:fs';
      ${body}
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    `);
    return {
      fake,
      pid: async () => {
        for (let i = 0; i < 500; i++) {
          try { const n = Number(readFileSync(pidFile, 'utf8')); if (n > 0) return n; } catch { /* not yet */ }
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error('the fake never started');
      },
    };
  };

  it('reports how cloudflared exited once the tunnel was up', async () => {
    const { fake, pid } = withPid('dies', `
      process.stderr.write('INF https://short-lived.trycloudflare.com\\nERR lost the edge\\n');
      setInterval(() => {}, 1000);
    `);
    const listeners = process.listenerCount('exit');
    const t = await startTunnel(1, { bin: process.execPath, binArgs: [fake], timeoutMs: 5000 });
    process.kill(await pid(), 'SIGKILL');
    const exit = await t.exited;
    expect(exit.status).toBe('SIGKILL');
    expect(exit.output).toContain('ERR lost the edge');
    expect(process.listenerCount('exit')).toBe(listeners);
  });

  it('aborting while starting kills cloudflared and rejects', async () => {
    const { fake, pid } = withPid('hang', 'setInterval(() => {}, 1000);');
    const abort = new AbortController();
    const started = startTunnel(1, { bin: process.execPath, binArgs: [fake], signal: abort.signal });
    const failed = expect(started).rejects.toThrow(/cancelled/);
    const child = await pid();
    abort.abort();
    await failed;
    expect(await gone(child)).toBe(true);
  });

  it('does not run cloudflared at all if already aborted', async () => {
    const abort = new AbortController();
    abort.abort();
    // A missing binary would reject with "not installed" if it were spawned.
    await expect(startTunnel(1, { bin: join(dir, 'no-such-cloudflared'), signal: abort.signal }))
      .rejects.toThrow(/cancelled/);
  });

  it('SIGKILLs a cloudflared that ignores SIGTERM after being given up on', async () => {
    const { fake, pid } = withPid('stubborn', `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`);
    const abort = new AbortController();
    const started = startTunnel(1, { bin: process.execPath, binArgs: [fake], signal: abort.signal, killGraceMs: 100 });
    const failed = expect(started).rejects.toThrow(/cancelled/);
    const child = await pid();
    abort.abort();
    await failed;
    expect(alive(child)).toBe(false); // rejects only once it's gone
  });

  it('stop() SIGKILLs a cloudflared that does not exit on SIGTERM', async () => {
    const { fake, pid } = withPid('draining', `
      process.on('SIGTERM', () => {});
      process.stderr.write('INF https://drains.trycloudflare.com\\n');
      setTimeout(() => {}, 30_000); // ends by itself, should the test fail
    `);
    const listeners = process.listenerCount('exit');
    const t = await startTunnel(1, { bin: process.execPath, binArgs: [fake], timeoutMs: 5000, killGraceMs: 100 });
    const child = await pid();
    t.stop();
    expect((await t.exited).status).toBe('SIGKILL');
    expect(alive(child)).toBe(false);
    expect(process.listenerCount('exit')).toBe(listeners);
  });

  it('rejects after the timeout', async () => {
    const fake = script('slow.mjs', `process.stderr.write('INF starting\\n'); setInterval(() => {}, 1000);`);
    await expect(startTunnel(1, { bin: process.execPath, binArgs: [fake], timeoutMs: 300 }))
      .rejects.toThrow(/no tunnel URL within .*INF starting/s);
  });

  it('gives a clear error when cloudflared is not installed', async () => {
    await expect(startTunnel(1, { bin: join(dir, 'no-such-cloudflared') }))
      .rejects.toThrow(/cloudflared not installed/);
  });
});
