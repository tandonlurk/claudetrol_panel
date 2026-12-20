import type { JSX } from 'react';
import { useHosts } from '../data';
import { hostProblems, statusPhrase } from '../lib/hosts';
import './HostNotice.css';

/** P15: one line per other Mac that can't be reached. Its panes stay listed, but nothing typed reaches them. */
export function HostNotice(): JSX.Element | null {
  const hosts = useHosts();
  const bad = hostProblems(hosts);
  if (!bad.length) return null;
  return (
    <div className="hn" role="status">
      {bad.map((h) => (
        <div key={h.name} className="hn-row" data-status={h.status}>
          <span className="hn-dot" aria-hidden />
          <span className="hn-text"><strong>{h.name}</strong> {statusPhrase(h)}</span>
        </div>
      ))}
    </div>
  );
}
