// Opens the setup page in this Mac's browser (P19). The link holds a one-time code, and a command line can be read by
// every account on the Mac (ps), so the browser is given a private file that redirects there instead.
import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, writePrivateFile } from './config';

/** Long enough for a browser that has to start first. */
const KEEP_MS = 60_000;

const escapeHtml = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export function redirectPage(url: string): string {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escapeHtml(url)}">`
    + '<title>Claudetrol</title><p>Opening Claudetrol…</p>\n';
}

/** Rejects if no browser could be started. */
export function openInBrowser(url: string, command = process.platform === 'darwin' ? 'open' : 'xdg-open'): Promise<void> {
  const file = join(configDir(), `open-${process.pid}.html`);
  const remove = (): void => rmSync(file, { force: true });
  writePrivateFile(file, redirectPage(url));
  process.once('exit', remove);
  setTimeout(() => { remove(); process.off('exit', remove); }, KEEP_MS).unref();
  return new Promise((resolve, reject) => {
    execFile(command, [file], { timeout: 10_000 }, (err) => (err ? reject(err) : resolve()));
  });
}
