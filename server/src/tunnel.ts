// cloudflared quick tunnel (A2): spawn `cloudflared tunnel --url`, scrape the trycloudflare.com URL.
import { spawn } from 'node:child_process';

export interface Tunnel {
  url: string;
  /** SIGTERM, then SIGKILL after the grace period. `exited` says when it's gone. */
  stop(): void;
  /** Resolves when cloudflared exits, whether stop() caused it or not. */
  exited: Promise<TunnelExit>;
}

export interface TunnelExit {
  /** "code 1", "SIGKILL" and so on. */
  status: string;
  /** The last lines cloudflared printed; may be empty. */
  output: string;
}

export interface TunnelOptions {
  /** Executable to run. Default "cloudflared". Tests point this at a fake. */
  bin?: string;
  /** Args placed before the cloudflared args (e.g. a script path when bin is node). */
  binArgs?: string[];
  /** Give up if no URL shows up in time. Default 30s. */
  timeoutMs?: number;
  /** Aborting before the URL shows up kills cloudflared and rejects. Afterwards, use stop(). */
  signal?: AbortSignal;
  /** How long cloudflared has to exit after SIGTERM before SIGKILL. Default KILL_GRACE_MS. */
  killGraceMs?: number;
}

const URL_RE = /https:\/\/([a-z0-9]+(?:-[a-z0-9]+)*)\.trycloudflare\.com(?![a-z0-9.-])/gi;
/** Hosts on trycloudflare.com that cloudflared logs but that aren't tunnels (e.g. in API errors). */
const NOT_TUNNEL = new Set(['api', 'www']);
const KEEP_LINES = 15;
/**
 * On SIGTERM cloudflared keeps running for its own grace period (30s by default) to drain requests, so it has
 * to be killed, or it outlives the server. Shorter than the server's forced exit on shutdown.
 */
export const KILL_GRACE_MS = 1500;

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
    if (opts.signal?.aborted) {
      reject(new Error('tunnel start cancelled'));
      return;
    }
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const lastLines: string[] = [];
    let settled = false;
    let exited = false;
    let reportExit: (exit: TunnelExit) => void = () => {};
    const exit = new Promise<TunnelExit>((r) => { reportExit = r; });

    // If this process is exiting with cloudflared still up, there's no later chance to escalate.
    const killNow = (): void => {
      if (!exited) child.kill('SIGKILL');
    };
    process.on('exit', killNow);
    let killTimer: NodeJS.Timeout | undefined;
    const stopChild = (): void => {
      if (exited || killTimer) return;
      child.kill('SIGTERM');
      // The child keeps the event loop alive until it exits, so the timer needn't.
      killTimer = setTimeout(killNow, opts.killGraceMs ?? KILL_GRACE_MS).unref();
    };
    // For a child that never became a tunnel. Rejects once it's gone, so it can't linger beside its
    // replacement or outlive a shutdown.
    const abandon = (err: Error): void => {
      if (settled) return;
      settle();
      stopChild();
      void exit.then(() => reject(err));
    };

    const timer = setTimeout(() => {
      abandon(new Error(`cloudflared printed no tunnel URL within ${Math.round(timeoutMs / 1000)}s${tail()}`));
    }, timeoutMs);
    const onAbort = (): void => abandon(new Error('tunnel start cancelled'));
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    /** The start is over, one way or the other. */
    function settle(): void {
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }

    function tail(): string {
      return lastLines.length ? `:\n${lastLines.join('\n')}` : '';
    }
    function fail(err: Error): void {
      if (settled) return;
      settle();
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
            settle();
            resolve({
              url,
              exited: exit,
              stop: stopChild,
            });
          }
        }
      };
    };
    child.stdout.on('data', scan());
    child.stderr.on('data', scan());

    child.on('error', (err: NodeJS.ErrnoException) => {
      exited = true;
      process.off('exit', killNow);
      // A spawn that failed has no 'exit' event to wait for.
      if (child.pid === undefined) reportExit({ status: 'not started', output: '' });
      if (err.code === 'ENOENT') {
        fail(new Error(`cloudflared not installed (could not run "${bin}"). Install it with \`brew install cloudflared\`, then retry.`));
      } else {
        fail(new Error(`could not start cloudflared: ${err.message}`));
      }
    });

    child.on('exit', (code, signal) => {
      exited = true;
      clearTimeout(killTimer);
      process.off('exit', killNow);
      const status = signal ?? `code ${code}`;
      // A no-op once the start is over; from then on the caller watches `exited`.
      fail(new Error(`cloudflared exited (${status}) before printing a tunnel URL${tail()}`));
      reportExit({ status, output: lastLines.join('\n') });
    });
  });
}
