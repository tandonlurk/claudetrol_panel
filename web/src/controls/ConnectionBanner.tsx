import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { EventMsg, PaneEventKind, PaneId } from '@claudetrol/shared';
import { paneHref } from '../contracts';
import { commands, store, useStore } from '../data';
import { paneLabel, useRerenderAt, useTicker } from './util';

const CONNECT_GRACE_MS = 600;
const CONNECTED_FLASH_MS = 1500;
const TOAST_MS = 4000;
const MAX_TOASTS = 3;
/** "Check again" shows "Checking…" at least this long: a 401 again changes nothing else on screen. */
const CHECK_FEEDBACK_MS = 800;

const UNAUTHORIZED_TEXT = 'Signed out. Scan the QR code in the Claudetrol terminal on your Mac.';
const UNAUTHORIZED_SUB = 'Each code works once. Press Enter in that terminal for a fresh one.';
const RATE_LIMITED_TEXT = 'Too many attempts. Try again in a minute.';

/** Set on the first successful open, so only *re*connects show "Connected". */
let everOpened = false;

/**
 * In-flow connection banner (first child of App's flex column) and, with ?mock=1, a thin MOCK
 * strip above it; plus the fixed event toasts. Reads conn fields one by one so a new `lastMessageAt`
 * (every server message) doesn't re-render it.
 */
export function ConnectionBanner(): JSX.Element | null {
  const status = useStore((s) => s.conn.status);
  const attempt = useStore((s) => s.conn.attempt);
  const retryAt = useStore((s) => s.conn.retryAt);
  const online = useStore((s) => s.conn.online);
  const mock = useStore((s) => s.conn.mock);
  const error = useStore((s) => s.conn.error);

  const connecting = status === 'checking' || status === 'connecting';
  const [graceOver, setGraceOver] = useState(false);
  useEffect(() => {
    if (!connecting) {
      setGraceOver(false);
      return;
    }
    const t = window.setTimeout(() => setGraceOver(true), CONNECT_GRACE_MS);
    return () => window.clearTimeout(t);
  }, [connecting]);

  const prevStatus = useRef(status);
  const [connectedUntil, setConnectedUntil] = useState(0);
  useEffect(() => {
    const prev = prevStatus.current;
    prevStatus.current = status;
    if (status !== 'open') return;
    if (prev !== 'open' && everOpened) setConnectedUntil(Date.now() + CONNECTED_FLASH_MS);
    everOpened = true;
  }, [status]);
  useRerenderAt(connectedUntil || undefined);
  useTicker(status === 'reconnecting' && retryAt !== undefined, 250);
  useTicker(status === 'rate_limited', 1000);
  const [checkingUntil, setCheckingUntil] = useState(0);
  useRerenderAt(checkingUntil || undefined);

  const now = Date.now();
  const errorLine = error ? <div className="ctl-banner-err">⚠ {error}</div> : null;
  const retry = (
    <button type="button" className="ctl-banner-btn" onClick={() => commands.reconnectNow()}>
      Retry now
    </button>
  );
  // P3: signed out or rate-limited, nothing retries by itself; this button is the one way to check again.
  const checking = now < checkingUntil;
  const checkAgain = (label: string, waitSecs = 0) => (
    <button
      type="button"
      className="ctl-banner-btn"
      disabled={checking || waitSecs > 0}
      onClick={() => {
        setCheckingUntil(Date.now() + CHECK_FEEDBACK_MS);
        commands.reconnectNow();
      }}
    >
      {checking ? 'Checking…' : waitSecs > 0 ? `${label} in ${waitSecs}s` : label}
    </button>
  );

  let banner: JSX.Element | null = null;
  if (status === 'unauthorized') {
    banner = (
      <div className="ctl-banner ctl-banner--unauth" role="alert">
        <div className="ctl-unauth-card">
          <LockIcon />
          <p className="ctl-unauth-text">{UNAUTHORIZED_TEXT}</p>
          <p className="ctl-unauth-sub">{UNAUTHORIZED_SUB}</p>
          {checkAgain('Check again')}
          {errorLine}
        </div>
      </div>
    );
  } else if (status === 'rate_limited') {
    const wait = retryAt === undefined ? 0 : Math.max(0, Math.ceil((retryAt - now) / 1000));
    banner = (
      <div className="ctl-banner ctl-banner--unauth" role="alert">
        <div className="ctl-unauth-card">
          <ClockIcon />
          <p className="ctl-unauth-text">{RATE_LIMITED_TEXT}</p>
          {checkAgain('Try again', wait)}
          {errorLine}
        </div>
      </div>
    );
  } else if (status === 'reconnecting' || (connecting && graceOver && !online)) {
    const secs = retryAt === undefined ? 0 : Math.max(0, Math.ceil((retryAt - now) / 1000));
    banner = (
      <div className={`ctl-banner ${online ? 'ctl-banner--reconnecting' : 'ctl-banner--offline'}`} role="status">
        <span className="ctl-banner-dot" aria-hidden="true" />
        <span className="ctl-banner-text">
          {!online ? 'Offline — waiting for network'
            : secs > 0 ? `Reconnecting in ${secs}s…` : 'Reconnecting…'}
          {online && status === 'reconnecting' && (
            <span className="ctl-banner-sub"> (attempt {Math.max(1, attempt)})</span>
          )}
        </span>
        {retry}
        {errorLine}
      </div>
    );
  } else if (connecting && graceOver) {
    banner = (
      <div className="ctl-banner ctl-banner--connecting" role="status">
        <span className="ctl-spinner ctl-spinner--sm" aria-hidden="true" />
        <span className="ctl-banner-text">Connecting…</span>
        {errorLine}
      </div>
    );
  } else if (status === 'open' && now < connectedUntil) {
    banner = (
      <div className="ctl-banner ctl-banner--ok" role="status">
        <span className="ctl-banner-text">✓ Connected</span>
        {errorLine}
      </div>
    );
  } else if (status === 'open' && error) {
    banner = <div className="ctl-banner ctl-banner--warn" role="status">{errorLine}</div>;
  }

  // MOCK is a thin in-flow strip (not a fixed tag) so it never covers the views' headers or tabs.
  return (
    <>
      {mock && <div className="ctl-mock-strip" aria-hidden="true">MOCK</div>}
      {banner}
      <Toasts />
    </>
  );
}

// ---------- event toasts ----------

interface Toast {
  key: number;
  pane: PaneId;
  kind: PaneEventKind;
  title: string;
  message?: string;
}

let toastSeq = 0;

function toToast(ev: EventMsg): Toast {
  const pane = store.getState().panes.find((p) => p.id === ev.pane);
  return { key: ++toastSeq, pane: ev.pane, kind: ev.kind, title: paneLabel(pane, ev.pane), message: ev.message };
}

function Toasts(): JSX.Element {
  const [toasts, setToasts] = useState<Toast[]>([]);
  // P3: signed out or rate-limited, the ended session's toasts (pane titles, messages) go too.
  const halted = useStore((s) => s.conn.status === 'unauthorized' || s.conn.status === 'rate_limited');
  useEffect(() => {
    if (halted) setToasts([]);
  }, [halted]);

  useEffect(() => {
    const timers = new Set<number>();
    const off = commands.onEvent((ev) => {
      const t = toToast(ev);
      setToasts((list) => [...list, t].slice(-MAX_TOASTS));
      const timer = window.setTimeout(() => {
        timers.delete(timer);
        setToasts((list) => list.filter((x) => x.key !== t.key));
      }, TOAST_MS);
      timers.add(timer);
    });
    return () => {
      off();
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, []);

  const open = (t: Toast) => {
    location.hash = paneHref(t.pane);
    setToasts((list) => list.filter((x) => x.key !== t.key));
  };

  return (
    <div className="ctl-toasts" role="status" aria-live="polite">
      {!halted && toasts.map((t) => (
        <button key={t.key} type="button" className={`ctl-toast ctl-toast--${t.kind}`} onClick={() => open(t)}>
          <span className="ctl-toast-bar" aria-hidden="true" />
          {t.kind === 'notification' ? (
            <span className="ctl-toast-body">
              <span className="ctl-toast-main">{t.message || 'Notification'}</span>
              <span className="ctl-toast-sub">{t.title}</span>
            </span>
          ) : (
            <span className="ctl-toast-body">
              <span className="ctl-toast-main">
                <span className="ctl-toast-kind">{t.kind === 'needs_input' ? 'Needs input' : 'Finished'}</span>
                {' · '}
                {t.title}
              </span>
            </span>
          )}
          <span className="ctl-toast-go" aria-hidden="true">›</span>
        </button>
      ))}
    </div>
  );
}

function LockIcon(): JSX.Element {
  return (
    <svg className="ctl-unauth-icon" viewBox="0 0 24 24" width="40" height="40" aria-hidden="true">
      <rect x="4.5" y="10.5" width="15" height="10" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="12" cy="15.5" r="1.4" fill="currentColor" />
    </svg>
  );
}

function ClockIcon(): JSX.Element {
  return (
    <svg className="ctl-unauth-icon" viewBox="0 0 24 24" width="40" height="40" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M12 7.5V12l3 2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
        strokeLinejoin="round" />
    </svg>
  );
}
