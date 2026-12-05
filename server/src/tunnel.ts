// cloudflared quick tunnel (A2): spawn `cloudflared tunnel --url`, scrape the trycloudflare.com URL.
import { spawn } from 'node:child_process';

export interface Tunnel {
  url: string;
  stop(): void;
}

export interface TunnelOptions {
  /** Executable to run. Default "cloudflared". Tests point this at a fake. */
  bin?: string;
  /** Args placed before the cloudflared args (e.g. a script path when bin is node). */
  binArgs?: string[];
  /** Give up if no URL shows up in time. Default 30s. */
  timeoutMs?: number;
}

const URL_RE = /https:\/\/([a-z0-9]+(?:-[a-z0-9]+)*)\.trycloudflare\.com(?![a-z0-9.-])/gi;
/** Hosts on trycloudflare.com that cloudflared logs but that aren't tunnels (e.g. in API errors). */
const NOT_TUNNEL = new Set(['api', 'www']);
const KEEP_LINES = 15;

/** The quick-tunnel URL in a chunk of cloudflared output, if any. */
export function parseTunnelUrl(chunk: string): string | undefined {
  for (const m of chunk.matchAll(URL_RE)) {
    const sub = m[1]!.toLowerCase();
    if (!NOT_TUNNEL.has(sub)) return `https://${sub}.trycloudflare.com`;
  }
  return undefined;
}

export function startTunnel(port: number, opts: TunnelOptions = {}): Promise<Tunnel> {
  const bin = opts.bin ?? 'cloudflared';
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const args = [...(opts.binArgs ?? []), 'tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const lastLines: string[] = [];
    let settled = false;
    let stopped = false;
    let exited = false;

    const killChild = (): void => {
      if (!exited) child.kill('SIGTERM');
    };
    process.on('exit', killChild);

    const timer = setTimeout(() => {
      fail(new Error(`cloudflared printed no tunnel URL within ${Math.round(timeoutMs / 1000)}s${tail()}`));
      killChild();
    }, timeoutMs);

    function tail(): string {
      return lastLines.length ? `:\n${lastLines.join('\n')}` : '';
    }
    function fail(err: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    }

    // Line-buffered scan of stdout + stderr (cloudflared logs to stderr). Keep reading after the URL is
    // found so the pipes never fill up and block cloudflared.
    const scan = (): ((data: Buffer) => void) => {
      let partial = '';
      return (data) => {
        const lines = (partial + data.toString('utf8')).split(/\r?\n/);
        partial = lines.pop() ?? '';
        if (partial.length > 64 * 1024) partial = '';
        for (const line of lines) {
          if (!line.trim()) continue;
          lastLines.push(line);
          if (lastLines.length > KEEP_LINES) lastLines.shift();
          if (settled) continue;
          const url = parseTunnelUrl(line);
          if (url) {
            settled = true;
            clearTimeout(timer);
            resolve({
              url,
              stop() {
                stopped = true;
                process.off('exit', killChild);
                killChild();
              },
            });
          }
        }
      };
    };
    child.stdout.on('data', scan());
    child.stderr.on('data', scan());

    child.on('error', (err: NodeJS.ErrnoException) => {
      exited = true;
      process.off('exit', killChild);
      if (err.code === 'ENOENT') {
        fail(new Error(`cloudflared not installed (could not run "${bin}"). Install it with \`brew install cloudflared\`, then retry.`));
      } else {
        fail(new Error(`could not start cloudflared: ${err.message}`));
      }
    });

    child.on('exit', (code, signal) => {
      exited = true;
      process.off('exit', killChild);
      if (!settled) {
        fail(new Error(`cloudflared exited (${signal ?? `code ${code}`}) before printing a tunnel URL${tail()}`));
      } else if (!stopped) {
        console.error(`[claudetrol] cloudflared exited (${signal ?? `code ${code}`}); the tunnel is down.${tail()}`);
      }
    });
  });
}
