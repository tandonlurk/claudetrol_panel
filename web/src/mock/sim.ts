// Shared pieces of the pane simulations. No DOM: timers and callbacks only.
import type { Cursor, Key, PaneEventKind, PaneInfo } from '@claudetrol/shared';

/**
 * Simulation time. Advances with real time × speed, stands still while paused. Scenario deadlines
 * (task lengths, idle gaps, spinner timers) use it; protocol timing (acks, latency) uses real time.
 */
export class SimClock {
  private sim = 0;
  private last = Date.now();
  speed = 1;
  paused = false;

  now(): number {
    return this.sim;
  }

  advance(): void {
    const real = Date.now();
    // Cap the step so a throttled background tab doesn't fast-forward through the scenario.
    const dt = Math.min(Math.max(real - this.last, 0), 1000);
    this.last = real;
    if (!this.paused) this.sim += dt * this.speed;
  }
}

export interface SimHost {
  clock: SimClock;
  /** Queue a server `event` for this pane (sent after the next `panes` update). */
  emit(kind: PaneEventKind, message?: string): void;
}

export interface Rendered {
  lines: string[];
  cursor?: Cursor;
}

export interface PaneSim {
  readonly id: string;
  /** Current PaneInfo (a fresh object; the server diffs it). */
  info(): PaneInfo;
  /** Advance the scenario to clock.now(). Not called while paused. */
  tick(): void;
  /** Literal text, as tmux would type or paste it. */
  typeText(text: string): void;
  pressKey(key: Key): void;
  /** The visible area: trailing blank lines trimmed. */
  render(): Rendered;
  /** Scrollback + visible, at most `n` lines. */
  history(n: number): string[];
}

export interface PaneBase {
  id: string;
  index: number;
  cwd: string;
  active: boolean;
  /** Position in window 0:1, in cells (P9). The mock lays its four COLS×ROWS panes out 2×2. */
  left: number;
  top: number;
}

export const COLS = 100;
export const ROWS = 40;
/** Scrollback cap, like tmux history-limit. */
export const MAX_BUFFER = 6000;

export function capBuffer(buf: string[]): void {
  if (buf.length > MAX_BUFFER + 500) buf.splice(0, buf.length - MAX_BUFFER);
}
