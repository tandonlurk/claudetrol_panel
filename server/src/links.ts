// What the server prints for signing in (F7, F18, F19). Pure: index.ts passes everything in and prints the lines.

/** One printed line. `qr` marks where the phone link's QR code goes; `warn` lines go to stderr. */
export type LoginLine = { text: string; warn?: boolean } | { qr: string };

export interface LoginOptions {
  /** Base URL of the local server (http://host:port); undefined until it's listening. */
  localBase: string | undefined;
  /** Started with --tunnel. */
  tunnel: boolean;
  /** Started with --local-link. */
  localLink: boolean;
  /** The tunnel's public URL, once it's up. */
  tunnelUrl?: string;
  pid: number;
  /** Issues a one-time login code. Called once per link printed, so no code is printed that isn't shown. */
  issueCode: () => string;
}

/**
 * Without --tunnel the "Open on this Mac" link is the only way in. With it, the link is printed only on
 * request (--local-link), so most phone users never hold a loopback cookie, which every local port sees (F18).
 */
export function showsLocalLink(o: { tunnel: boolean; localLink: boolean }): boolean {
  return !o.tunnel || o.localLink;
}

/** Sign-in links and how to get fresh ones: printed at startup and on each SIGUSR1. */
export function loginLines(o: LoginOptions): LoginLine[] {
  if (o.localBase === undefined) return [{ text: 'Claudetrol is still starting; try again in a moment.' }];
  const local = showsLocalLink(o);
  const hint = 'For a link that opens on this Mac, restart with --local-link.';
  if (!local && !o.tunnelUrl) return [{ text: `No sign-in link yet: the phone link comes once the tunnel is up. ${hint}` }];

  const out: LoginLine[] = [];
  if (local) {
    out.push(
      { text: `Open on this Mac: ${o.localBase}/auth?code=${o.issueCode()}` },
      { text: '  (The browser sends that sign-in\'s cookie to every port on this host, so any local server you visit sees it.)' },
    );
  }
  if (o.tunnelUrl) {
    const link = `${o.tunnelUrl}/auth?code=${o.issueCode()}`;
    out.push(
      { qr: link },
      { text: `Phone link: ${link}` },
      { text: 'Anyone with this link or QR code in the next 10 minutes controls your terminals. Don\'t share it.', warn: true },
    );
  } else if (o.tunnel) {
    out.push({ text: 'The phone link comes once the tunnel is up.' });
  }
  out.push({ text: `Each sign-in link works once and expires in 10 minutes. For fresh ones: kill -USR1 ${o.pid}` });
  if (!local) out.push({ text: hint });
  out.push({ text: '' });
  return out;
}
