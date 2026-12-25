import type { JSX } from 'react';
import { useFiles } from '../../data';
import { isActive } from '../../lib/files';
import { openFiles } from '../nav';
import './files.css';

/** Opens the files view; a dot shows while something is being transferred (P16). */
export function FilesButton({ className }: { className: string }): JSX.Element {
  const busy = useFiles().transfers.some(isActive);
  return (
    <button type="button" className={`${className} fl-open`} aria-label={busy ? 'Files, transfer running' : 'Files'} title="Files" onClick={() => openFiles()}>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden>
        <path d="M3.5 6.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
      </svg>
      {busy && <span className="fl-open-dot" aria-hidden />}
    </button>
  );
}
