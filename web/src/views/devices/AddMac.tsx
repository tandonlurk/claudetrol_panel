// P20: adding a Mac, like Bluetooth: the same card is open on both Macs, and both people compare a code. The state is
// the server's, so every signed-in device shows the same card and any of them can answer.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { DevicesRequest, PairState, TunnelState } from '@claudetrol/shared';
import { SETTLE_MS } from '../../controls/guards';
import { useCountdown, useRerenderAt } from '../../controls/util';
import { commands } from '../../data';
import { clock, NOBODY_MS, pairCard, pairNeeds, type PairButton } from '../../lib/devices';
import { isFocusLost } from '../../lib/focus';
import { DeviceIcon } from './Row';

interface AddMacProps { pair: PairState | undefined; tunnel: TunnelState; online: boolean }

export function AddMac({ pair, tunnel, online }: AddMacProps): JSX.Element {
  /** Asked for on this screen, and not open yet: the tunnel or the server's answer is still to come. */
  const [wanted, setWanted] = useState(false);
  const [error, setError] = useState<string>();
  const button = useRef<HTMLButtonElement>(null);
  const shown = pair !== undefined || wanted;

  // From here on the server's state decides, so that the card goes when it closes: here, on another device or by itself.
  useEffect(() => {
    if (pair) setWanted(false);
  }, [pair]);

  const ready = wanted && !pair && online && tunnel === 'up' && error === undefined;
  useEffect(() => {
    if (!ready) return;
    commands.devices({ op: 'pair', act: 'open' }).catch((e: Error) => setError(e.message));
  }, [ready]);

  const was = useRef(shown);
  useEffect(() => {
    if (was.current && !shown && isFocusLost()) button.current?.focus();
    was.current = shown;
  }, [shown]);

  if (!shown) {
    return (
      <button type="button" className="dv-btn" ref={button} onClick={() => { setError(undefined); setWanted(true); }}>Add a Mac</button>
    );
  }
  return (
    <Card
      pair={pair} tunnel={tunnel} openError={error} asked={wanted}
      onRetry={() => setError(undefined)} onClose={() => { setWanted(false); setError(undefined); }}
    />
  );
}

interface CardProps {
  pair: PairState | undefined;
  tunnel: TunnelState;
  /** Why it couldn't be opened. */
  openError: string | undefined;
  /** Opened by a tap on this screen, so it takes the focus. */
  asked: boolean;
  onRetry: () => void;
  onClose: () => void;
}

function Card({ pair: given, tunnel, openError, asked, onRetry, onClose }: CardProps): JSX.Element {
  // Before the server has answered, it looks like the state that comes next.
  const pair = given ?? (openError !== undefined ? { ...LOOKING, step: 'failed' as const, error: openError } : LOOKING);
  const view = pairCard(pair);
  const needs = pair.step === 'looking' ? pairNeeds(tunnel) : undefined;
  const card = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [error, setError] = useState<string>();
  const busy = useRef(false);

  // When what's on screen last changed. The second tap of a double tap on "Add" must not land on a button that has just
  // taken its place, least of all "It matches" or "Allow" (as F22, F32).
  const key = `${pair.step} ${pair.role} ${pair.mac} ${pair.code} ${pair.found.length > 0}`;
  const [since, setSince] = useState({ key, at: Date.now() });
  if (since.key !== key) {
    setSince({ key, at: Date.now() });
    setError(undefined);
  }

  // Bring each new question into view, on whichever device it is open. The focus only moves if this screen asked, or
  // if the button that had it is gone.
  const takeFocus = useRef(asked);
  const reveal = useCallback(() => {
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    card.current?.scrollIntoView({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' });
  }, []);
  useEffect(() => {
    if (takeFocus.current || isFocusLost()) title.current?.focus({ preventScroll: true });
    takeFocus.current = false;
    reveal();
  }, [key, reveal]);

  const send = (req: DevicesRequest, then?: () => void) => {
    if (busy.current || Date.now() - since.at < SETTLE_MS) return;
    busy.current = true;
    setError(undefined);
    commands.devices(req).then(then, (e: Error) => setError(e.message)).finally(() => { busy.current = false; });
  };
  const press = (b: PairButton) => {
    if (!given) { // nothing is open on the server
      if (b.act === 'open') onRetry();
      else onClose();
      return;
    }
    // The yes names the code it's for: the question may change while it's on its way.
    send(b.act === 'confirm' ? { op: 'pair', act: b.act, code: given.code ?? '' } : { op: 'pair', act: b.act }, b.leave && (() => { window.location.hash = '#/'; }));
  };

  return (
    <section className="dv-card dv-pair" aria-labelledby="dv-pair" ref={card}>
      <h2 id="dv-pair" className={`dv-h2${view.tone ? ` dv-h2--${view.tone}` : ''}`} ref={title} tabIndex={-1} role={pair.step === 'looking' ? undefined : 'alert'}>
        {view.tone === 'ok' && '✓ '}{view.title}
      </h2>
      {view.code && <p className="dv-code" aria-label={`Code ${view.code.split('').join(' ')}`}>{view.code}</p>}
      {view.text && (
        <p className="dv-text">
          {view.busy && <span className="ctl-spinner ctl-spinner--sm" aria-hidden />}{view.text}
        </p>
      )}
      {needs && (
        <p className="dv-text" role="status">
          {tunnel !== 'off' && <span className="ctl-spinner ctl-spinner--sm" aria-hidden />}{needs}
          {tunnel === 'off' && <> Stop it in its terminal with Ctrl-C, then run <code>npm run panel</code>.</>}
        </p>
      )}
      {pair.step === 'looking' && !needs && (
        <Looking pair={pair} since={since.at} counting={given !== undefined} reveal={reveal} onAdd={(id) => send({ op: 'pairAdd', mac: id })} />
      )}
      {error && <p className="dv-err" role="alert">That didn’t work: {error}</p>}
      <div className="dv-pair-row">
        <button type="button" className="dv-btn" onClick={() => press(view.no)}>{view.no.label}</button>
        {view.yes && <button type="button" className="dv-btn dv-btn--main" onClick={() => press(view.yes!)}>{view.yes.label}</button>}
      </div>
    </section>
  );
}

const LOOKING: PairState = { step: 'looking', found: [], closesIn: 0 };

interface LookingProps {
  pair: PairState;
  /** ms epoch. */
  since: number;
  /** The server is looking, so `closesIn` means something. */
  counting: boolean;
  /** Brings the card back into view after it grew. */
  reveal: () => void;
  onAdd: (id: string) => void;
}

function Looking({ pair, since, counting, reveal, onAdd }: LookingProps): JSX.Element {
  const until = useMemo(() => Date.now() + pair.closesIn, [pair]);
  const left = useCountdown(until);
  useRerenderAt(since + NOBODY_MS);
  const nobody = pair.found.length === 0;
  const help = pair.blocked || (nobody && Date.now() - since >= NOBODY_MS);
  useEffect(reveal, [help, counting, reveal]);
  return (
    <>
      <p className="dv-text">
        <strong>Do this on both Macs:</strong> open Devices and choose <strong>Add a Mac</strong>, with both on the same
        Wi‑Fi. That’s only for the first time. Afterwards they find each other on any network.
      </p>
      {nobody ? !pair.blocked && (
        <p className="dv-text dv-looking" role="status"><span className="ctl-spinner ctl-spinner--sm" aria-hidden />Looking for the other Mac…</p>
      ) : (
        <>
          <p className="dv-text">Choose the Mac whose panes you want in this panel.</p>
          <ul className="dv-list dv-found">
            {pair.found.map((m) => (
              <li key={m.id} className="dv-item">
                <DeviceIcon type="computer" />
                <span className="dv-name"><span>{m.name}</span></span>
                <button type="button" className="dv-btn dv-btn--main" aria-label={`Add: ${m.name}`} onClick={() => onAdd(m.id)}>Add</button>
              </li>
            ))}
          </ul>
        </>
      )}
      {help && (
        <div className="dv-help" role="status">
          <p>{pair.blocked ? 'This Mac can’t look around its network' : 'Nothing yet? Check these:'}</p>
          <ul>
            {!pair.blocked && <li>Add a Mac is open on the other Mac too</li>}
            {!pair.blocked && <li>Both Macs are on the same Wi‑Fi, not a guest network</li>}
            <li>
              {pair.blocked ? 'On this Mac, turn on' : 'On both, this is on:'} System Settings → Privacy &amp; Security → Local
              Network, for the app you started Claudetrol in, such as Terminal
            </li>
            <li>After changing that, restart Claudetrol</li>
          </ul>
        </div>
      )}
      {counting && <p className="dv-sub dv-left">Stops looking in {clock(left)}</p>}
    </>
  );
}
