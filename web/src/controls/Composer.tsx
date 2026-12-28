import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, JSX, KeyboardEvent } from 'react';
import { MAX_INPUT_BYTES } from '@claudetrol/shared';
import type { PaneId, PaneKind } from '@claudetrol/shared';
import type { AckEntry } from '../contracts';
import { commands, store } from '../data';
import { composerKey, sendGuard } from './guards';
import { registerInserter, spliceAt } from './insert';
import { describeAckError, formatBytes, keepFocus, useRerenderAt, utf8Length } from './util';

const ERROR_MS = 5000;
/** A second Send sooner than this after the multi-line warning appeared is a double tap, not a confirmation. */
const CONFIRM_GUARD_MS = 400;
/** C0 and C1 control characters except tab and newline: the server drops these from input (P1). */
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

// Module level so drafts and in-flight sends survive pane switches and remounts.
const drafts = new Map<PaneId, string>();
interface Inflight {
  id: string;
  text: string;
  ack: Promise<AckEntry>;
  refocus: boolean;
  /** Set when the confirm row sent it: the row stays, inert, until the ack (F22). */
  lines?: number;
}
const inflight = new Map<PaneId, Inflight>();

// Signed out or rate-limited (P3): forget every draft, so nothing typed outlives the session.
store.subscribeState(() => {
  const s = store.getState().conn.status;
  if (s === 'unauthorized' || s === 'rate_limited') {
    drafts.clear();
    inflight.clear();
  }
});

function saveDraft(pane: PaneId, text: string): void {
  if (text) drafts.set(pane, text);
  else drafts.delete(pane);
}

/** Draft left after `sent` was delivered: whatever the user typed after it, if anything. */
function afterSent(current: string, sent: string): string {
  if (current === sent) return '';
  if (sent && current.startsWith(sent)) return current.slice(sent.length);
  return current;
}

function controlName(ch: string): string {
  const c = ch.charCodeAt(0);
  if (c === 0x1b) return 'Esc';
  if (c === 0x7f) return 'Delete';
  if (c === 0x08) return 'Backspace';
  if (c === 0x00) return 'NUL';
  if (c < 0x20) return `Ctrl-${String.fromCharCode(c + 0x40)}`;
  return `U+${c.toString(16).toUpperCase().padStart(4, '0')}`;
}

interface Inspection {
  /** Lines once leading and trailing blank lines are ignored; 0 for blank text. */
  lines: number;
  /** Control characters the server will drop (P1). */
  controls: number;
  /** Up to three of their names, for the note. */
  names: string;
}

/** What the server will do with `text` (P1): CR/CRLF become newlines, other control characters go. */
function inspect(text: string): Inspection {
  const norm = text.replace(/\r\n?/g, '\n');
  const body = norm.trim();
  const lines = body === '' ? 0 : (body.match(/\n/g)?.length ?? 0) + 1;
  const found = norm.match(CONTROL_CHARS) ?? [];
  const unique = [...new Set(found.map(controlName))];
  const names = unique.slice(0, 3).join(', ') + (unique.length > 3 ? ', …' : '');
  return { lines, controls: found.length, names };
}

function controlNote({ controls, names }: Inspection): string {
  const what = controls === 1 ? 'A control character' : `${controls} control characters`;
  return `${what} (${names}) will be removed by the server. For Esc or Ctrl-C, use the keys above.`;
}

function runsWhat(kind: PaneKind | undefined, capital = false): string {
  const who = kind === 'shell' ? 'the shell' : 'the program in this pane';
  return capital ? who.charAt(0).toUpperCase() + who.slice(1) : who;
}

interface ComposerProps { paneId: PaneId; kind: PaneKind | undefined; enabled: boolean }

export function Composer({ paneId, kind, enabled }: ComposerProps): JSX.Element {
  const [text, setText] = useState(() => drafts.get(paneId) ?? '');
  const [sending, setSending] = useState<Inflight | undefined>(() => inflight.get(paneId));
  const [error, setError] = useState<{ msg: string; until: number }>();
  /** Send was pressed on multi-line text for a non-Claude pane: waiting for a second, deliberate Send. */
  const [armed, setArmed] = useState<{ text: string; at: number }>();
  const ref = useRef<HTMLTextAreaElement>(null);
  useRerenderAt(error?.until);

  // Each UTF-16 unit is at most 3 UTF-8 bytes, so short drafts skip the count.
  const bytes = useMemo(() => (text.length * 3 <= MAX_INPUT_BYTES ? 0 : utf8Length(text)), [text]);
  const tooLong = bytes > MAX_INPUT_BYTES;
  const blank = text.trim() === '';
  const claude = kind === 'claude';
  const shownError = error && error.until > Date.now() ? error.msg : undefined;
  const info = useMemo(() => inspect(text), [text]);
  // F9 / P1: without bracketed paste (macOS /bin/bash 3.2, many REPLs) every newline is an Enter, so
  // each line runs as it arrives. Claude Code takes a paste as one message; any other pane gets the warning.
  const lineRisk = !claude && !blank && info.lines > 1;
  const isArmed = lineRisk && armed?.text === text;

  const grow = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    // border-box: scrollHeight covers content + padding; add the borders. CSS max-height caps it.
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, []);
  useLayoutEffect(grow, [text, grow]);
  // Snippet row: insert at the caret (or replace the selection), then put the caret after it.
  const caret = useRef<number | undefined>(undefined);
  useEffect(() => registerInserter(paneId, (ins) => {
    const el = ref.current;
    const cur = el?.value ?? drafts.get(paneId) ?? '';
    const r = spliceAt(cur, el?.selectionStart ?? cur.length, el?.selectionEnd ?? cur.length, ins);
    caret.current = r.caret;
    setText(r.text);
    saveDraft(paneId, r.text);
    setError(undefined);
    setArmed(undefined);
    el?.focus();
  }), [paneId]);
  useLayoutEffect(() => {
    if (caret.current === undefined) return;
    ref.current?.setSelectionRange(caret.current, caret.current);
    caret.current = undefined;
  }, [text]);
  useEffect(() => {
    window.addEventListener('resize', grow);
    return () => window.removeEventListener('resize', grow);
  }, [grow]);

  useEffect(() => {
    if (!sending) return;
    let live = true;
    void sending.ack.then((e) => {
      if (!live) return;
      setSending(undefined);
      if (e.status === 'ok') {
        setText(drafts.get(paneId) ?? '');
        if (sending.refocus && document.activeElement !== ref.current) ref.current?.focus();
      } else {
        setError({ msg: describeAckError(e), until: Date.now() + ERROR_MS });
      }
    });
    return () => { live = false; };
  }, [sending, paneId]);

  /** `confirmed`: the confirm row's "Send N lines" button. */
  const send = (confirmed = false) => {
    // F24: the second tap of a double tap. After the ack the text is gone, and it would send an Enter.
    if (!enabled || sending || sendGuard.heldUntil(paneId) > Date.now()) return;
    if (tooLong) {
      setError({
        msg: `Too long to send: ${formatBytes(bytes)} (max ${formatBytes(MAX_INPUT_BYTES)})`,
        until: Date.now() + ERROR_MS,
      });
      return;
    }
    if (lineRisk && !confirmed) {
      // First Send shows the warning inline (never window.confirm); a second Send confirms.
      if (!armed || armed.text !== text) {
        setArmed({ text, at: Date.now() });
        setError(undefined);
        return;
      }
      if (Date.now() - armed.at < CONFIRM_GUARD_MS) return;
    }
    setArmed(undefined);
    const sentText = text;
    const s = blank ? commands.sendKeys(paneId, ['Enter']) : commands.sendInput(paneId, sentText, true);
    // F22: the composer changes height at the ack, moving the controls above it under the finger.
    sendGuard.hold(paneId, s.ack);
    const entry: Inflight = {
      id: s.id, text: sentText, ack: s.ack, refocus: document.activeElement === ref.current,
      lines: isArmed ? info.lines : undefined,
    };
    inflight.set(paneId, entry);
    // Registered before the component's own handler, so the draft is settled first.
    void s.ack.then((e) => {
      if (inflight.get(paneId) === entry) inflight.delete(paneId);
      if (e.status === 'ok') saveDraft(paneId, afterSent(drafts.get(paneId) ?? '', sentText));
    });
    setError(undefined);
    setSending(entry);
  };

  const onChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.target.value);
    saveDraft(paneId, e.target.value);
    if (error) setError(undefined);
    // Any edit cancels a pending confirm, so editing back to the same text can't re-arm it.
    if (armed) setArmed(undefined);
  };

  const cancel = () => {
    if (sending) return;
    // The row goes and the controls above drop: a second tap mustn't land on a quick key.
    sendGuard.hold(paneId);
    setArmed(undefined);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Plain Enter inserts a newline; Cmd/Ctrl+Enter sends (hardware keyboards).
    const act = composerKey({
      key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, repeat: e.repeat, isComposing: e.nativeEvent.isComposing,
    }, isArmed);
    if (!act) return;
    e.preventDefault();
    if (act === 'send') send();
    else if (act === 'disarm') setArmed(undefined);
  };

  const overNote = !shownError && tooLong
    ? `${formatBytes(bytes)}: over the ${formatBytes(MAX_INPUT_BYTES)} limit` : undefined;
  // F22: a confirmed send keeps its row, inert, until the ack, so nothing above it moves meanwhile.
  const confirmLines = sending ? sending.lines : isArmed ? info.lines : undefined;
  const notes: string[] = [];
  if (info.controls > 0) notes.push(controlNote(info));
  if (lineRisk && confirmLines === undefined) {
    notes.push(`${info.lines} lines: ${runsWhat(kind)} may run each line as soon as it arrives.`);
  }
  const sendLabel = isArmed ? `Send ${info.lines} lines` : blank ? 'Send Enter' : 'Send';

  return (
    <div className="ctl-composer">
      {shownError && <div className="ctl-composer-err" role="alert">{shownError}</div>}
      {/* Always mounted: a live region that appears together with its text may go unannounced (F23). */}
      <div className="ctl-composer-note" role="status">
        {overNote && <span className="ctl-composer-note-err">{overNote}</span>}
        {notes.map((n) => <span key={n}>{n}</span>)}
      </div>
      {confirmLines !== undefined && (
        <div className="ctl-composer-confirm">
          <span className="ctl-composer-confirm-text" role="alert">
            Send {confirmLines} lines? {runsWhat(kind, true)} may run each one as soon as it arrives.
          </span>
          <span className="ctl-composer-confirm-btns">
            <button
              type="button"
              className="ctl-confirm-btn"
              // Not `disabled` while sending: a tap on a disabled button would blur the textarea.
              aria-disabled={sending ? true : undefined}
              onPointerDown={keepFocus}
              onMouseDown={keepFocus}
              onClick={cancel}
            >
              Cancel
            </button>
            <button
              type="button"
              className="ctl-confirm-btn ctl-confirm-btn--go"
              aria-busy={sending ? true : undefined}
              aria-disabled={sending ? true : undefined}
              disabled={!enabled}
              onPointerDown={keepFocus}
              onMouseDown={keepFocus}
              onClick={() => send(true)}
            >
              {/* Both labels take up the same space, so the button keeps its size. */}
              <span className={`ctl-confirm-label${sending ? ' ctl-confirm-label--busy' : ''}`}>
                <span>Send {confirmLines} lines</span>
                <span>Sending…</span>
              </span>
            </button>
          </span>
        </div>
      )}
      <div className="ctl-composer-row">
        <textarea
          ref={ref}
          className={`ctl-input${claude ? '' : ' ctl-input--mono'}${tooLong ? ' ctl-input--over' : ''}`}
          rows={1}
          value={text}
          onChange={onChange}
          onKeyDown={onKeyDown}
          aria-label="Message"
          aria-invalid={tooLong || undefined}
          placeholder={claude ? 'Reply to Claude…' : 'Type a command…'}
          enterKeyHint="enter"
          autoCapitalize={claude ? 'sentences' : 'off'}
          autoCorrect={claude ? 'on' : 'off'}
          spellCheck={claude}
          autoComplete="off"
        />
        <button
          type="button"
          className={`ctl-send${blank ? ' ctl-send--enter' : ''}${isArmed ? ' ctl-send--armed' : ''}${sending ? ' ctl-send--pending' : ''}`}
          aria-label={sendLabel}
          title={isArmed ? sendLabel : blank ? 'Send Enter' : 'Send (⌘/Ctrl+Enter)'}
          aria-keyshortcuts="Meta+Enter Control+Enter"
          aria-busy={sending ? true : undefined}
          // Not `disabled` while pending: a tap on a disabled button would blur the textarea.
          aria-disabled={sending ? true : undefined}
          disabled={!enabled}
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={() => send()}
        >
          {sending ? <span className="ctl-spinner" aria-hidden="true" />
            : blank ? <span className="ctl-send-glyph" aria-hidden="true">⏎</span>
            : <SendIcon />}
        </button>
      </div>
    </div>
  );
}

function SendIcon(): JSX.Element {
  return (
    <svg className="ctl-send-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" fill="none" stroke="currentColor" strokeWidth="2.4"
        strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
