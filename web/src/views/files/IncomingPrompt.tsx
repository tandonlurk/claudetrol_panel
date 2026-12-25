import { useState } from 'react';
import type { JSX } from 'react';
import type { IncomingRequest } from '@claudetrol/shared';
import { commands, useFiles } from '../../data';
import { formatBytes } from '../../lib/files';
import './files.css';

/** A nearby LocalSend device wants to send files to one of the Macs (P16). Shown over every view. */
export function IncomingPrompt(): JSX.Element | null {
  const { requests } = useFiles();
  if (!requests.length) return null;
  return <>{requests.map((r) => <Prompt key={r.id} req={r} />)}</>;
}

function Prompt({ req }: { req: IncomingRequest }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const answer = (a: 'accept' | 'always' | 'decline') => {
    if (busy) return;
    setBusy(true);
    commands.files({ op: 'answer', request: req.id, answer: a }).catch((e: Error) => {
      setBusy(false);
      setError(e.message);
    });
  };
  const more = req.files - Math.min(req.names.length, 2);
  return (
    <section className="fl-ask" role="alertdialog" aria-label="Incoming files">
      <p className="fl-ask-title"><strong>{req.device}</strong> wants to send {req.files === 1 ? 'a file' : `${req.files} files`} to {req.host}</p>
      <p className="fl-ask-what">{req.names.slice(0, 2).join(', ')}{more > 0 ? ` and ${more} more` : ''} · {formatBytes(req.bytes)}</p>
      <div className="fl-row">
        <button type="button" className="fl-btn" aria-disabled={busy || undefined} onClick={() => answer('decline')}>Decline</button>
        <button type="button" className="fl-btn" aria-disabled={busy || undefined} onClick={() => answer('always')}>Always accept</button>
        <button type="button" className="fl-btn fl-btn--main" aria-disabled={busy || undefined} onClick={() => answer('accept')}>Accept</button>
      </div>
      {error && <p className="fl-err" role="alert">{error}</p>}
    </section>
  );
}
