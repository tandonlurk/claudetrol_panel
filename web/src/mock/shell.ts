// A fake zsh pane: prompt, canned commands, and an optional dev-server log that tails on its own.
import type { Key, PaneInfo } from '@claudetrol/shared';
import { chunk, clockTime, fitRows, rand, randInt, sgr, strip, trimTrailingBlank, width } from './ansi';
import {
  DIRS, HOME, USER, devLogLine, devServerBanner, formatDate, gitLog, gitStatus, lsLong, lsShort,
  packageJson, vitestRun, zshPrompt,
} from './content';
import { COLS, MAX_BUFFER, ROWS, type PaneBase, type PaneSim, type Rendered, type SimHost } from './sim';

export interface ShellConfig extends PaneBase {
  /** Start with the dev server running in the foreground (%2). */
  devServer: boolean;
  agent?: 'codex' | 'agy';
}

interface Proc {
  nextAt: number;
  /** Text typed while the process runs (echoed by the terminal, not read by the process). */
  echo: string;
}

export class ShellSim implements PaneSim {
  readonly id: string;
  private readonly cfg: ShellConfig;
  private readonly host: SimHost;
  private cwd: string;
  private buf: string[] = [];
  private cmdline = '';
  private proc: Proc | null = null;
  private hist: string[] = [];
  private histIdx = 0;
  /** Index into `buf` where the screen starts after `clear`. */
  private clearMark = 0;

  constructor(cfg: ShellConfig, host: SimHost) {
    this.cfg = cfg;
    this.host = host;
    this.id = cfg.id;
    this.cwd = cfg.cwd;
    this.seed();
  }

  /** Mock of a codex or agy turn. */
  busy = false;

  /** Mock: this shell pane poses as another agent. */
  pose(agent: 'codex' | 'agy'): void {
    this.cfg.agent = agent;
  }

  info(): PaneInfo {
    const { cfg } = this;
    return {
      id: cfg.id,
      target: `0:1.${cfg.index}`,
      session: '0',
      window: 1,
      index: cfg.index,
      title: 'zsh',
      cwd: this.cwd,
      command: this.proc ? 'node' : 'zsh',
      kind: cfg.agent ? 'other' : 'shell',
      ...(cfg.agent ? { agent: cfg.agent, busy: this.busy } : {}),
      cols: COLS,
      rows: ROWS,
      left: cfg.left,
      top: cfg.top,
      windowActive: true,
      active: cfg.active,
    };
  }

  tick(): void {
    const p = this.proc;
    if (!p) return;
    const now = this.host.clock.now();
    if (now < p.nextAt) return;
    this.out(devLogLine(clockTime()));
    p.nextAt = now + rand(1000, 3000);
  }

  // ---------- input ----------

  typeText(text: string): void {
    const parts = text.replace(/\r\n?/g, '\n').split('\n');
    parts.forEach((part, i) => {
      if (i > 0) this.pressKey('Enter');
      if (this.proc) this.proc.echo += part;
      else this.cmdline += part;
    });
  }

  pressKey(key: Key): void {
    const p = this.proc;
    if (p) {
      switch (key) {
        case 'C-c':
          this.out(`${p.echo}^C`);
          this.proc = null;
          return;
        case 'Enter':
          this.out(p.echo);
          p.echo = '';
          return;
        case 'BSpace': p.echo = [...p.echo].slice(0, -1).join(''); return;
        case '1': case '2': case '3': case 'y': case 'n': p.echo += key; return;
        default: return;
      }
    }
    switch (key) {
      case 'Enter': this.run(); return;
      case 'C-c':
        this.out(`${this.prompt()}${this.cmdline}^C`);
        this.cmdline = '';
        this.histIdx = this.hist.length;
        return;
      case 'BSpace': this.cmdline = [...this.cmdline].slice(0, -1).join(''); return;
      case 'Space': this.cmdline += ' '; return;
      case 'Up':
        if (this.histIdx > 0) this.cmdline = this.hist[--this.histIdx];
        return;
      case 'Down':
        if (this.histIdx < this.hist.length) {
          this.histIdx++;
          this.cmdline = this.hist[this.histIdx] ?? '';
        }
        return;
      case '1': case '2': case '3': case 'y': case 'n': this.cmdline += key; return;
      default: return; // Tab, Escape, BTab, arrows, C-d
    }
  }

  private prompt(): string {
    return zshPrompt(this.cwd);
  }

  private out(...lines: string[]): void {
    this.buf.push(...lines);
    if (this.buf.length > MAX_BUFFER + 500) {
      const drop = this.buf.length - MAX_BUFFER;
      this.buf.splice(0, drop);
      this.clearMark = Math.max(0, this.clearMark - drop);
    }
  }

  private run(): void {
    const line = this.cmdline;
    this.cmdline = '';
    this.out(this.prompt() + line);
    const cmd = line.trim();
    if (cmd) {
      if (this.hist[this.hist.length - 1] !== cmd) this.hist.push(cmd);
    }
    this.histIdx = this.hist.length;
    if (cmd) this.exec(cmd);
  }

  private exec(cmd: string): void {
    const [name, ...args] = cmd.split(/\s+/);
    const rest = cmd.slice(name.length).trim();
    switch (name) {
      case 'ls':
        this.out(...(args.some((a) => a.startsWith('-') && a.includes('l')) ? lsLong() : lsShort()));
        return;
      case 'pwd': this.out(this.cwd); return;
      case 'echo': this.out(expand(rest.replace(/^(['"])(.*)\1$/, '$2'))); return;
      case 'date': this.out(formatDate()); return;
      case 'whoami': this.out(USER); return;
      case 'uname': this.out(args.includes('-a') ? 'Darwin mac.local 25.1.0 Darwin Kernel Version 25.1.0 arm64' : 'Darwin'); return;
      case 'clear': this.clearMark = this.buf.length; return;
      case 'exit': return;
      case 'cd': this.cd(args[0]); return;
      case 'git':
        if (args[0] === 'status') this.out(...gitStatus());
        else if (args[0] === 'log') this.out(...gitLog(12));
        else if (args[0] === 'branch') this.out(`* ${sgr(32, 'main')}`);
        else this.out(`git: '${args[0] ?? ''}' is not a git command. See 'git --help'.`);
        return;
      case 'cat':
        if (args[0] === 'package.json') this.out(...packageJson());
        else this.out(`cat: ${args[0] ?? ''}: No such file or directory`);
        return;
      case 'npm':
        if (args[0] === 'test' || (args[0] === 'run' && args[1] === 'test')) this.out(...vitestRun());
        else if (args[0] === 'run' && (args[1] === 'dev' || args[1] === 'dev:server')) this.startDevServer();
        else this.out(`${sgr(31, 'npm error')} Missing script: "${args[1] ?? args[0] ?? ''}"`);
        return;
      default:
        this.out(`zsh: command not found: ${name}`);
    }
  }

  private cd(arg: string | undefined): void {
    const root = this.cfg.cwd;
    if (!arg || arg === '~') { this.cwd = HOME; return; }
    if (arg === '..') { this.cwd = this.cwd.split('/').slice(0, -1).join('/') || '/'; return; }
    if (arg === '-' || arg === root) { this.cwd = root; return; }
    const name = arg.replace(/\/$/, '');
    if (this.cwd === root && DIRS.has(name)) { this.cwd = `${root}/${name}`; return; }
    this.out(`cd: no such file or directory: ${arg}`);
  }

  private startDevServer(): void {
    this.out(...devServerBanner());
    this.proc = { nextAt: this.host.clock.now() + 600, echo: '' };
  }

  // ---------- scrollback seed ----------

  private seed(): void {
    const p = this.prompt();
    const at = (cmd: string, lines: string[]) => this.buf.push(p + cmd, ...lines);
    const blocks: [string, () => string[]][] = [
      ['git log --oneline -n 30', () => gitLog(30)],
      ['npm test', vitestRun],
      ['ls -la', lsLong],
      ['git status', gitStatus],
      ['cat package.json', packageJson],
      ['tmux -L ct-test ls', () => ['t: 1 windows (created Fri Dec  4 09:12:03 2026)']],
      ['du -sh node_modules', () => ['412M\tnode_modules']],
    ];
    for (let k = 0; this.buf.length < (this.cfg.devServer ? 140 : 320); k++) {
      const [cmd, lines] = blocks[k % blocks.length];
      at(cmd, lines());
    }
    for (const cmd of ['git pull', 'npm run typecheck']) {
      this.hist.push(cmd);
    }
    if (this.cfg.devServer) {
      at('npm run dev:server', devServerBanner());
      let stamp = Date.now() - 200 * 9_000;
      for (let i = 0; i < 200; i++) {
        stamp += randInt(2_000, 15_000);
        this.buf.push(devLogLine(clockTime(new Date(Math.min(stamp, Date.now())))));
      }
      this.hist.push('npm run dev:server');
      this.proc = { nextAt: this.host.clock.now() + 800, echo: '' };
    } else {
      at('date', [formatDate()]);
    }
    this.histIdx = this.hist.length;
  }

  // ---------- rendering ----------

  private screenLines(): { lines: string[]; cursorLine: number; cursorX: number } {
    const lines = this.buf.slice(Math.max(this.clearMark, this.buf.length - ROWS));
    let last: string;
    if (this.proc) {
      last = this.proc.echo;
    } else {
      const chunks = chunk(this.prompt() + this.cmdline, COLS * 4);
      last = chunks[chunks.length - 1];
    }
    lines.push(last);
    return { lines, cursorLine: lines.length - 1, cursorX: width(last) % COLS };
  }

  render(): Rendered {
    const s = this.screenLines();
    const fitted = fitRows(s.lines, ROWS, COLS);
    // A cleared screen starts at the top; otherwise trailing blanks are trimmed (the prompt never is blank).
    const visible = this.proc && !strip(s.lines[s.cursorLine]).trim() ? trimTrailingBlank(fitted) : fitted;
    const y = s.cursorLine - (s.lines.length - fitted.length);
    return y < visible.length ? { lines: visible, cursor: { x: s.cursorX, y } } : { lines: visible };
  }

  history(n: number): string[] {
    const last = this.proc ? this.proc.echo : this.prompt() + this.cmdline;
    return trimTrailingBlank([...this.buf, last]).slice(-n);
  }
}

function expand(s: string): string {
  return s
    .replace(/\$\{?USER\}?/g, USER)
    .replace(/\$\{?HOME\}?/g, HOME)
    .replace(/\$\{?SHELL\}?/g, '/bin/zsh');
}
