import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { DeviceList, Invite } from '@claudetrol/shared';
import { useCountdown } from '../../controls/util';
import { commands } from '../../data';
import { clock, hasPhone, newestOther, qrPath } from '../../lib/devices';

/** A fresh code replaces the one on screen this long before it runs out, so nobody scans one that is about to die. */
const REPLACE_BEFORE_MS = 2 * 60_000;
const QUIET_ZONE = 4;
const COPIED_MS = 2000;

type State = { invite?: Invite & { until: number }; error?: string };

/** Keeps a working link on screen: a new one after each sign-in, before it expires and when the address changes. */
function useInvite(list: DeviceList | undefined, online: boolean): State & { retry: () => void } {
  const [state, setState] = useState<State>({});
  const [round, setRound] = useState(0);
  const host = list?.tunnelHost;
  const newest = newestOther(list)?.id;
  useEffect(() => {
    if (!host || !online) return;
    let live = true;
    let timer = 0;
    commands.devices<Invite>({ op: 'invite' }).then(
      (invite) => {
        if (!live) return;
        setState({ invite: { ...invite, until: Date.now() + invite.expiresIn - REPLACE_BEFORE_MS } });
        timer = window.setTimeout(() => setRound((n) => n + 1), Math.max(1000, invite.expiresIn - REPLACE_BEFORE_MS));
      },
      (e: Error) => { if (live) setState({ error: e.message }); },
    );
    return () => { live = false; window.clearTimeout(timer); };
  }, [host, newest, online, round]);
  // The old address is dead: its code must not stay on screen.
  useEffect(() => { if (!host) setState({}); }, [host]);
  return { ...state, retry: () => { setState({}); setRound((n) => n + 1); } };
}

interface InviteCardProps {
  list: DeviceList | undefined;
  online: boolean;
  /** Who signed in while the screen was open. */
  arrived: string | undefined;
  /** Opened by a tap on a button that is gone now: bring the card into view and take the focus. */
  asked: boolean;
}

export function InviteCard({ list, online, arrived, asked }: InviteCardProps): JSX.Element {
  const card = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!asked) return;
    title.current?.focus({ preventScroll: true });
    card.current?.scrollIntoView({ block: 'start' });
  }, [asked]);
  const { invite, error, retry } = useInvite(list, online);
  const left = useCountdown(invite?.until);
  const tunnel = list?.tunnel;

  let body: JSX.Element;
  if (tunnel === 'off') {
    body = (
      <p className="dv-text">
        Claudetrol is running for this Mac only, so a phone can’t reach it. Stop it in its terminal with Ctrl-C, then
        run <code>npm run panel</code>.
      </p>
    );
  } else if (error) {
    body = (
      <div role="alert">
        <p className="dv-err">Couldn’t make a code: {error}</p>
        <button type="button" className="dv-btn" onClick={retry}>Try again</button>
      </div>
    );
  } else {
    body = (
      <div className="dv-invite">
        {invite && tunnel === 'up' ? <Qr rows={invite.qr} /> : (
          <div className="dv-qr dv-qr--wait" role="status">
            <span className="ctl-spinner" aria-hidden />
            <span>{tunnel === 'retrying' ? 'No connection to the outside yet. Trying again, which can take a few minutes.'
              : tunnel === 'up' ? 'Making a code…' : 'Opening a secure address…'}</span>
          </div>
        )}
        <div className="dv-how">
          <ol>
            <li>Open the camera on your phone or tablet</li>
            <li>Point it at the code and tap the link</li>
            <li>Tap <strong>Sign in</strong></li>
          </ol>
          {invite && tunnel === 'up' && (
            <>
              <p className="dv-sub">New code in {clock(left)}</p>
              <LinkButton url={invite.url} />
              <p className="dv-sub">Whoever opens this link controls your terminals. Send it only to yourself.</p>
            </>
          )}
        </div>
      </div>
    );
  }
  return (
    <section className="dv-card dv-connect" aria-labelledby="dv-connect" ref={card}>
      <h2 id="dv-connect" className="dv-h2" ref={title} tabIndex={-1}>{hasPhone(list) ? 'Connect another device' : 'Connect your phone'}</h2>
      {body}
      <p className="dv-arrived" role="status">{arrived && `✓ ${arrived} connected`}</p>
    </section>
  );
}

function Qr({ rows }: { rows: readonly string[] }): JSX.Element {
  const size = rows.length + QUIET_ZONE * 2;
  return (
    <svg className="dv-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="QR code that signs in one more device" shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={qrPath(rows, QUIET_ZONE)} fill="#000" />
    </svg>
  );
}

/** Share where the system has a share sheet for touch, copy elsewhere. */
function LinkButton({ url }: { url: string }): JSX.Element {
  const [said, setSaid] = useState<string>();
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const share = typeof navigator.share === 'function' && navigator.maxTouchPoints > 1;
  const say = (text: string) => {
    setSaid(text);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setSaid(undefined), COPIED_MS);
  };
  const onClick = async () => {
    if (share) {
      await navigator.share({ url }).catch(() => {}); // closing the sheet rejects too
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      say('Copied');
    } catch {
      say('Couldn’t copy');
    }
  };
  return <button type="button" className="dv-btn" onClick={() => void onClick()}>{said ?? (share ? 'Share link' : 'Copy link')}</button>;
}
