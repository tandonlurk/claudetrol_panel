// Sign-in text printed at startup and on SIGUSR1 (SECURITY-REVIEW F18, F19, F21). Never starts cloudflared.
import { describe, expect, it } from 'vitest';
import { loginLines, showsLocalLink, type LoginLine, type LoginOptions } from '../src/links';

function run(o: Partial<LoginOptions> = {}) {
  const codes: string[] = [];
  const lines = loginLines({
    localBase: 'http://127.0.0.1:7777',
    tunnel: false,
    localLink: false,
    pid: 4242,
    issueCode: () => { codes.push(`code${codes.length + 1}`); return codes[codes.length - 1]!; },
    ...o,
  });
  const text = lines.map((l: LoginLine) => ('qr' in l ? `[qr ${l.qr}]` : l.text)).join('\n');
  return { lines, text, codes };
}

const TUNNEL = 'https://abc-def.trycloudflare.com';

describe('showsLocalLink (F18)', () => {
  it('always without --tunnel; with it, only on request', () => {
    expect(showsLocalLink({ tunnel: false, localLink: false })).toBe(true);
    expect(showsLocalLink({ tunnel: false, localLink: true })).toBe(true);
    expect(showsLocalLink({ tunnel: true, localLink: false })).toBe(false);
    expect(showsLocalLink({ tunnel: true, localLink: true })).toBe(true);
  });
});

describe('loginLines', () => {
  it('without --tunnel: the link for this Mac, the cookie warning and kill -USR1 for fresh links', () => {
    const { lines, text, codes } = run();
    expect(codes).toEqual(['code1']);
    expect(lines[0]).toEqual({ text: 'Open on this Mac: http://127.0.0.1:7777/auth?code=code1' });
    expect(text).toContain('cookie to every port on this host');
    expect(text).toContain('Each sign-in link works once and expires in 10 minutes. For fresh ones: kill -USR1 4242');
    expect(text).not.toMatch(/Phone link|\[qr|--local-link/);
  });

  it('with --tunnel: only the phone link and its QR code, and a hint about --local-link', () => {
    const { lines, text, codes } = run({ tunnel: true, tunnelUrl: TUNNEL });
    expect(codes).toEqual(['code1']); // no unused loopback code (F21)
    const link = `${TUNNEL}/auth?code=code1`;
    expect(lines).toContainEqual({ qr: link });
    expect(lines).toContainEqual({ text: `Phone link: ${link}` });
    expect(lines.indexOf(lines.find((l) => 'qr' in l)!)).toBeLessThan(lines.findIndex((l) => 'text' in l && l.text.startsWith('Phone link')));
    expect(lines.find((l) => 'text' in l && l.text.startsWith('Anyone with this link'))).toMatchObject({ warn: true });
    expect(text).not.toContain('Open on this Mac');
    expect(text).not.toContain('127.0.0.1');
    expect(text).toContain('kill -USR1 4242');
    expect(text).toContain('restart with --local-link');
  });

  it('with --tunnel --local-link: both links, each with its own code', () => {
    const { lines, text, codes } = run({ tunnel: true, localLink: true, tunnelUrl: TUNNEL });
    expect(codes).toEqual(['code1', 'code2']);
    expect(lines[0]).toEqual({ text: 'Open on this Mac: http://127.0.0.1:7777/auth?code=code1' });
    expect(lines).toContainEqual({ qr: `${TUNNEL}/auth?code=code2` });
    expect(text).not.toContain('restart with --local-link');
  });

  it('with --tunnel before the tunnel is up: no code at all, unless --local-link asked for the Mac link', () => {
    const waiting = run({ tunnel: true });
    expect(waiting.codes).toEqual([]);
    expect(waiting.text).toBe('No sign-in link yet: the phone link comes once the tunnel is up. '
      + 'For a link that opens on this Mac, restart with --local-link.');

    const local = run({ tunnel: true, localLink: true });
    expect(local.codes).toEqual(['code1']);
    expect(local.lines[0]).toEqual({ text: 'Open on this Mac: http://127.0.0.1:7777/auth?code=code1' });
    expect(local.text).toContain('The phone link comes once the tunnel is up.');
    expect(local.text).not.toContain('[qr');
  });

  it('before the server is listening (an early SIGUSR1): says so, and issues no code', () => {
    for (const tunnel of [false, true]) {
      const { text, codes } = run({ localBase: undefined, tunnel });
      expect(codes).toEqual([]);
      expect(text).toBe('Claudetrol is still starting; try again in a moment.');
    }
  });

  it('never offers Enter: the server no longer reads its terminal (F19)', () => {
    const cases: Partial<LoginOptions>[] = [
      {}, { tunnel: true }, { tunnel: true, tunnelUrl: TUNNEL }, { tunnel: true, localLink: true, tunnelUrl: TUNNEL },
      { localBase: undefined },
    ];
    for (const o of cases) expect(run(o).text, JSON.stringify(o)).not.toMatch(/\benter\b/i);
  });
});
