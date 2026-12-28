// tmux bridge (A1). Every call is an execFile/spawn of the tmux binary; never a shell string.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { stripAnsi } from './status.js';
import type { Capture, CaptureOptions, PaneId, RawPane, TmuxClient, TmuxClientOptions } from './types.js';

const TIMEOUT_MS = 3000;
const MAX_BUFFER = 64 * 1024 * 1024;
const SEP = '\x1f';
/** tmux prints these as `%N`, numbers and flags, so nothing in a pane can choose their bytes. */
const FIXED = [
  'pane_id', 'window_index', 'pane_index', 'pane_pid', 'pane_width', 'pane_height', 'pane_active',
  'pane_left', 'pane_top', 'window_active', 'window_zoomed_flag',
];
/**
 * Free text. A directory name can hold any byte but NUL, and tmux 3.7 passes a cwd through as is (it blanks
 * a command name with control characters; older versions may not). So a SEP or `\n` in one could shift the
 * fields or end the record and forge another, e.g. after cd'ing into a directory from a cloned repo.
 * tmux 3.0+ (regex `s///`) swaps control characters for `_`. The bytes are literal because the colons in
 * `[[:cntrl:]]` would end the modifier.
 */
const TEXT = ['session_name', 'pane_title', 'pane_current_command', 'pane_current_path']
  .map((f) => `#{s/[\x01-\x1f\x7f]/_/:${f}}`);
const NUM_RE = /^\d{1,10}$/;

/** Any program in a pane can set the pane's title (OSC 2) to any length, and it goes out in every pane list. */
const MAX_TITLE_CHARS = 256;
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

/** The first `max` code points of `s`, never half of a surrogate pair. */
export function capTitle(s: string, max = MAX_TITLE_CHARS): string {
  if (s.length <= max) return s;
  let end = 0;
  for (let n = 0; n < max && end < s.length; n++) end += s.codePointAt(end)! > 0xffff ? 2 : 1;
  return s.slice(0, end);
}

function assertPaneId(pane: unknown): void {
  if (typeof pane !== 'string' || !PANE_ID_RE.test(pane)) throw new TmuxError('invalid pane id', '', []);
}

/** A list-panes format whose records start and end with `nonce`, which no pane can predict. */
function paneFormat(nonce: string): string {
  return [nonce, ...FIXED.map((f) => `#{${f}}`), ...TEXT, nonce].join(SEP);
}

/**
 * Parses `list-panes -F paneFormat(nonce)` output. Only `SEP nonce \n` ends a record, so text that tmux
 * didn't clean (before 3.0) can't split one or forge another. If it shifted the text fields, they're all
 * blank, so a pane can't fake its kind. A pane in several sessions (grouped, or a linked window) is listed
 * once.
 */
export function parsePaneList(out: string, nonce: string): RawPane[] {
  const panes: RawPane[] = [];
  const ids = new Set<string>();
  for (const rec of out.split(`${SEP}${nonce}\n`)) {
    const f = rec.split(SEP);
    const [head, id, window, index, pid, cols, rows, active, left, top, windowActive, zoomed] = f;
    if (head !== nonce || f.length < 16 || !PANE_ID_RE.test(id) || ids.has(id)) continue;
    if (![window, index, pid, cols, rows, left, top].every((n) => NUM_RE.test(n))) continue;
    if (![active, windowActive, zoomed].every((n) => /^[01]$/.test(n))) continue;
    ids.add(id);
    const [session, title, command, cwd] = f.length === 16 ? f.slice(12) : ['', '', '', ''];
    panes.push({
      id,
      session,
      window: Number(window),
      index: Number(index),
      title: capTitle(title),
      cwd,
      command,
      pid: Number(pid),
      cols: Number(cols),
      rows: Number(rows),
      active: active === '1',
      left: Number(left),
      top: Number(top),
      windowActive: windowActive === '1',
      zoomed: zoomed === '1',
    });
  }
  return panes;
}

/** `tmux 2.9a` -> '2.9a' when it's before 3.0. Undefined for anything else, `next-3.8` and `master` included. */
export function oldTmuxVersion(versionOutput: string): string | undefined {
  const m = /^tmux (\d{1,4})\.(\d{1,4})([a-z]?)\s*$/.exec(versionOutput.slice(0, 64));
  return m && Number(m[1]) < 3 ? `${m[1]}.${m[2]}${m[3]}` : undefined;
}

/**
 * The version of the tmux on PATH if it's too old. Only a clear answer refuses: a missing binary, an error or a
 * timeout resolves undefined, so the check never keeps a working setup from starting.
 */
export function tooOldTmux(timeoutMs = TIMEOUT_MS): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile('tmux', ['-V'], { timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf8' },
        (err, stdout) => resolve(err ? undefined : oldTmuxVersion(stdout)));
    } catch {
      resolve(undefined);
    }
  });
}

export function createTmuxClient(opts: TmuxClientOptions = {}): TmuxClient {
  const prefix = opts.socket ? ['-L', opts.socket] : [];

  /** `signal` kills the tmux process; the rejection is then 'cancelled', not a TmuxError. */
  function run(args: string[], signal?: AbortSignal): Promise<string> {
    const full = [...prefix, ...args];
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('cancelled'));
      const opts = { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'utf8' as const, signal };
      execFile('tmux', full, opts, (err, stdout, stderr) => {
        if (signal?.aborted) {
          reject(new Error('cancelled'));
        } else if (err) {
          const detail = (stderr || err.message).trim();
          reject(new TmuxError(`tmux ${args[0]} failed: ${detail}`, stderr ?? '', full));
        } else {
          resolve(stdout);
        }
      });
    });
  }

  async function listPanes(): Promise<RawPane[]> {
    const nonce = randomBytes(8).toString('hex');
    let out: string;
    try {
      out = await run(['list-panes', '-a', '-F', paneFormat(nonce)]);
    } catch (e) {
      if (e instanceof TmuxError && NO_SERVER_RE.test(e.message)) return [];
      throw e;
    }
    return parsePaneList(out, nonce);
  }

  async function capture(pane: PaneId, o: CaptureOptions = {}): Promise<Capture> {
    assertPaneId(pane);
    const args = ['capture-pane', '-p', '-J'];
    if (o.ansi ?? true) args.push('-e');
    const history = Math.max(0, Math.floor(o.history ?? 0));
    if (history > 0) args.push('-S', `-${history}`);
    args.push('-t', pane);
    const out = await run(args, o.signal);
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
