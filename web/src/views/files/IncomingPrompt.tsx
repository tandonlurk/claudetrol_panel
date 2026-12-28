import { Fragment, useMemo, useState } from 'react';
import type { JSX } from 'react';
import type { IncomingRequest } from '@claudetrol/shared';
import { SETTLE_MS } from '../../controls/guards';
import { commands, useFiles } from '../../data';
import { formatBytes } from '../../lib/files';
import './files.css';

/** A nearby LocalSend device wants to send files to one of the Macs (P16). Shown over every view. */
export function IncomingPrompt(): JSX.Element | null {
  const { requests } = useFiles();
  // A request arriving or leaving moves the buttons under the finger: a tap meant for something else,
  // or the second of a double tap, must not accept a stranger's files.
  const shape = requests.map((r) => r.id).join();
  const movedAt = useMemo(() => Date.now(), [shape]);
  if (!requests.length) return null;
  return <div className="fl-asks">{requests.map((r) => <Prompt key={r.id} req={r} movedAt={movedAt} />)}</div>;
}

function Prompt({ req, movedAt }: { req: IncomingRequest; movedAt: number }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const answer = (a: 'accept' | 'always' | 'decline') => {
    if (busy || Date.now() - movedAt < SETTLE_MS) return;
    setBusy(true);
    commands.files({ op: 'answer', request: req.id, answer: a }).catch((e: Error) => {
      setBusy(false);
      setError(e.message);
    });
  };
  const more = req.files - Math.min(req.names.length, 2);
  return (
    <section className="fl-ask" role="alertdialog" aria-label="Incoming files">
      <p className="fl-ask-title"><strong><bdi>{req.device}</bdi></strong> wants to send {req.files === 1 ? 'a file' : `${req.files} files`} to <bdi>{req.host}</bdi></p>
      <p className="fl-ask-what">{req.names.slice(0, 2).map((n, i) => <Fragment key={i}>{i > 0 && ', '}<bdi>{n}</bdi></Fragment>)}{more > 0 ? ` and ${more} more` : ''} · {formatBytes(req.bytes)}</p>
      <div className="fl-row">
        <button type="button" className="fl-btn" aria-disabled={busy || undefined} onClick={() => answer('decline')}>Decline</button>
        <button type="button" className="fl-btn" aria-disabled={busy || undefined} onClick={() => answer('always')}>Always accept</button>
        <button type="button" className="fl-btn fl-btn--main" aria-disabled={busy || undefined} onClick={() => answer('accept')}>Accept</button>
      </div>
      {error && <p className="fl-err" role="alert">{error}</p>}
    </section>
  );
}
