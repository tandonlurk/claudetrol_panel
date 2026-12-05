#!/usr/bin/env node
// Minimal Claude Code look-alike for e2e tests (runs inside an isolated tmux pane).
// - sets the pane title to "✳ Fake Claude" (so it is detected as kind 'claude')
// - Shift+Tab (ESC [ Z) cycles default → acceptEdits → plan → auto
// - typed text + Enter is echoed as "⏺ received: …"; bracketed-paste newlines don't submit
const modes = ['default', 'acceptEdits', 'plan', 'auto'];
const label = {
  default: '? for shortcuts',
  acceptEdits: '⏵⏵ accept edits on (shift+tab to cycle)',
  plan: '⏸ plan mode on (shift+tab to cycle)',
  auto: '⏵⏵ auto mode on (shift+tab to cycle)',
};
let mode = 0;
let buf = '';
let inPaste = false;
const log = [];

process.stdout.write('\x1b]2;✳ Fake Claude\x07');
// Enable bracketed paste like the real Claude Code TUI; tmux `paste-buffer -p` only adds the
// ESC[200~/ESC[201~ markers when the application has asked for them.
process.stdout.write('\x1b[?2004h');

function draw() {
  const rule = '─'.repeat(60);
  let out = '\x1b[2J\x1b[H';
  for (const l of log.slice(-15)) out += l + '\r\n';
  out += rule + '\r\n❯ ' + buf.replace(/\n/g, '⏎') + '\r\n' + rule + '\r\n  ' + label[modes[mode]];
  process.stdout.write(out);
}

process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.resume();
process.stdin.on('data', (d) => {
  let i = 0;
  while (i < d.length) {
    if (d.startsWith('\x1b[200~', i)) { inPaste = true; i += 6; continue; }
    if (d.startsWith('\x1b[201~', i)) { inPaste = false; i += 6; continue; }
    if (d.startsWith('\x1b[Z', i)) { mode = (mode + 1) % modes.length; i += 3; continue; }
    const ch = d[i++];
    if (ch === '\r' || ch === '\n') {
      if (inPaste) buf += '\n';
      else { log.push('⏺ received: ' + buf.replace(/\n/g, ' | ')); buf = ''; }
    } else if (ch === '\x03') {
      log.push('⏺ interrupted');
      buf = '';
    } else if (ch === '\x7f') {
      buf = buf.slice(0, -1);
    } else if (ch >= ' ') {
      buf += ch;
    }
  }
  draw();
});
draw();
