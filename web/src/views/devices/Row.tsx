// One line of the devices lists.
import { useEffect, useRef, useState } from 'react';
import type { JSX, KeyboardEvent } from 'react';
import type { DeviceType } from '@claudetrol/shared';
import { isFocusLost } from '../../lib/focus';

export interface RowProps {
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
export function Row({ icon, name, detail, dot, action, question, confirm, busyText, act }: RowProps): JSX.Element {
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

export function DeviceIcon({ type }: { type: DeviceType }): JSX.Element {
  return (
    <svg className="dv-icon" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {type === 'phone' && <><rect x="7" y="2.5" width="10" height="19" rx="2.5" /><path d="M11 18.5h2" /></>}
      {type === 'tablet' && <><rect x="4.5" y="2.5" width="15" height="19" rx="2.5" /><path d="M11 18.5h2" /></>}
      {type === 'computer' && <><rect x="4.5" y="4.5" width="15" height="11" rx="1.5" /><path d="M2.5 19h19" /></>}
      {type === 'script' && <><rect x="3" y="4.5" width="18" height="15" rx="2" /><path d="M7 9.5l3 2.5-3 2.5M12.5 15H16" /></>}
    </svg>
  );
}
