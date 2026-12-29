// P19: what is signed in, and how to connect more. `npm run panel` opens this view on the Mac as its setup page.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { JSX, KeyboardEvent } from 'react';
import type { DeviceType, SignedInDevice } from '@claudetrol/shared';
import { useRerenderAt } from '../../controls/util';
import { commands, useConn, useDevices, useHosts, usePanes } from '../../data';
import { arrivals, deviceDetail } from '../../lib/devices';
import { isFocusLost } from '../../lib/focus';
import { multiHost, statusPhrase } from '../../lib/hosts';
import { InviteCard } from './InviteCard';
import { NoPanes } from './NoPanes';
import './devices.css';

/** From here on the code has its own column and is always there (devices.css has the same width). */
const WIDE = '(min-width: 760px)';
const REFRESH_MS = 30_000;

const goHome = (): void => { window.location.hash = '#/'; };

function useWide(): boolean {
  const query = useMemo(() => window.matchMedia(WIDE), []);
  const [wide, setWide] = useState(query.matches);
  useEffect(() => {
    const on = () => setWide(query.matches);
    query.addEventListener('change', on);
    return () => query.removeEventListener('change', on);
  }, [query]);
  return wide;
}

export function DevicesView(): JSX.Element {
  const conn = useConn();
  const { on, list } = useDevices();
  const hosts = useHosts();
  const panes = usePanes();
  const wide = useWide();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string>();
  const online = conn.status === 'open' && on;
  const halted = conn.status === 'unauthorized' || conn.status === 'rate_limited';

  // Asked again after every reconnect: the server only keeps those who asked on this connection up to date.
  useEffect(() => {
    if (!online) return;
    let live = true;
    commands.devices({ op: 'list' }).then(
      () => { if (live) setError(undefined); },
      (e: Error) => { if (live) setError(e.message); },
    );
    return () => { live = false; };
  }, [online]);

  // Whoever signs in while this is open gets a word, on whichever device it is open.
  const known = useRef<Set<string>>(undefined);
  const [arrived, setArrived] = useState<string>();
  useEffect(() => {
    if (!list) return;
    if (known.current) {
      const fresh = arrivals(list, known.current)[0];
      if (fresh) setArrived(fresh.name);
    }
    known.current = new Set(list.devices.map((d) => d.id));
  }, [list]);

  const now = Date.now();
  useRerenderAt(now - (now % REFRESH_MS) + REFRESH_MS);
  const mine = list?.devices.find((d) => d.current);
  const others = list?.devices.filter((d) => !d.current) ?? [];

  let body: JSX.Element | null;
  if (halted) body = null; // the banner's card says what to do
  else if (!list && !on && conn.status === 'open') body = <><p className="dv-text">This server is older than the app and can’t list devices.</p><ThisDevice device={undefined} now={now} /></>;
  else if (!list) body = <p className="dv-text" role="status">{error ? `Couldn’t load the devices: ${error}` : 'Connecting…'}</p>;
  else {
    body = (
      <div className="dv-cols">
        {(wide || adding) && <InviteCard list={list} online={online} arrived={arrived} asked={!wide && adding} />}
        <div className="dv-lists">
          {online && !panes.length && <section className="dv-card"><NoPanes /></section>}
          <ThisDevice device={mine} now={now} />
          {others.length > 0 && (
            <section aria-labelledby="dv-others">
              <h2 id="dv-others" className="dv-label">Also signed in</h2>
              <ul className="dv-list">
                {others.map((d) => <Other key={d.id} device={d} now={now} />)}
              </ul>
            </section>
          )}
          {!wide && !adding && <button type="button" className="dv-btn dv-btn--main" onClick={() => setAdding(true)}>Connect a phone or tablet</button>}
          {multiHost(hosts) && (
            <section aria-labelledby="dv-macs">
              <h2 id="dv-macs" className="dv-label">Macs in this panel</h2>
              <ul className="dv-list">
                {hosts.map((h) => (
                  <li key={h.name} className="dv-item">
                    <DeviceIcon type="computer" />
                    <span className="dv-name"><span>{h.name}</span><span className="dv-sub">{h.local ? 'Claudetrol runs here' : h.status === 'online' ? 'Connected' : statusPhrase(h)}</span></span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="dv">
      <header className="dv-head">
        <button type="button" className="focus-back" onClick={goHome} aria-label="Back to all panes">
          <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden>
            <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <h1 className="dv-title">Devices</h1>
        {wide && !halted && <button type="button" className="dv-btn dv-open" onClick={goHome}>Open the panel</button>}
      </header>
      <div className="dv-scroll">
        {body}
        {!halted && conn.serverVersion && <p className="dv-ver">Claudetrol {conn.serverVersion}</p>}
      </div>
    </div>
  );
}

function ThisDevice({ device, now }: { device: SignedInDevice | undefined; now: number }): JSX.Element {
  return (
    <section aria-labelledby="dv-this">
      <h2 id="dv-this" className="dv-label">This device</h2>
      <ul className="dv-list">
        <Row
          icon={device?.type ?? 'computer'} name={device?.name ?? 'This browser'} detail={device && deviceDetail(device, now)}
          action="Sign out" question="Sign out here? Getting back in takes a new QR code." confirm="Yes, sign out" busyText="Signing out…"
          // On success the store is 'unauthorized' and the view goes away.
          act={async () => { const r = await commands.signOut(); if (!r.ok) throw new Error(r.error); }}
        />
      </ul>
    </section>
  );
}

function Other({ device, now }: { device: SignedInDevice; now: number }): JSX.Element {
  return (
    <Row
      icon={device.type} name={device.name} detail={deviceDetail(device, now)} dot={device.online}
      action="Remove" question={`Sign out ${device.type === 'script' ? 'this one' : `this ${device.name}`}? It takes effect at once.`}
      confirm="Yes, remove" busyText="Removing…"
      act={() => commands.devices({ op: 'signOut', device: device.id })}
    />
  );
}

interface RowProps {
  icon: DeviceType;
  name: string;
  detail: string | undefined;
  dot?: boolean;
  action: string;
  question: string;
  confirm: string;
  busyText: string;
  act: () => Promise<unknown>;
}

/** One device and what can be done with it, in two steps so that a stray tap does nothing. */
function Row({ icon, name, detail, dot, action, question, confirm, busyText, act }: RowProps): JSX.Element {
  const [step, setStep] = useState<'idle' | 'confirm' | 'pending'>('idle');
  const [error, setError] = useState<string>();
  const live = useRef(true);
  const actionRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const prev = useRef(step);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useEffect(() => {
    const was = prev.current;
    prev.current = step;
    if (step === 'confirm') cancelRef.current?.focus();
    // Back from the question: the focused button went with it (F23).
    else if (step === 'idle' && was !== 'idle' && isFocusLost()) actionRef.current?.focus();
  }, [step]);

  const go = () => {
    if (step === 'pending') return;
    setStep('pending');
    setError(undefined);
    // On success the row goes away with the next list.
    act().catch((e: Error) => {
      if (!live.current) return;
      setStep('idle');
      setError(e.message);
    });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && step === 'confirm') setStep('idle');
  };
  const busy = step === 'pending' || undefined;
  return (
    <li className="dv-item" onKeyDown={onKeyDown}>
      <DeviceIcon type={icon} />
      <span className="dv-name">
        <span>{name}{dot && <span className="dv-dot" aria-hidden />}</span>
        {detail && <span className="dv-sub">{detail}</span>}
      </span>
      {step === 'idle' && <button type="button" className="dv-btn" ref={actionRef} aria-label={`${action}: ${name}`} onClick={() => setStep('confirm')}>{action}</button>}
      {step !== 'idle' && (
        <div className="dv-ask" role="group" aria-label={question}>
          <p>{question}</p>
          {/* aria-disabled, not disabled, while pending: a disabled button drops focus to the page. */}
          <button type="button" className="dv-btn" ref={cancelRef} aria-disabled={busy} onClick={() => { if (!busy) setStep('idle'); }}>Cancel</button>
          <button type="button" className="dv-btn dv-btn--danger" aria-disabled={busy} onClick={go}>{busy ? busyText : confirm}</button>
        </div>
      )}
      {error && <p className="dv-err dv-item-err" role="alert">That didn’t work: {error}</p>}
    </li>
  );
}

function DeviceIcon({ type }: { type: DeviceType }): JSX.Element {
  return (
    <svg className="dv-icon" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {type === 'phone' && <><rect x="7" y="2.5" width="10" height="19" rx="2.5" /><path d="M11 18.5h2" /></>}
      {type === 'tablet' && <><rect x="4.5" y="2.5" width="15" height="19" rx="2.5" /><path d="M11 18.5h2" /></>}
      {type === 'computer' && <><rect x="4.5" y="4.5" width="15" height="11" rx="1.5" /><path d="M2.5 19h19" /></>}
      {type === 'script' && <><rect x="3" y="4.5" width="18" height="15" rx="2" /><path d="M7 9.5l3 2.5-3 2.5M12.5 15H16" /></>}
    </svg>
  );
}
