import { useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { FileDevice, FileEntry, TransferCheck } from '@claudetrol/shared';
import { commands } from '../../data';
import { showBidi } from '../../lib/bidi';
import { formatBytes, spaceBar } from '../../lib/files';

interface Props {
  from: FileDevice;
  devices: FileDevice[];
  chosen: FileEntry[];
  onClose: () => void;
  onSent: () => void;
  /** Connected to the server; the space check is asked again after a reconnect. */
  online: boolean;
}

/** Pick where the files go; shows whether they fit before anything is sent (P16). */
export function SendSheet({ from, devices, chosen, onClose, onSent, online }: Props): JSX.Element {
  const targets = devices.filter((d) => d.id !== from.id && !d.readOnly && (d.kind === 'mac' || from.local));
  const only = targets.filter((d) => d.status === 'online');
  const [to, setTo] = useState<string | undefined>(() => (only.length === 1 ? only[0]!.id : undefined));
  const [check, setCheck] = useState<{ to: string; result?: TransferCheck; error?: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const paths = chosen.map((e) => e.path);
  const key = paths.join('\n');
  const sheetRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // A modal: focus moves in, Tab stays inside (or on an incoming request above it), Escape closes it
  // from wherever focus went, and closing gives focus back.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    sheetRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current();
      if (e.key !== 'Tab') return;
      e.preventDefault();
      const all = [...document.querySelectorAll<HTMLElement>('.fl-ask button, .fl-sheet button:not(:disabled)')];
      const at = all.indexOf(document.activeElement as HTMLElement);
      const next = at < 0 ? (e.shiftKey ? all.length - 1 : 0) : (at + (e.shiftKey ? all.length - 1 : 1)) % all.length;
      all[next]?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      opener?.focus();
    };
  }, []);

  useEffect(() => {
    if (!to || !online) return;
    let live = true;
    setCheck({ to });
    setError(undefined);
    commands.files<TransferCheck>({ op: 'check', from: from.id, to, paths }).then(
      (result) => { if (live) setCheck({ to, result }); },
      (e: Error) => { if (live) setCheck({ to, error: e.message }); },
    );
    return () => { live = false; };
    // `paths` is new on every render; `key` says when it differs.
  }, [from.id, to, key, online]);

  const target = targets.find((d) => d.id === to);
  const r = check?.to === to ? check?.result : undefined;
  // It may have gone offline, or left, since it was picked.
  const gone = !!to && target?.status !== 'online';
  const ready = !!target && !gone && r?.fits === true && !busy;
  const send = () => {
    if (!ready) return;
    setBusy(true);
    commands.files({ op: 'send', from: from.id, to: target.id, paths }).then(onSent, (e: Error) => {
      setBusy(false);
      setError(e.message);
    });
  };
  const bar = r?.space && spaceBar(r.space, r.bytes);

  return (
    <div className="fl-shade" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="fl-sheet" role="dialog" aria-modal="true" aria-label="Send files" tabIndex={-1} ref={sheetRef}>
        <h2 className="fl-sheet-title">Send {chosen.length === 1 ? <bdi>{showBidi(chosen[0]!.name)}</bdi> : `${chosen.length} items`} to</h2>
        <div className="fl-targets" role="radiogroup" aria-label="Device">
          {targets.map((d) => (
            <button
              key={d.id} type="button" role="radio" className="fl-target" aria-checked={d.id === to}
              disabled={d.status !== 'online'} onClick={() => setTo(d.id)}
            >
              <span className="fl-icon" aria-hidden>{d.kind === 'mac' ? '💻' : '📱'}</span>
              <span className="fl-text">
                <span className="fl-name">{showBidi(d.name)}</span>
                <span className="fl-sub">{d.status === 'offline' ? 'Offline' : d.status === 'unsupported' ? d.error ?? 'File sharing is off there' : d.kind === 'nearby' ? 'Nearby, over LocalSend' : 'Mac'}</span>
              </span>
            </button>
          ))}
          {!targets.length && <p className="fl-foot">No other device yet.</p>}
          {from.local
            ? !targets.some((d) => d.kind === 'nearby') && <p className="fl-foot">To send to your iPhone, open LocalSend on it, on the same Wi-Fi.</p>
            : <p className="fl-foot">To get this onto your iPhone, send it to the Mac Claudetrol runs on first.</p>}
        </div>
        {to && (
          <div className="fl-check-box" aria-live="polite">
            {!r && !check?.error && <p className="fl-sub">Checking space…</p>}
            {check?.error && <p className="fl-err">{check.error}</p>}
            {r && (
              <>
                <p>{r.files === 1 ? '1 file' : `${r.files} files`}, {formatBytes(r.bytes)}{r.skipped ? `. ${r.skipped} hidden or protected ${r.skipped === 1 ? 'item' : 'items'} left out` : ''}</p>
                {bar && (
                  <span className="fl-space" data-full={!r.fits || undefined} aria-hidden>
                    <span style={{ width: `${bar.used}%` }} /><span style={{ width: `${bar.adding}%` }} />
                  </span>
                )}
                {!r.fits ? <p className="fl-err">{r.reason}</p>
                  : r.space && <p className="fl-sub">{formatBytes(r.space.available - r.bytes)} left for received files afterwards</p>}
                {target?.kind === 'nearby' && <p className="fl-sub">You’ll have to accept on <bdi>{showBidi(target.name)}</bdi>.</p>}
              </>
            )}
            {gone && <p className="fl-err">That device is no longer available.</p>}
          </div>
        )}
        {error && <p className="fl-err" role="alert">{error}</p>}
        <div className="fl-row">
          <button type="button" className="fl-btn" onClick={onClose}>Cancel</button>
          <button type="button" className="fl-btn fl-btn--main" disabled={!ready} onClick={send}>{busy ? 'Starting…' : 'Send'}</button>
        </div>
      </div>
    </div>
  );
}
