// Input actions on a pane: typing, keys, mode cycling, history. Every call for a pane runs
// through that pane's queue, so two inputs never interleave; different panes run independently.
import { KEYS, MAX_HISTORY_LINES } from '@claudetrol/shared';
import type {
  Actions, ActionsOptions, Capture, ClaudeMode, Key, PaneId, SetModeResult, SettableMode,
} from './types';

/** Shift+Tab presses before giving up. The mode cycle has at most 5 entries. */
const MAX_MODE_PRESSES = 6;
/** Mode re-reads after each press. The status line can lag the key press. */
const MAX_MODE_POLLS = 8;

/** Pending actions (queued plus running) per pane. Past this, new ones are refused with 'busy' (F13). */
export const MAX_QUEUE_DEPTH = 32;

const VALID_KEYS: ReadonlySet<string> = new Set(KEYS);

/** C0 and C1 control characters except tab and newline (PROTOCOL.md P1, SECURITY-REVIEW F9). */
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * Text as it will be typed: CRLF and lone CR become \n (a lone \r would be typed as Enter and
 * submit early), then every other control character is dropped, so Ctrl-O, ^C, ESC sequences and
 * the like can't act as commands. Keys go through `keys` instead.
 */
export function sanitizeInput(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '');
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createActions(opts: ActionsOptions): Actions {
  const { tmux, readMode, refresh } = opts;
  const submitDelayMs = opts.submitDelayMs ?? 100;
  const modeStepDelayMs = opts.modeStepDelayMs ?? 150;

  // Tail of each pane's queue. Stored settled (never rejects), so one failed task can't wedge the chain.
  const queues = new Map<PaneId, Promise<void>>();
  // Pending (queued + running) tasks per pane, for the depth cap.
  const depth = new Map<PaneId, number>();

  function enqueue<T>(pane: PaneId, task: () => Promise<T>): Promise<T> {
    const pending = depth.get(pane) ?? 0;
    if (pending >= MAX_QUEUE_DEPTH) return Promise.reject(new Error('busy'));
    depth.set(pane, pending + 1);
    const prev = queues.get(pane) ?? Promise.resolve();
    const run = prev.then(task);
    const tail = run.then(() => undefined, () => undefined);
    queues.set(pane, tail);
    void tail.then(() => {
      const left = (depth.get(pane) ?? 1) - 1;
      if (left > 0) depth.set(pane, left);
      else depth.delete(pane);
      if (queues.get(pane) === tail) queues.delete(pane);
    });
    return run;
  }

  /** Fire-and-forget: ask the store to capture now. Errors (e.g. pane gone) are ignored. */
  function kick(pane: PaneId): void {
    Promise.resolve()
      .then(() => refresh(pane))
      .catch(() => {});
  }

  /** Poll until the mode differs from `before` (ignoring 'unknown' while the screen redraws). */
  async function awaitModeChange(pane: PaneId, before: ClaudeMode): Promise<ClaudeMode> {
    let mode: ClaudeMode = before;
    for (let i = 0; i < MAX_MODE_POLLS; i++) {
      await sleep(modeStepDelayMs);
      mode = await readMode(pane);
      if (mode !== before && mode !== 'unknown') return mode;
    }
    return mode;
  }

  async function cycleTo(pane: PaneId, target: SettableMode): Promise<SetModeResult> {
    const start = await readMode(pane);
    if (start === target) return { ok: true, mode: start };
    if (start === 'unknown') {
      return { ok: false, mode: 'unknown', error: 'not a Claude pane or mode not visible' };
    }
    let cur: ClaudeMode = start;
    for (let i = 0; i < MAX_MODE_PRESSES; i++) {
      await tmux.sendKeys(pane, ['BTab']);
      // Never press again on a stale read: wait for the status line to show the new mode.
      const next = await awaitModeChange(pane, cur);
      if (next === cur || next === 'unknown') {
        return { ok: false, mode: next, error: 'mode did not change' };
      }
      cur = next;
      if (cur === target) return { ok: true, mode: cur };
      if (cur === start) {
        return { ok: false, mode: cur, error: `${target} mode is not available in this Claude session` };
      }
    }
    return { ok: false, mode: cur, error: `could not reach ${target} mode` };
  }

  return {
    input(pane, text, submit) {
      return enqueue(pane, async () => {
        const normalized = sanitizeInput(text);
        if (normalized.includes('\n')) await tmux.paste(pane, normalized);
        else if (normalized.length > 0) await tmux.sendLiteral(pane, normalized);
        if (submit) {
          if (normalized.length > 0) await sleep(submitDelayMs);
          await tmux.sendKeys(pane, ['Enter']);
        }
        if (normalized.length > 0 || submit) kick(pane);
      });
    },

    keys(pane, keys: Key[]) {
      // Key names become tmux argv; refuse anything outside the protocol's list (e.g. "-t").
      const bad = keys.find((k) => !VALID_KEYS.has(k));
      if (bad !== undefined) return Promise.reject(new Error(`invalid key: ${String(bad)}`));
      return enqueue(pane, async () => {
        if (keys.length === 0) return;
        await tmux.sendKeys(pane, keys);
        kick(pane);
      });
    },

    setMode(pane, target) {
      return enqueue(pane, async () => {
        try {
          return await cycleTo(pane, target);
        } finally {
          kick(pane);
        }
      });
    },

    history(pane, lines, signal): Promise<Capture> {
      const n = Number.isFinite(lines) ? Math.min(Math.max(Math.floor(lines), 0), MAX_HISTORY_LINES) : 0;
      return enqueue(pane, async () => {
        // Its client may have left while this waited: up to 5000 lines of capture for nobody (F13).
        if (signal?.aborted) throw new Error('cancelled');
        return tmux.capture(pane, { ansi: true, history: n, ...(signal ? { signal } : {}) });
      });
    },
  };
}
