import { useRef, useState } from 'react';
import type { JSX } from 'react';
import type { Key, PaneId } from '@claudetrol/shared';
import type { AckStatus } from '../contracts';
import { commands } from '../data';
import { sendGuard, useHeld } from './guards';
import { buzz, describeAckError, keepFocus } from './util';

interface QuickKey {
  key: Key;
  label: string;
  name: string;
  /** Answers a permission/select dialog: highlighted while the pane needs input. */
  answer?: boolean;
  danger?: boolean;
}

const QUICK_KEYS: readonly QuickKey[] = [
  { key: 'Escape', label: 'Esc', name: 'Escape', answer: true },
  { key: 'BTab', label: '⇧Tab', name: 'Shift+Tab' },
  { key: 'Up', label: '↑', name: 'Up' },
  { key: 'Down', label: '↓', name: 'Down' },
  { key: 'Left', label: '←', name: 'Left' },
  { key: 'Right', label: '→', name: 'Right' },
  { key: 'Space', label: '␣', name: 'Space (toggle a checkbox)' },
  { key: 'Enter', label: '⏎', name: 'Enter' },
  { key: '1', label: '1', name: '1', answer: true },
  { key: '2', label: '2', name: '2', answer: true },
  { key: '3', label: '3', name: '3', answer: true },
  { key: 'C-c', label: '^C', name: 'Ctrl+C', danger: true },
];

const OK_MS = 500;
const FAILED_MS = 2500;

interface Feedback { tag: number; status: AckStatus; error?: string }

interface QuickKeysProps { paneId: PaneId; enabled: boolean; needsInput: boolean }

export function QuickKeys({ paneId, enabled, needsInput }: QuickKeysProps): JSX.Element {
  const [fb, setFb] = useState<Partial<Record<Key, Feedback>>>({});
  const seq = useRef(0);
  const held = useHeld(paneId);

  const clear = (k: Key, tag: number) =>
    setFb((m) => {
      if (m[k]?.tag !== tag) return m;
      const next = { ...m };
      delete next[k];
      return next;
    });

  const press = (k: Key) => {
    // F22: the composer below just changed height, or will at its send's ack, so this tap may have
    // been aimed at something that was here a moment ago. No quick key acts without a confirm.
    if (!enabled || sendGuard.heldUntil(paneId) > Date.now()) return;
    buzz(8);
    const tag = ++seq.current;
    const sent = commands.sendKeys(paneId, [k]);
    setFb((m) => ({ ...m, [k]: { tag, status: 'pending' } }));
    void sent.ack.then((e) => {
      const ok = e.status === 'ok';
      setFb((m) => (m[k]?.tag === tag
        ? { ...m, [k]: { tag, status: ok ? 'ok' : 'failed', error: ok ? undefined : describeAckError(e) } }
        : m));
      window.setTimeout(() => clear(k, tag), ok ? OK_MS : FAILED_MS);
    });
  };

  return (
    <div className="ctl-keys" role="toolbar" aria-label="Quick keys">
      {QUICK_KEYS.map((q) => {
        const f = fb[q.key];
        const cls = ['ctl-key'];
        if (q.danger) cls.push('ctl-key--danger');
        if (q.answer && needsInput) cls.push('ctl-key--answer');
        if (f) cls.push(`ctl-key--${f.status}`);
        return (
          <button
            key={q.key}
            type="button"
            className={cls.join(' ')}
            data-key={q.key}
            aria-label={q.name}
            title={f?.status === 'failed' ? f.error : `Send ${q.name}`}
            aria-busy={f?.status === 'pending' ? true : undefined}
            aria-disabled={held || undefined}
            disabled={!enabled}
            onPointerDown={keepFocus}
            onMouseDown={keepFocus}
            onClick={() => press(q.key)}
          >
            {q.label}
          </button>
        );
      })}
    </div>
  );
}
