import type { JSX } from 'react';
import { openDevices } from '../nav';

/** Opens the devices view (P19). */
export function DevicesButton({ className }: { className: string }): JSX.Element {
  return (
    <button type="button" className={className} aria-label="Devices" title="Devices" onClick={openDevices}>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" aria-hidden>
        <path d="M11 17.5H3.5v-11a1.5 1.5 0 0 1 1.5-1.5h12a1.5 1.5 0 0 1 1.5 1.5V8" />
        <rect x="14.5" y="11" width="6" height="9.5" rx="1.4" />
      </svg>
    </button>
  );
}
