import { execFile } from 'node:child_process';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addClaudetrolHooks, BACKUPS_KEPT, HOOK_EVENTS, HOOK_SCRIPT_PATH, hooksShapeError, installedHookPath, main,
  ourCommands, pruneBackups, removeClaudetrolHooks, shellQuote, writeSettingsFile,
} from '../../scripts/install-hooks';

const CMD = '/opt/claudetrol/hooks/claudetrol-hook.sh';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const otherSettings = () => ({
  model: 'opus',
  permissions: { allow: ['Bash(ls:*)'] },
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }],
  },
});

describe('addClaudetrolHooks', () => {
  it('adds one entry per event to empty settings', () => {
    const out = addClaudetrolHooks({}, CMD);
    expect(Object.keys(out.hooks).sort()).toEqual([...HOOK_EVENTS].sort());
    for (const ev of HOOK_EVENTS) {
      expect(out.hooks[ev]).toEqual([{ hooks: [{ type: 'command', command: CMD }] }]);
    }
  });

  it('treats non-object settings as empty', () => {
    expect(Object.keys(addClaudetrolHooks(undefined, CMD).hooks)).toHaveLength(HOOK_EVENTS.length);
  });

  it('preserves unrelated settings and hooks and does not mutate its input', () => {
    const input = otherSettings();
    const snapshot = structuredClone(input);
    const out = addClaudetrolHooks(input, CMD);
    expect(input).toEqual(snapshot);
    expect(out.model).toBe('opus');
    expect(out.permissions).toEqual(snapshot.permissions);
    expect(out.hooks.PreToolUse).toEqual(snapshot.hooks.PreToolUse);
    expect(out.hooks.Stop).toEqual([
      { hooks: [{ type: 'command', command: 'say done' }] },
      { hooks: [{ type: 'command', command: CMD }] },
    ]);
  });

  it('is idempotent', () => {
    const once = addClaudetrolHooks(otherSettings(), CMD);
    expect(addClaudetrolHooks(once, CMD)).toEqual(once);
  });

  it('replaces an entry with a known older command instead of duplicating it', () => {
    const old = addClaudetrolHooks({}, '/old/place/claudetrol-hook.sh');
    const out = addClaudetrolHooks(old, CMD, ['/old/place/claudetrol-hook.sh']);
    for (const ev of HOOK_EVENTS) expect(out.hooks[ev]).toEqual([{ hooks: [{ type: 'command', command: CMD }] }]);
  });

  it('keeps a command that only mentions claudetrol-hook.sh (SECURITY-REVIEW F11)', () => {
    const wrapper = { type: 'command', command: `${CMD} --log /tmp/x` };
    const out = addClaudetrolHooks({ hooks: { Stop: [{ hooks: [wrapper] }] } }, CMD);
    expect(out.hooks.Stop).toEqual([{ hooks: [wrapper] }, { hooks: [{ type: 'command', command: CMD }] }]);
  });

  it('refuses to replace a hooks value that is not an object, or an event that is not an array', () => {
    for (const settings of [{ hooks: [] }, { hooks: 'x' }, { hooks: null }, { hooks: { Stop: { hooks: [] } } }]) {
      expect(hooksShapeError(settings)).toBeTruthy();
      expect(() => addClaudetrolHooks(settings, CMD)).toThrow(/refusing to replace/);
    }
    expect(hooksShapeError({ hooks: { PreToolUse: 'not ours to judge', Stop: [] } })).toBeUndefined();
    expect(hooksShapeError({})).toBeUndefined();
  });
});

describe('removeClaudetrolHooks', () => {
  it('leaves other settings and hooks intact (round trip)', () => {
    const input = otherSettings();
    expect(removeClaudetrolHooks(addClaudetrolHooks(input, CMD), [CMD])).toEqual(input);
  });

  it('drops the hooks key it emptied, but keeps keys the user already had empty', () => {
    expect(removeClaudetrolHooks(addClaudetrolHooks({ a: 1 }, CMD), [CMD])).toEqual({ a: 1 });
    expect(removeClaudetrolHooks({ hooks: {} }, [CMD])).toEqual({ hooks: {} });
    expect(removeClaudetrolHooks({ hooks: { Stop: [] } }, [CMD])).toEqual({ hooks: { Stop: [] } });
  });

  it('keeps sibling commands that share a group with ours', () => {
    const input = {
      hooks: {
        Notification: [{ hooks: [
          { type: 'command', command: 'notify-send hi' },
          { type: 'command', command: `${CMD}` },
        ] }],
      },
    };
    expect(removeClaudetrolHooks(input, [CMD])).toEqual({
      hooks: { Notification: [{ hooks: [{ type: 'command', command: 'notify-send hi' }] }] },
    });
  });

  it('is a no-op without our hooks', () => {
    expect(removeClaudetrolHooks(otherSettings(), [CMD])).toEqual(otherSettings());
    expect(removeClaudetrolHooks({}, [CMD])).toEqual({});
  });

  it('removes only exact matches, never a command that merely contains ours', () => {
    const lookalikes = [`${CMD} --verbose`, `bash ${CMD}`, `${CMD}; say done`, '/home/me/bin/claudetrol-hook.sh', ` ${CMD}`];
    const input = { hooks: { Stop: lookalikes.map((command) => ({ hooks: [{ type: 'command', command }] })) } };
    expect(removeClaudetrolHooks(input, [CMD])).toEqual(input);
  });
});

describe('shellQuote', () => {
  it('quotes paths with spaces or quotes', () => {
    expect(shellQuote('/a/b-c_d/claudetrol-hook.sh')).toBe('/a/b-c_d/claudetrol-hook.sh');
    expect(shellQuote("/My Dir/it's/claudetrol-hook.sh")).toBe(`'/My Dir/it'\\''s/claudetrol-hook.sh'`);
  });
});

describe('main', () => {
  let dir: string;
  let out: string[];
  let err: string[];
  const saved = {
    CLAUDETROL_CONFIG_DIR: process.env.CLAUDETROL_CONFIG_DIR,
    CLAUDETROL_SETTINGS_PATH: process.env.CLAUDETROL_SETTINGS_PATH,
  };
  const io = () => ({ log: (s: string) => out.push(s), error: (s: string) => err.push(s) });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ct-install-'));
    out = [];
    err = [];
    process.env.CLAUDETROL_CONFIG_DIR = join(dir, 'config');
    // Guard: even a test that forgets --settings never sees the real ~/.claude/settings.json.
    process.env.CLAUDETROL_SETTINGS_PATH = join(dir, 'guard-settings.json');
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const backups = (name = 'settings.json') =>
    readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile() && new RegExp(`^${name.replace(/\./g, '\\.')}\\.claudetrol-backup-\\d{8}T\\d{9}Z$`).test(f))
      .sort();
  const leftovers = (d = dir) => readdirSync(d).filter((f) => f.includes('.claudetrol-tmp-'));
  const allCommands = (settings: any): string[] => Object.values(settings.hooks as Record<string, any[]>)
    .flatMap((groups) => groups.flatMap((g) => g.hooks.map((h: { command: string }) => h.command)));

  it('creates a missing settings file and the hook secret', () => {
    const settings = join(dir, 'nested', 'settings.json');
    expect(main(['--settings', settings], io())).toBe(0);
    const written = JSON.parse(readFileSync(settings, 'utf8'));
    expect(written).toEqual(addClaudetrolHooks({}, shellQuote(join(dir, 'config', 'claudetrol-hook.sh'))));
    expect(readFileSync(join(dir, 'config', 'hook-secret'), 'utf8')).toMatch(/^[0-9a-f]{64}\n$/);
    expect(out.join('\n')).toMatch(/Installed Claudetrol hooks/);
    expect(out.join('\n')).toMatch(/\/hooks/);
  });

  it('points the hook at a read-only copy in the config dir, never the repo file (SECURITY-REVIEW F2)', () => {
    const settings = join(dir, 'settings.json');
    expect(main(['--settings', settings], io())).toBe(0);
    const copy = join(dir, 'config', 'claudetrol-hook.sh');
    expect(installedHookPath()).toBe(copy);
    expect(statSync(copy).mode & 0o777).toBe(0o500);
    expect(readFileSync(copy, 'utf8')).toBe(readFileSync(HOOK_SCRIPT_PATH, 'utf8'));
    expect(statSync(join(dir, 'config')).mode & 0o777).toBe(0o700);
    const commands = Object.values(JSON.parse(readFileSync(settings, 'utf8')).hooks as Record<string, any[]>)
      .flatMap((groups) => groups.flatMap((g) => g.hooks.map((h: { command: string }) => h.command)));
    expect(new Set(commands)).toEqual(new Set([copy]));
    expect(commands.some((c) => c.includes(ROOT))).toBe(false);
  });

  it('refreshes the copy on re-install, and removes it on uninstall', () => {
    const settings = join(dir, 'settings.json');
    const copy = join(dir, 'config', 'claudetrol-hook.sh');
    main(['--settings', settings], io());
    rmSync(copy);
    writeFileSync(copy, 'stale', { mode: 0o500 });
    expect(main(['--settings', settings], io())).toBe(0); // settings unchanged, copy refreshed
    expect(readFileSync(copy, 'utf8')).toBe(readFileSync(HOOK_SCRIPT_PATH, 'utf8'));
    expect(main(['--settings', settings, '--uninstall'], io())).toBe(0);
    expect(existsSync(copy)).toBe(false);
  });

  it('backs up an existing file before writing, preserving other settings', () => {
    const settings = join(dir, 'settings.json');
    const original = JSON.stringify(otherSettings(), null, 2);
    writeFileSync(settings, original);
    expect(main([`--settings=${settings}`], io())).toBe(0);
    const b = backups();
    expect(b).toHaveLength(1);
    expect(readFileSync(join(dir, b[0]), 'utf8')).toBe(original);
    const written = JSON.parse(readFileSync(settings, 'utf8'));
    expect(removeClaudetrolHooks(written, ourCommands())).toEqual(otherSettings());
  });

  it('does nothing (no backup) on a second install', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{}');
    main(['--settings', settings], io());
    const after1 = readFileSync(settings, 'utf8');
    out = [];
    expect(main(['--settings', settings], io())).toBe(0);
    expect(readFileSync(settings, 'utf8')).toBe(after1);
    expect(backups()).toHaveLength(1);
    expect(out.join('\n')).toMatch(/already installed/);
  });

  it('uninstalls, leaving other hooks', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, JSON.stringify(addClaudetrolHooks(otherSettings(), shellQuote(installedHookPath()))));
    expect(main(['--settings', settings, '--uninstall'], io())).toBe(0);
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual(otherSettings());
    expect(backups()).toHaveLength(1);
    expect(out.join('\n')).toMatch(/Removed 5 Claudetrol hook entries/);
  });

  it('dry run prints the result and writes nothing', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{"model":"opus"}');
    expect(main(['--settings', settings, '--dry-run'], io())).toBe(0);
    expect(readFileSync(settings, 'utf8')).toBe('{"model":"opus"}');
    expect(backups()).toHaveLength(0);
    expect(existsSync(join(dir, 'config'))).toBe(false); // not even an empty config dir (SECURITY-REVIEW F21)
    expect(out.join('\n')).toContain('"Notification"');
  });

  it('refuses to touch a file it cannot parse', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{ broken');
    expect(main(['--settings', settings], io())).toBe(1);
    expect(readFileSync(settings, 'utf8')).toBe('{ broken');
    expect(backups()).toHaveLength(0);
    expect(err.join('\n')).toMatch(/Could not parse/);
  });

  it('writes through a symlinked settings file, which stays a symlink', () => {
    mkdirSync(join(dir, 'dotfiles'));
    const real = join(dir, 'dotfiles', 'real.json');
    const link = join(dir, 'settings.json');
    writeFileSync(real, '{}');
    chmodSync(real, 0o640);
    symlinkSync(real, link);
    expect(main(['--settings', link], io())).toBe(0);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8')).hooks.Stop).toHaveLength(1);
    expect(statSync(real).mode & 0o777).toBe(0o640);
    expect(leftovers()).toEqual([]);
    expect(leftovers(join(dir, 'dotfiles'))).toEqual([]);
    expect(backups()).toHaveLength(1); // next to the path the user named, as before
  });

  it('creates a new settings file with mode 0600 (it often ends up holding API keys)', () => {
    const settings = join(dir, 'settings.json');
    expect(main(['--settings', settings], io())).toBe(0);
    expect(statSync(settings).mode & 0o777).toBe(0o600);
  });

  it("keeps an existing file's mode, even bits the umask would drop", () => {
    const settings = join(dir, 'settings.json');
    for (const mode of [0o644, 0o660]) {
      writeFileSync(settings, '{}');
      chmodSync(settings, mode);
      expect(main(['--settings', settings], io())).toBe(0);
      expect(statSync(settings).mode & 0o777).toBe(mode);
      expect(main(['--settings', settings, '--uninstall'], io())).toBe(0);
      expect(statSync(settings).mode & 0o777).toBe(mode);
    }
    expect(leftovers()).toEqual([]);
  });

  it('replaces the file atomically: the old inode is never rewritten', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{"model":"opus"}');
    linkSync(settings, join(dir, 'old-inode.json'));
    expect(main(['--settings', settings], io())).toBe(0);
    expect(readFileSync(join(dir, 'old-inode.json'), 'utf8')).toBe('{"model":"opus"}');
    expect(JSON.parse(readFileSync(settings, 'utf8')).hooks.Stop).toHaveLength(1);
  });

  it('refuses to write when another writer changed the file after it was read (SECURITY-REVIEW F11)', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{"model":"opus"}');
    const theirs = '{"model":"sonnet","env":{"KEY":"v"}}';
    // The installer logs "Backed up" after its read and before its write: change the file right there.
    const racing = {
      log: (s: string) => { out.push(s); if (s.startsWith('Backed up')) writeFileSync(settings, theirs); },
      error: (s: string) => err.push(s),
    };
    expect(main(['--settings', settings], racing)).toBe(1);
    expect(err.join('\n')).toBe(`${settings} changed during install; nothing was written. Re-run.`);
    expect(readFileSync(settings, 'utf8')).toBe(theirs);
    expect(leftovers()).toEqual([]);
    expect(main(['--settings', settings], io())).toBe(0); // a re-run then works on the new content
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ KEY: 'v' });
  });

  it('the write step refuses a file created, deleted or changed since the read, and cleans up', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, 'theirs');
    expect(writeSettingsFile(settings, '{}\n', null)).toBe(false); // created meanwhile
    expect(writeSettingsFile(settings, '{}\n', 'ours')).toBe(false); // changed meanwhile
    expect(readFileSync(settings, 'utf8')).toBe('theirs');
    expect(writeSettingsFile(join(dir, 'gone.json'), '{}\n', 'ours')).toBe(false); // deleted meanwhile
    expect(existsSync(join(dir, 'gone.json'))).toBe(false);
    expect(writeSettingsFile(settings, '{}\n', 'theirs')).toBe(true);
    expect(readFileSync(settings, 'utf8')).toBe('{}\n');
    mkdirSync(join(dir, 'a-dir'));
    expect(() => writeSettingsFile(join(dir, 'a-dir'), '{}\n', '')).toThrow(); // EISDIR on the re-read
    expect(leftovers()).toEqual([]);
  });

  it('refuses a hooks value it would have to replace, writing nothing at all', () => {
    const settings = join(dir, 'settings.json');
    for (const bad of ['{"hooks":{"Stop":{"hooks":[]}}}', '{"hooks":[]}', '{"hooks":"x"}']) {
      writeFileSync(settings, bad);
      err = [];
      expect(main(['--settings', settings], io())).toBe(1);
      expect(main(['--settings', settings, '--dry-run'], io())).toBe(1);
      expect(err.join('\n')).toMatch(/is not an (object|array), and installing would replace it/);
      expect(readFileSync(settings, 'utf8')).toBe(bad);
    }
    expect(backups()).toHaveLength(0);
    expect(existsSync(join(dir, 'config', 'hook-secret'))).toBe(false);
    expect(existsSync(join(dir, 'config', 'claudetrol-hook.sh'))).toBe(false);
    // Uninstall doesn't replace anything, so it leaves a malformed event alone and still works.
    writeFileSync(settings, JSON.stringify({ hooks: { ...addClaudetrolHooks({}, ourCommands()[0]).hooks, Stop: { odd: 1 } } }));
    expect(main(['--settings', settings, '--uninstall'], io())).toBe(0);
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ hooks: { Stop: { odd: 1 } } });
  });

  // Root may write anyway, so these only mean something for a normal user.
  const asUser = it.skipIf(process.getuid?.() === 0);

  asUser('refuses a read-only settings file up front: one line, nothing written (SECURITY-REVIEW F21)', () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{}');
    chmodSync(settings, 0o444);
    expect(main(['--settings', settings], io())).toBe(1);
    expect(err).toEqual([`${settings} is not writable; nothing was changed.`]);
    expect(readFileSync(settings, 'utf8')).toBe('{}');
    expect(backups()).toHaveLength(0);
    expect(existsSync(join(dir, 'config'))).toBe(false); // no secret, no script copy

    // Uninstall: same refusal, and the script copy the hooks point at stays.
    chmodSync(settings, 0o644);
    expect(main(['--settings', settings], io())).toBe(0);
    const installed = readFileSync(settings, 'utf8');
    chmodSync(settings, 0o444);
    err = [];
    expect(main(['--settings', settings, '--uninstall'], io())).toBe(1);
    expect(err).toEqual([`${settings} is not writable; nothing was changed.`]);
    expect(readFileSync(settings, 'utf8')).toBe(installed);
    expect(existsSync(installedHookPath())).toBe(true);

    // Nothing to write: a re-install still works (it only refreshes the copy).
    expect(main(['--settings', settings], io())).toBe(0);
    expect(out.join('\n')).toMatch(/already installed/);
  });

  asUser('refuses when the directory the write or backup needs is read-only', () => {
    const ro = join(dir, 'ro');
    mkdirSync(ro);
    writeFileSync(join(ro, 'settings.json'), '{}');
    chmodSync(ro, 0o555);
    try {
      expect(main(['--settings', join(ro, 'settings.json')], io())).toBe(1);
      expect(err).toEqual([`${ro} is not writable, so ${join(ro, 'settings.json')} can't be updated; nothing was changed.`]);
      expect(readdirSync(ro)).toEqual(['settings.json']); // no backup, no temp file
      err = [];
      expect(main(['--settings', join(ro, 'new', 'settings.json')], io())).toBe(1); // a new file under it
      expect(err).toEqual([`${ro} is not writable, so ${join(ro, 'new', 'settings.json')} can't be updated; nothing was changed.`]);
      expect(existsSync(join(dir, 'config'))).toBe(false);
    } finally {
      chmodSync(ro, 0o755);
    }
  });

  it('warns when the hook socket path would be too long for the server to listen on (SECURITY-REVIEW F21)', () => {
    expect(main(['--settings', join(dir, 'settings.json')], io())).toBe(0);
    expect(err).toEqual([]);
    process.env.CLAUDETROL_CONFIG_DIR = join(dir, 'x'.repeat(120));
    expect(main(['--settings', join(dir, 'settings.json')], io())).toBe(0); // a warning, not a refusal
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/hook socket path .*hook-default\.sock is longer than 103 bytes/);
    expect(err[0]).toMatch(/CLAUDETROL_CONFIG_DIR/);
    expect(existsSync(installedHookPath())).toBe(true);
  });

  it('counts only the exact installed command and the pre-F2 repo command as ours', () => {
    expect(ourCommands()).toEqual([shellQuote(join(dir, 'config', 'claudetrol-hook.sh')), shellQuote(HOOK_SCRIPT_PATH)]);
  });

  it("leaves a user's wrapper around the hook alone on uninstall, and says so", () => {
    const settings = join(dir, 'settings.json');
    const installed = shellQuote(installedHookPath());
    const wrappers = [`${installed} 2>>/tmp/hook.log`, `bash ${installed}`, '/home/me/bin/claudetrol-hook.sh'];
    writeFileSync(settings, JSON.stringify({ hooks: { Stop: wrappers.map((command) => ({ hooks: [{ type: 'command', command }] })) } }));
    expect(main(['--settings', settings], io())).toBe(0);
    expect(main(['--settings', settings, '--uninstall'], io())).toBe(0);
    expect(allCommands(JSON.parse(readFileSync(settings, 'utf8')))).toEqual(wrappers);
    expect(out.join('\n')).toMatch(/Left alone 3 hook command\(s\)/);
  });

  it('still recognizes the pre-F2 command (the repo script) on install and uninstall', () => {
    const settings = join(dir, 'settings.json');
    const legacy = shellQuote(HOOK_SCRIPT_PATH);
    writeFileSync(settings, JSON.stringify(addClaudetrolHooks(otherSettings(), legacy)));
    expect(main(['--settings', settings], io())).toBe(0);
    const commands = allCommands(JSON.parse(readFileSync(settings, 'utf8')));
    expect(commands).not.toContain(legacy);
    expect(commands.filter((c) => c === shellQuote(installedHookPath()))).toHaveLength(HOOK_EVENTS.length);
    expect(out.join('\n')).toMatch(/replaced 5 older Claudetrol hook entries/);

    writeFileSync(settings, JSON.stringify(addClaudetrolHooks(otherSettings(), legacy)));
    out = [];
    expect(main(['--settings', settings, '--uninstall'], io())).toBe(0);
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual(otherSettings());
    expect(out.join('\n')).toMatch(/Removed 5 Claudetrol hook entries/);
  });

  it(`keeps only the newest ${BACKUPS_KEPT} of its own backups and never touches other files`, () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{}');
    const old = ['20240101T000000000Z', '20240102T000000000Z', '20240103T000000000Z', '20240104T000000000Z',
      '20240105T000000000Z', '20240106T000000000Z'].map((s) => `settings.json.claudetrol-backup-${s}`);
    for (const f of old) writeFileSync(join(dir, f), 'old');
    const others = [
      'settings.json.claudetrol-backup-notes.txt', 'settings.json.claudetrol-backup-2020', 'settings.json.bak',
      'other.json.claudetrol-backup-20200101T000000000Z', 'xsettings.json.claudetrol-backup-20200101T000000000Z',
    ];
    for (const f of others) writeFileSync(join(dir, f), 'keep');
    mkdirSync(join(dir, 'settings.json.claudetrol-backup-20200101T000000000Z')); // not a regular file
    expect(main(['--settings', settings], io())).toBe(0);
    const kept = backups();
    expect(kept).toHaveLength(BACKUPS_KEPT);
    expect(kept.slice(0, 4)).toEqual(old.slice(2)); // the 4 newest old ones, plus the one just made
    expect(readFileSync(join(dir, kept[4]), 'utf8')).toBe('{}');
    for (const f of others) expect(readFileSync(join(dir, f), 'utf8')).toBe('keep');
    expect(statSync(join(dir, 'settings.json.claudetrol-backup-20200101T000000000Z')).isDirectory()).toBe(true);
    expect(out.join('\n')).toMatch(/deleted 2 older backup/);
    expect(pruneBackups(settings)).toEqual([]); // already within the limit
  });

  it('uses CLAUDETROL_SETTINGS_PATH when --settings is absent', () => {
    process.env.CLAUDETROL_SETTINGS_PATH = join(dir, 'env-settings.json');
    expect(main([], io())).toBe(0);
    expect(existsSync(join(dir, 'env-settings.json'))).toBe(true);
  });

  it('rejects unknown flags and a --settings without a path', () => {
    expect(main(['--bogus'], io())).toBe(2);
    expect(main(['--settings'], io())).toBe(2);
    expect(main(['--settings', '--dry-run'], io())).toBe(2);
  });

  it('runs main when executed directly with tsx', async () => {
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, '{"model":"opus"}');
    const { stdout } = await promisify(execFile)(
      join(ROOT, 'node_modules', '.bin', 'tsx'),
      ['scripts/install-hooks.ts', '--settings', settings],
      { cwd: ROOT, env: { ...process.env } },
    );
    expect(stdout).toMatch(/Installed Claudetrol hooks/);
    expect(JSON.parse(readFileSync(settings, 'utf8')).model).toBe('opus');
    expect(backups()).toHaveLength(1);
  }, 20_000);
});
