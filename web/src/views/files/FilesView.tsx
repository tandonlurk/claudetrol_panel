// P16: browse each Mac's files, pick some, and send them to another device.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { FileDevice, FileEntry, FileListing, FileSearch, Transfer } from '@claudetrol/shared';
import { commands, useConn, useFiles } from '../../data';
import { showBidi } from '../../lib/bidi';
import { crumbs, formatBytes, INBOX, isActive, isReceived, percent, transferPhrase } from '../../lib/files';
import { openFiles } from '../nav';
import { current, target, type Load } from './load';
import { SendSheet } from './SendSheet';
import './files.css';

const DEVICES_MS = 5000;
const SEARCH_WAIT_MS = 350;
const RECENT = 3;
const NONE: ReadonlyMap<string, FileEntry> = new Map();

/** The devices, refreshed while the view is open: nearby ones come and go. */
function useDevices(open: boolean): { devices: FileDevice[]; error?: string } {
  const [got, setGot] = useState<{ devices: FileDevice[]; error?: string }>({ devices: [] });
  useEffect(() => {
    if (!open) return;
    let live = true;
    const ask = () => {
      if (document.visibilityState !== 'visible') return;
      commands.files<FileDevice[]>({ op: 'devices' }).then(
        (devices) => { if (live) setGot((prev) => (JSON.stringify(prev.devices) === JSON.stringify(devices) && !prev.error ? prev : { devices })); },
        (e: Error) => { if (live) setGot((prev) => ({ ...prev, error: e.message })); },
      );
    };
    ask();
    const timer = window.setInterval(ask, DEVICES_MS);
    return () => { live = false; window.clearInterval(timer); };
  }, [open]);
  return got;
}

export function FilesView({ host: wanted, path }: { host: string | undefined; path: string }): JSX.Element {
  const conn = useConn();
  const files = useFiles();
  const open = conn.status === 'open' && files.on;
  const { devices, error: devicesError } = useDevices(open);
  const macs = devices.filter((d) => d.kind === 'mac');
  const mac = macs.find((d) => d.id === wanted) ?? (wanted ? undefined : macs.find((d) => d.local));

  let body: JSX.Element;
  if (conn.status === 'unauthorized' || conn.status === 'rate_limited') body = <></>;
  // A dropped connection keeps what's on screen (the banner says so): the selection and an open send
  // sheet must survive the phone switching to another app and back.
  else if (conn.status !== 'open' && !macs.length) body = <p className="fl-note" role="status">Connecting…</p>;
  else if (!files.on) {
    body = (
      <div className="fl-note">
        <p className="fl-note-title">File sharing is off</p>
        <p>In the Claudetrol folder on each Mac, run <code>npm run files -- enable</code>, then restart Claudetrol.</p>
      </div>
    );
  } else if (!macs.length) body = <p className="fl-note" role="status">{devicesError ? `Couldn’t load: ${devicesError}` : 'Loading…'}</p>;
  else {
    body = (
      <>
        <div className="fl-macs" role="group" aria-label="Mac">
          {macs.map((d) => (
            <button key={d.id} type="button" className="fl-pill" aria-pressed={d.id === mac?.id} onClick={() => openFiles(d.id)}>
              <span className="fl-dot" data-status={d.status} aria-hidden />
              <span>
                <bdi className="fl-pill-name">{d.name}</bdi>{d.status === 'online' ? '' : d.status === 'offline' ? ' (offline)' : ' (off)'}
              </span>
            </button>
          ))}
        </div>
        {!mac ? <p className="fl-note">No Mac named {wanted}</p>
          : mac.status !== 'online' ? <p className="fl-note">{mac.name} is {mac.status === 'offline' ? 'offline' : 'not sharing'}{mac.error ? `: ${mac.error}` : ''}</p>
          : <Browser key={mac.id} mac={mac} devices={devices} path={path} online={open} />}
      </>
    );
  }
  return (
    <div className="fl">
      <header className="fl-head">
        <button type="button" className="focus-back fl-back" onClick={() => { window.location.hash = '#/'; }} aria-label="Back to all panes">
          <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden>
            <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <h1 className="fl-title">Files</h1>
      </header>
      {body}
    </div>
  );
}

function Browser({ mac, devices, path, online }: { mac: FileDevice; devices: FileDevice[]; path: string; online: boolean }): JSX.Element {
  const [query, setQuery] = useState('');
  const [load, setLoad] = useState<Load<{ entries: FileEntry[]; note?: string }>>({ state: 'loading' });
  const [picked, setPicked] = useState<ReadonlyMap<string, FileEntry>>(NONE);
  const [sending, setSending] = useState(false);
  const [version, setVersion] = useState(0);
  const { transfers } = useFiles();
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  const q = query.trim();
  const scrollRef = useRef<HTMLDivElement>(null);

  // A finished transfer may have put something in the folder on screen.
  const finished = transfers.filter((t) => t.state === 'done').length;
  useEffect(() => {
    if (!online) return;
    let live = true;
    const wanted = target(path, q);
    const show = (data: { entries: FileEntry[]; note?: string }) => { if (live) setLoad({ state: 'ready', for: wanted, data }); };
    const failed = (e: Error) => { if (live) setLoad({ state: 'failed', for: wanted, error: e.message }); };
    if (q) {
      const timer = window.setTimeout(() => {
        commands.files<FileSearch>({ op: 'search', host: mac.id, query: q }).then(
          (r) => show({ entries: r.entries, ...(r.partial ? { note: 'There may be more matches. Try a longer name.' } : {}) }), failed,
        );
      }, SEARCH_WAIT_MS);
      return () => { live = false; window.clearTimeout(timer); };
    }
    commands.files<FileListing>({ op: 'list', host: mac.id, path }).then((r) => {
      const notes = [
        r.truncated ? 'Only the first entries are shown.' : '',
        r.hidden ? `${r.hidden} hidden or protected ${r.hidden === 1 ? 'item is' : 'items are'} not shown.` : '',
      ].filter(Boolean).join(' ');
      show({ entries: r.entries, ...(notes ? { note: notes } : {}) });
    }, failed);
    return () => { live = false; };
  }, [mac.id, path, q, version, finished, online]);

  // Another folder: start at the top.
  useEffect(() => {
    setQuery('');
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [path]);

  const toggle = (e: FileEntry) => setPicked((prev) => {
    const next = new Map(prev);
    if (!next.delete(e.path)) next.set(e.path, e);
    return next;
  });
  const chosen = [...picked.values()];
  const shown = current(load, target(path, q));
  const retry = () => { setLoad({ state: 'loading' }); refresh(); };
  const enter = (p: string) => { setQuery(''); openFiles(mac.id, p); };

  return (
    <>
      <div className="fl-tools">
        <input
          className="fl-search" type="search" placeholder={`Search ${mac.name}`} aria-label={`Search ${mac.name}`} value={query}
          autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} enterKeyHint="search" maxLength={200}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="button" className="fl-btn" aria-pressed={path === INBOX || path.startsWith(`${INBOX}/`)} onClick={() => enter(INBOX)}>Received</button>
      </div>
      <div className="fl-scroll" ref={scrollRef}>
        <Transfers transfers={transfers} />
        {!q && (
          <nav className="fl-crumbs" aria-label="Folder">
            <button type="button" className="fl-crumb" onClick={() => enter('')} aria-current={path === '' ? 'page' : undefined}>Home</button>
            {crumbs(path).map((c) => (
              <button key={c.path} type="button" className="fl-crumb" onClick={() => enter(c.path)} aria-current={c.path === path ? 'page' : undefined}>
                {showBidi(c.name)}
              </button>
            ))}
          </nav>
        )}
        {shown.state === 'loading' && <p className="fl-note" role="status">{q ? 'Searching…' : 'Loading…'}</p>}
        {shown.state === 'failed' && (
          <div className="fl-note" role="alert">
            <p>{path === INBOX && !q && /not found/.test(shown.error) ? 'Nothing received yet.' : `Couldn’t ${q ? 'search' : 'open this folder'}: ${shown.error}`}</p>
            <button type="button" className="fl-btn" onClick={retry}>Try again</button>
          </div>
        )}
        {shown.state === 'ready' && (
          <>
            {!shown.data.entries.length && <p className="fl-note">{q ? 'No file or folder with that name' : 'This folder is empty'}</p>}
            <ul className="fl-list">
              {shown.data.entries.map((e) => (
                <Row key={e.path} entry={e} checked={picked.has(e.path)} showPath={!!q} onToggle={() => toggle(e)} onOpen={() => (e.dir ? enter(e.path) : toggle(e))} />
              ))}
            </ul>
            {shown.data.note && <p className="fl-foot">{shown.data.note}</p>}
          </>
        )}
      </div>
      {chosen.length > 0 && (
        <SelectionBar
          mac={mac} chosen={chosen} onClear={() => setPicked(NONE)} onSend={() => setSending(true)}
          onDeleted={() => { setPicked(NONE); refresh(); }} onFailed={refresh}
        />
      )}
      {sending && chosen.length > 0 && (
        <SendSheet
          from={mac} devices={devices} chosen={chosen} online={online} onClose={() => setSending(false)}
          onSent={() => {
            setSending(false);
            setPicked(NONE);
            scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
          }}
        />
      )}
    </>
  );
}

function Row({ entry, checked, showPath, onToggle, onOpen }: {
  entry: FileEntry; checked: boolean; showPath: boolean; onToggle: () => void; onOpen: () => void;
}): JSX.Element {
  const name = showBidi(entry.name);
  const date = new Date(entry.mtime).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const folder = entry.path.split('/').slice(0, -1).join('/');
  return (
    <li className="fl-item" data-checked={checked || undefined}>
      <button type="button" role="checkbox" aria-checked={checked} aria-label={`Select ${name}`} className="fl-check" onClick={onToggle}>
        <span aria-hidden />
      </button>
      <button type="button" className="fl-main" onClick={onOpen}>
        <span className="fl-icon" aria-hidden>{entry.dir ? '📁' : '📄'}</span>
        <span className="fl-text">
          <span className="fl-name">{name}</span>
          <span className="fl-sub">{showPath ? `~/${showBidi(folder)}` : entry.dir ? 'Folder' : `${formatBytes(entry.size)} · ${date}`}</span>
        </span>
        {entry.dir && <span className="fl-more" aria-hidden>›</span>}
      </button>
    </li>
  );
}

function SelectionBar({ mac, chosen, onClear, onSend, onDeleted, onFailed }: {
  mac: FileDevice; chosen: FileEntry[]; onClear: () => void; onSend: () => void; onDeleted: () => void; onFailed: () => void;
}): JSX.Element {
  const [step, setStep] = useState<'idle' | 'confirm' | 'busy'>('idle');
  const [error, setError] = useState<string>();
  const deletable = !mac.readOnly && chosen.every((e) => isReceived(e.path));
  const key = chosen.map((e) => e.path).join('\n');
  // A confirm is for exactly the items it was asked about.
  useEffect(() => { setStep('idle'); setError(undefined); }, [key]);
  const what = chosen.length === 1 ? <bdi>{showBidi(chosen[0]!.name)}</bdi> : `${chosen.length} items`;

  const remove = async () => {
    setStep('busy');
    try {
      for (const e of chosen) {
        // Already gone is fine: a second try after a partial failure must get past what the first deleted.
        await commands.files({ op: 'remove', host: mac.id, path: e.path }).catch((err: Error & { code?: string }) => {
          if (err.code !== 'not_found') throw err;
        });
      }
      onDeleted();
    } catch (e) {
      setStep('idle');
      setError((e as Error).message);
      onFailed();
    }
  };
  if (step !== 'idle') {
    return (
      <div className="fl-bar" role="group" aria-label="Delete received files">
        <p className="fl-bar-text">Delete {what} from <bdi>{mac.name}</bdi>? This can’t be undone.</p>
        <div className="fl-row">
          <button type="button" className="fl-btn" aria-disabled={step === 'busy' || undefined} onClick={() => { if (step !== 'busy') setStep('idle'); }}>Keep</button>
          <button type="button" className="fl-btn fl-btn--danger" aria-disabled={step === 'busy' || undefined} onClick={() => { if (step !== 'busy') void remove(); }}>
            {step === 'busy' ? 'Deleting…' : 'Yes, delete'}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="fl-bar" role="group" aria-label="Selected files">
      <p className="fl-bar-text">{what} selected</p>
      <div className="fl-row">
        <button type="button" className="fl-btn" onClick={onClear}>Clear</button>
        {deletable && <button type="button" className="fl-btn fl-btn--danger" onClick={() => setStep('confirm')}>Delete</button>}
        <button type="button" className="fl-btn fl-btn--main" onClick={onSend}>Send to…</button>
      </div>
      {error && <p className="fl-err" role="alert">Couldn’t delete: {error}</p>}
    </div>
  );
}

function Transfers({ transfers }: { transfers: readonly Transfer[] }): JSX.Element | null {
  const [all, setAll] = useState(false);
  const [stuck, setStuck] = useState<{ id: string; error: string }>();
  const cancel = (id: string) => {
    setStuck(undefined);
    commands.files({ op: 'cancel', transfer: id }).catch((e: Error) => setStuck({ id, error: e.message }));
  };
  if (!transfers.length) return null;
  const active = transfers.filter(isActive);
  const shown = all ? transfers : [...active, ...transfers.filter((t) => !isActive(t)).slice(0, Math.max(0, RECENT - active.length))];
  return (
    <section className="fl-transfers" aria-label="Transfers">
      <ul>
        {shown.map((t) => (
          <li key={t.id} className="fl-tr" data-state={t.state}>
            <div className="fl-tr-top">
              <span className="fl-text">
                <span className="fl-name">{t.title}</span>
                <span className="fl-sub"><bdi>{t.from}</bdi> → <bdi>{t.to}</bdi>{t.by === 'agent' ? ' · by an agent' : ''}</span>
              </span>
              {isActive(t) && (
                <button type="button" className="fl-btn" aria-label={`Cancel ${t.title}`} onClick={() => cancel(t.id)}>
                  Cancel
                </button>
              )}
            </div>
            {isActive(t) && (
              <span className="fl-prog" role="progressbar" aria-label={t.title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent(t)}>
                <span style={{ width: `${percent(t)}%` }} />
              </span>
            )}
            <span className="fl-tr-state">{transferPhrase(t)}</span>
            {stuck?.id === t.id && isActive(t) && <p className="fl-err" role="alert">Couldn’t cancel: {stuck.error}</p>}
          </li>
        ))}
      </ul>
      {transfers.length > shown.length || all ? (
        <button type="button" className="fl-link" onClick={() => setAll((v) => !v)}>{all ? 'Show fewer' : `Show all ${transfers.length}`}</button>
      ) : null}
    </section>
  );
}
