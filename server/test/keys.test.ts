// F8 guards in tmux.ts, without a tmux binary: child_process is mocked, so nothing here can reach a tmux server.
import { KEYS } from '@claudetrol/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cp = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
vi.mock('node:child_process', () => cp);

import { createTmuxClient, escapeTrailingSemicolon, isSafeKeyName } from '../src/tmux.js';

/** What tmux's cmd_parse_from_arguments does to one argv element: `x;` ends a command, `x\;` is `x;`. */
function tmuxArg(arg: string): { text: string; separator: boolean } {
  if (!arg.endsWith(';')) return { text: arg, separator: false };
  const rest = arg.slice(0, -1);
  if (rest.endsWith('\\')) return { text: `${rest.slice(0, -1)};`, separator: false };
  return { text: rest, separator: true };
}

// The H8 strings from docs/SECURITY-REVIEW.md, plus a few neighbours.
const ROUND_TRIP = ['x;', ';', ';;', 'a\\;', '\\;', 'find . -exec rm {} \\;', 'no-semicolon', 'foo\\', 'a;b', '\\\\;', ''];

describe('KEYS', () => {
  it('are all plain tmux key-name tokens', () => {
    expect(KEYS.length).toBeGreaterThan(0);
    for (const k of KEYS) {
      expect(k).not.toBe('');
      expect(k.startsWith('-')).toBe(false);
      expect(k.endsWith(';')).toBe(false);
      expect(k).toMatch(/^[A-Za-z0-9][A-Za-z0-9-]*$/);
      expect(isSafeKeyName(k)).toBe(true);
    }
  });
});

describe('escapeTrailingSemicolon', () => {
  it('escapes only a final `;`', () => {
    expect(escapeTrailingSemicolon('x;')).toBe('x\\;');
    expect(escapeTrailingSemicolon(';')).toBe('\\;');
    expect(escapeTrailingSemicolon(';;')).toBe(';\\;');
    expect(escapeTrailingSemicolon('a\\;')).toBe('a\\\\;');
    expect(escapeTrailingSemicolon('a;b')).toBe('a;b');
    expect(escapeTrailingSemicolon('foo\\')).toBe('foo\\');
    expect(escapeTrailingSemicolon('')).toBe('');
  });

  it.each(ROUND_TRIP)('round-trips %j through the tmux argv rule', (s) => {
    expect(tmuxArg(escapeTrailingSemicolon(s))).toEqual({ text: s, separator: false });
  });
});

describe('isSafeKeyName', () => {
  it('refuses empty, flag-like and `;`-terminated names', () => {
    for (const bad of ['', '-', '-t', '--', 'Enter;', ';', 'C-c\\;', undefined, null, 1]) {
      expect(isSafeKeyName(bad)).toBe(false);
    }
    for (const ok of ['Enter', 'BTab', 'C-c', 'M-x', '1', 'a;b']) expect(isSafeKeyName(ok)).toBe(true);
  });
});

describe('tmux client argv guards', () => {
  const tmux = createTmuxClient({ socket: 'ct-unit-unused' });
  let argv: string[][] = [];

  beforeEach(() => {
    argv = [];
    cp.execFile.mockReset();
    cp.spawn.mockReset();
    cp.execFile.mockImplementation((_file: string, args: string[], _opts: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
      argv.push(args);
      cb(null, '', '');
    });
  });

  it('puts `--` before key names and escapes a trailing `;` in literal text', async () => {
    await tmux.sendKeys('%3', ['Enter', 'BTab', 'C-c']);
    await tmux.sendLiteral('%3', 'find . -exec rm {} \\;');
    expect(argv).toEqual([
      ['-L', 'ct-unit-unused', 'send-keys', '-t', '%3', '--', 'Enter', 'BTab', 'C-c'],
      ['-L', 'ct-unit-unused', 'send-keys', '-t', '%3', '-l', '--', 'find . -exec rm {} \\\\;'],
    ]);
  });

  it('refuses a bad key name without running tmux', async () => {
    for (const bad of ['Enter;', '-t', '', ';']) {
      await expect(tmux.sendKeys('%3', ['Enter', bad])).rejects.toThrow(/invalid key name/);
    }
    expect(cp.execFile).not.toHaveBeenCalled();
  });

  it('refuses anything but a %N pane id without running tmux', async () => {
    const bad = ['%0;', 't:0.0', 't', '%', '%1x', ' %1', '%1\n', '%12345678901', '', undefined as unknown as string];
    for (const pane of bad) {
      await expect(tmux.capture(pane)).rejects.toThrow(/invalid pane id/);
      await expect(tmux.sendLiteral(pane, 'x')).rejects.toThrow(/invalid pane id/);
      await expect(tmux.sendLiteral(pane, '')).rejects.toThrow(/invalid pane id/);
      await expect(tmux.sendKeys(pane, ['Enter'])).rejects.toThrow(/invalid pane id/);
      await expect(tmux.sendKeys(pane, [])).rejects.toThrow(/invalid pane id/);
      await expect(tmux.paste(pane, 'a\nb')).rejects.toThrow(/invalid pane id/);
    }
    expect(cp.execFile).not.toHaveBeenCalled();
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it('accepts %N ids up to 10 digits', async () => {
    await tmux.capture('%1234567890', { ansi: false });
    expect(argv).toEqual([['-L', 'ct-unit-unused', 'capture-pane', '-p', '-J', '-t', '%1234567890']]);
  });
});
