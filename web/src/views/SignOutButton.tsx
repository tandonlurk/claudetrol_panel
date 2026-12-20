// Sign out (P3: POST /api/logout) for the layout header. Two steps, so a stray tap can't sign the device out.
import { useEffect, useRef, useState } from 'react';
import type { JSX, KeyboardEvent } from 'react';
import { commands } from '../data';

export function SignOutButton(): JSX.Element {
  const [step, setStep] = useState<'idle' | 'confirm' | 'pending'>('idle');
  const [error, setError] = useState<string>();
  const live = useRef(true);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (step === 'confirm') cancelRef.current?.focus();
  }, [step]);

  const signOut = async () => {
    if (step === 'pending') return;
    setStep('pending');
    setError(undefined);
    const res = await commands.signOut();
    // On success the store is now 'unauthorized' and the view goes away.
    if (!res.ok && live.current) {
      setStep('idle');
      setError(res.error);
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && step === 'confirm') setStep('idle');
  };

  return (
    <div className="lv-signout" onKeyDown={onKeyDown}>
      <button type="button" className="lv-btn" aria-expanded={step !== 'idle'} onClick={() => setStep(step === 'idle' ? 'confirm' : 'idle')}>
        Sign out
      </button>
      {step !== 'idle' && (
        <div className="lv-pop" role="group" aria-label="Sign out">
          <p>Sign out of this device? Getting back in takes a new QR code from your Mac.</p>
          <div className="lv-pop-row">
            {/* aria-disabled, not disabled, while pending: a disabled button drops focus to the page. */}
            <button
              type="button"
              className="lv-btn"
              ref={cancelRef}
              aria-disabled={step === 'pending' || undefined}
              onClick={() => { if (step !== 'pending') setStep('idle'); }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="lv-btn lv-btn--danger"
              aria-disabled={step === 'pending' || undefined}
              onClick={() => void signOut()}
            >
              {step === 'pending' ? 'Signing out…' : 'Yes, sign out'}
            </button>
          </div>
        </div>
      )}
      {error && <p className="lv-pop lv-pop--err" role="alert">Couldn’t sign out: {error}</p>}
    </div>
  );
}
