import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { detectKind, parseStatus, stripAnsi } from '../src/status.js';
import type { RawPane, ScreenStatus } from '../src/types.js';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

function load(name: string): string[] {
  const lines = readFileSync(FIXTURES + name, 'utf8').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.map(stripAnsi);
}

const EXPECTED: Record<string, ScreenStatus> = {
  'auto-working.ansi.txt': { state: 'working', mode: 'auto', looksLikeClaude: true },
  'auto-working-agents.ansi.txt': { state: 'working', mode: 'auto', looksLikeClaude: true },
  'plan-working.txt': { state: 'working', mode: 'plan', looksLikeClaude: true },
  'accept-edits-idle.txt': { state: 'idle', mode: 'acceptEdits', looksLikeClaude: true },
  'default-idle.txt': { state: 'idle', mode: 'default', looksLikeClaude: true },
  'default-working.txt': { state: 'working', mode: 'default', looksLikeClaude: true },
  'spinner-only-working.txt': { state: 'working', mode: 'default', looksLikeClaude: true },
  'bypass-idle.txt': { state: 'idle', mode: 'bypassPermissions', looksLikeClaude: true },
  'permission-dialog.txt': { state: 'needs_input', mode: 'unknown', looksLikeClaude: true },
  'plan-approval-dialog.txt': { state: 'needs_input', mode: 'unknown', looksLikeClaude: true },
  'ask-user-question.txt': { state: 'needs_input', mode: 'unknown', looksLikeClaude: true },
  'legacy-boxed-dialog.txt': { state: 'needs_input', mode: 'unknown', looksLikeClaude: true },
  'numbered-list-idle.txt': { state: 'idle', mode: 'auto', looksLikeClaude: true },
  'typed-numbered-input-idle.txt': { state: 'idle', mode: 'plan', looksLikeClaude: true },
  'gt-prompt-idle.txt': { state: 'idle', mode: 'default', looksLikeClaude: true },
  'zsh.txt': { state: 'idle', mode: 'unknown', looksLikeClaude: false },
  'zsh-numbered-output.txt': { state: 'idle', mode: 'unknown', looksLikeClaude: false },
};

describe('parseStatus fixtures', () => {
  it('has an expectation for every fixture', () => {
    const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.txt')).sort();
    expect(files).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const [file, expected] of Object.entries(EXPECTED)) {
    it(file, () => {
      expect(parseStatus(load(file))).toEqual(expected);
    });
  }

  it('ignores trailing blank lines and trailing spaces', () => {
    const lines = [...load('plan-working.txt').map((l) => l + '   '), '', '   ', ''];
    expect(parseStatus(lines)).toEqual(EXPECTED['plan-working.txt']);
  });

  it('a dialog wins over a prompt box higher up the screen', () => {
    // e.g. a plan whose text contains a rule/prompt-like pattern, followed by the real select.
    const R = '─'.repeat(40);
    const lines = [R, '> quoted text', R, '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No (esc)'];
    expect(parseStatus(lines).state).toBe('needs_input');
  });

  it('needs both option 1 and 2, aligned, with a selection marker', () => {
    expect(parseStatus([' Pick one', ' ❯ 1. Only option']).state).toBe('idle');
    expect(parseStatus([' Pick one', ' ❯ 1. Yes', '         2. Misaligned']).state).toBe('idle');
    expect(parseStatus([' Pick one', '   1. Yes', '   2. No']).state).toBe('idle');
    expect(parseStatus([' Pick one', '   1. Yes', ' ❯ 2. No']).state).toBe('needs_input');
  });

  it('only looks at the bottom of the screen for dialogs', () => {
    const lines = [' ❯ 1. Yes', '   2. No', ...Array.from({ length: 40 }, (_, i) => `output line ${i}`)];
    expect(parseStatus(lines).state).toBe('idle');
  });

  it('empty screen', () => {
    expect(parseStatus([])).toEqual({ state: 'idle', mode: 'unknown', looksLikeClaude: false });
  });
});

describe('stripAnsi', () => {
  it('removes SGR, OSC and charset escapes', () => {
    expect(stripAnsi('\x1b[38;5;246m❯ \x1b[39mhi\x1b[0m')).toBe('❯ hi');
    expect(stripAnsi('\x1b]0;title\x07text\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\')).toBe('textlink');
    expect(stripAnsi('\x1b(Bplain\x1b[?25l')).toBe('plain');
    expect(stripAnsi('no escapes')).toBe('no escapes');
  });
});

describe('detectKind', () => {
  const raw = (command: string, title = 'MacBook-Pro.local'): RawPane => ({
    id: '%1', session: '0', window: 1, index: 1, title, cwd: '/tmp', command,
    pid: 1, cols: 80, rows: 24, active: false,
  });

  it.each([
    ['2_1_336', 'MacBook-Pro.local', 'claude'],
    ['2.1.337', '', 'claude'],
    ['claude', 'x', 'claude'],
    ['Claude', 'x', 'claude'],
    ['node', '✳ Claude control panel', 'claude'],
    ['node', '⠐ Working on it', 'claude'],
    ['node', 'some title', 'other'],
    ['zsh', 'MacBook-Pro.local', 'shell'],
    ['-zsh', 'host', 'shell'],
    ['bash', 'host', 'shell'],
    ['fish', 'host', 'shell'],
    ['sh', 'host', 'shell'],
    ['dash', 'host', 'shell'],
    ['ksh', 'host', 'shell'],
    ['tcsh', 'host', 'shell'],
    ['nu', 'host', 'shell'],
    // A shell in the foreground wins over a (possibly stale) Claude title.
    ['zsh', '✳ old topic', 'shell'],
    ['vim', 'host', 'other'],
    ['agy', 'MacBook-Pro.local', 'other'],
    ['2_1', 'host', 'other'],
  ])('%s / %s -> %s', (command, title, kind) => {
    expect(detectKind(raw(command, title))).toBe(kind);
  });
});
