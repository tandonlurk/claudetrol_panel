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
  // P9 alerts: only a message that starts a line, only above the prompt box, only since the last user message.
  'interrupted-idle.txt': { state: 'idle', mode: 'default', looksLikeClaude: true, alert: { kind: 'interrupted', text: 'Interrupted · What should Claude do instead?' } },
  'interrupted-by-user-idle.txt': { state: 'idle', mode: 'default', looksLikeClaude: true, alert: { kind: 'interrupted', text: 'Interrupted by user' } },
  'limit-idle.txt': {
    state: 'idle', mode: 'default', looksLikeClaude: true,
    alert: { kind: 'limit', text: 'Claude usage limit reached. Your limit will reset at 5pm (America/New_York).' },
  },
  'limit-pipe-idle.txt': { state: 'idle', mode: 'default', looksLikeClaude: true, alert: { kind: 'limit', text: 'Claude AI usage limit reached|1717171717' } },
  'limit-5hour-idle.txt': { state: 'idle', mode: 'default', looksLikeClaude: true, alert: { kind: 'limit', text: '5-hour limit reached ∙ resets 5pm' } },
  'api-error-idle.txt': {
    state: 'idle', mode: 'default', looksLikeClaude: true,
    alert: { kind: 'api_error', text: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}' },
  },
  'interrupted-then-new-turn-idle.txt': { state: 'idle', mode: 'default', looksLikeClaude: true },
  'interrupted-then-working.txt': { state: 'working', mode: 'auto', looksLikeClaude: true },
  'limit-prose-idle.txt': { state: 'idle', mode: 'default', looksLikeClaude: true },
  'limit-dialog.txt': { state: 'needs_input', mode: 'unknown', looksLikeClaude: true, alert: { kind: 'limit', text: "You've hit your limit · resets 5pm" } },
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

  it('a plain permission dialog has no alert, and a limit alert needs the key to be absent, not undefined', () => {
    expect(parseStatus(load('permission-dialog.txt'))).not.toHaveProperty('alert');
    expect(parseStatus(load('default-idle.txt'))).not.toHaveProperty('alert');
  });

  it('empty screen', () => {
    expect(parseStatus([])).toEqual({ state: 'idle', mode: 'unknown', looksLikeClaude: false });
  });
});

describe('parseStatus alerts', () => {
  const R = '─'.repeat(60);
  const idle = (...above: string[]) => [...above, '', R, '❯ ', R, '  ? for shortcuts'];
  const alertOf = (lines: string[]) => parseStatus(lines).alert;

  it.each([
    ['  ⎿  Interrupted · What should Claude do instead?', 'interrupted'],
    ['  ⎿  Interrupted by user', 'interrupted'],
    ['⏺ Interrupted', 'interrupted'],
    ['  ⎿  API Error (Request timed out.)', 'api_error'],
    ['  ⎿  API Error: Connection error.', 'api_error'],
    ['  ⎿  Weekly limit reached ∙ resets Mon 9am', 'limit'],
    ["  ⎿  You've hit your limit · resets 5pm", 'limit'],
    ['  ⎿  Usage limit reached', 'limit'],
    ['Claude usage limit reached. Your limit will reset at 5pm (America/New_York).', 'limit'],
    ['\x1b[31m  ⎿  Interrupted by user\x1b[0m', 'interrupted'],
  ])('%s -> %s', (line, kind) => {
    expect(alertOf(idle('> hi', line))?.kind).toBe(kind);
  });

  it.each([
    '● The rate limit middleware returns 429 when the usage limit is reached',
    '  The API Error: 529 handler retries',
    '  ⎿  Read 3 files (the limit reached 5)',
    '⏺ Interrupted the deploy earlier, then resumed it',
    '  Weekly summary: limit reached the cap',
  ])('prose is not an alert: %s', (line) => {
    expect(alertOf(idle('> hi', line))).toBeUndefined();
  });

  it('skips the finished spinner and looks at most ~8 non-empty lines up', () => {
    expect(alertOf(idle('> hi', '  ⎿  Interrupted by user', '', '✻ Brewed for 3m'))?.kind).toBe('interrupted');
    const far = Array.from({ length: 8 }, (_, i) => `  reply line ${i}`);
    expect(alertOf(idle('> hi', '  ⎿  Interrupted by user', ...far))).toBeUndefined();
    expect(alertOf(idle('> hi', '  ⎿  Interrupted by user', ...far.slice(1)))?.kind).toBe('interrupted');
  });

  it('the nearest alert wins, and the text is capped at 200 characters', () => {
    expect(alertOf(idle('  ⎿  Interrupted by user', '  ⎿  API Error: 500'))?.kind).toBe('api_error');
    expect(alertOf(idle(`  ⎿  API Error: ${'x'.repeat(500)}`))?.text).toHaveLength(200);
  });

  it('works without a prompt box, but not while working', () => {
    expect(parseStatus(['> hi', '  ⎿  Interrupted by user', '  ? for shortcuts']).alert?.kind).toBe('interrupted');
    expect(parseStatus(['> hi', '  ⎿  Interrupted by user', '  esc to interrupt']).alert).toBeUndefined();
    expect(parseStatus(['> hi', '  ⎿  Interrupted by user', '> next', '  ? for shortcuts']).alert).toBeUndefined();
  });

  it('a limit message above a permission dialog is only an alert for the limit forms', () => {
    const dlg = [' Do you want to proceed?', ' ❯ 1. Yes', '   2. No (esc)'];
    expect(parseStatus(["  ⎿  You've hit your limit · resets 5pm", '', ...dlg]).alert?.kind).toBe('limit');
    expect(parseStatus(['  ⎿  Interrupted by user', '', ...dlg]).alert).toBeUndefined();
    expect(parseStatus(["  ⎿  You've hit your limit", '> next prompt', '', ...dlg]).alert).toBeUndefined();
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
    pid: 1, cols: 80, rows: 24, active: false, left: 0, top: 0, windowActive: true,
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
