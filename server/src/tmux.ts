// tmux bridge (A1). Every call is an execFile/spawn of the tmux binary; never a shell string.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { stripAnsi } from './status.js';
import type { Capture, CaptureOptions, PaneId, RawPane, TmuxClient, TmuxClientOptions } from './types.js';

const TIMEOUT_MS = 3000;
const MAX_BUFFER = 64 * 1024 * 1024;
const SEP = '\x1f';
const FORMAT = [
  'pane_id', 'session_name', 'window_index', 'pane_index', 'pane_title', 'pane_current_path',
  'pane_current_command', 'pane_pid', 'pane_width', 'pane_height', 'pane_active',
].map((f) => `#{${f}}`).join(SEP);

/** tmux's ways of saying "there is no server on this socket". */
const NO_SERVER_RE = /no server running|error connecting to|no such file or directory|connection refused|server exited/i;
/** Only the `%N` pane-id form. Other target forms (`s:w.p`, names) are never accepted here. */
const PANE_ID_RE = /^%\d{1,10}$/;

export class TmuxError extends Error {
  constructor(message: string, readonly stderr: string, readonly args: string[]) {
    super(message);
    this.name = 'TmuxError';
  }
}

/**
 * tmux parses its argv into commands even without a shell: an element ending in `;` is a command
 * separator (the `;` is dropped), and one ending in `\;` becomes a literal `;`. Escaping the final
 * `;` makes tmux hand the text through unchanged (`x;`, `a\;`, `{} \;` all round-trip).
 */
export function escapeTrailingSemicolon(arg: string): string {
  return arg.endsWith(';') ? `${arg.slice(0, -1)}\\;` : arg;
}

/** A key name that tmux can't read as a flag (`-x`) or a command separator (`x;`). */
export function isSafeKeyName(key: unknown): key is string {
  return typeof key === 'string' && key !== '' && !key.startsWith('-') && !key.endsWith(';');
}

function assertPaneId(pane: unknown): void {
  if (typeof pane !== 'string' || !PANE_ID_RE.test(pane)) throw new TmuxError('invalid pane id', '', []);
}

export function createTmuxClient(opts: TmuxClientOptions = {}): TmuxClient {
  const prefix = opts.socket ? ['-L', opts.socket] : [];

  function run(args: string[]): Promise<string> {
    const full = [...prefix, ...args];
    return new Promise((resolve, reject) => {
      execFile('tmux', full, { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || err.message).trim();
          reject(new TmuxError(`tmux ${args[0]} failed: ${detail}`, stderr ?? '', full));
        } else {
          resolve(stdout);
        }
      });
    });
  }

  async function listPanes(): Promise<RawPane[]> {
    let out: string;
    try {
      out = await run(['list-panes', '-a', '-F', FORMAT]);
    } catch (e) {
      if (e instanceof TmuxError && NO_SERVER_RE.test(e.message)) return [];
      throw e;
    }
    const panes: RawPane[] = [];
    for (const line of out.split('\n')) {
      if (!line) continue;
      const f = line.split(SEP);
      if (f.length < 11) continue;
      panes.push({
        id: f[0],
        session: f[1],
        window: Number(f[2]),
        index: Number(f[3]),
        title: f[4],
        cwd: f[5],
        command: f[6],
        pid: Number(f[7]),
        cols: Number(f[8]),
        rows: Number(f[9]),
        active: f[10] === '1',
      });
    }
    return panes;
  }

  async function capture(pane: PaneId, o: CaptureOptions = {}): Promise<Capture> {
    assertPaneId(pane);
    const args = ['capture-pane', '-p', '-J'];
    if (o.ansi ?? true) args.push('-e');
    const history = Math.max(0, Math.floor(o.history ?? 0));
    if (history > 0) args.push('-S', `-${history}`);
    args.push('-t', pane);
    const out = await run(args);
    const lines = out.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop(); // final newline
    while (lines.length && !stripAnsi(lines[lines.length - 1]).trim()) lines.pop();
    return { lines };
  }

  async function sendLiteral(pane: PaneId, text: string): Promise<void> {
    assertPaneId(pane);
    if (!text) return;
    await run(['send-keys', '-t', pane, '-l', '--', escapeTrailingSemicolon(text)]);
  }

  async function sendKeys(pane: PaneId, keys: string[]): Promise<void> {
    assertPaneId(pane);
    if (!keys.length) return;
    // Key names sit before the end of argv, so a `;`-terminated one would start a new tmux command.
    for (const k of keys) {
      if (!isSafeKeyName(k)) throw new TmuxError(`invalid key name: ${JSON.stringify(k)}`, '', []);
    }
    await run(['send-keys', '-t', pane, '--', ...keys]);
  }

  function loadBuffer(name: string, text: string): Promise<void> {
    const full = [...prefix, 'load-buffer', '-b', name, '-'];
    return new Promise((resolve, reject) => {
      const child = spawn('tmux', full, { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d: string) => { stderr += d; });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new TmuxError(`tmux load-buffer failed: ${stderr.trim() || signal || `exit ${code}`}`, stderr, full));
      });
      child.stdin.on('error', () => { /* reported via close */ });
      child.stdin.end(text, 'utf8');
    });
  }

  async function paste(pane: PaneId, text: string): Promise<void> {
    assertPaneId(pane);
    if (!text) return;
    // The text only goes in on stdin; the argv carries just the pane and this server-made buffer name.
    const name = `ct-${randomBytes(6).toString('hex')}`;
    await loadBuffer(name, text);
    try {
      // -p: bracketed paste if the app asked for it; -d: delete the buffer afterwards.
      await run(['paste-buffer', '-p', '-d', '-b', name, '-t', pane]);
    } catch (e) {
      await run(['delete-buffer', '-b', name]).catch(() => {});
      throw e;
    }
  }

  return { listPanes, capture, sendLiteral, sendKeys, paste };
}
