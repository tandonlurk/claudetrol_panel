import type { JSX } from 'react';
import { SETTABLE_MODES } from '@claudetrol/shared';
import type { ClaudeMode, PaneInfo, SettableMode } from '@claudetrol/shared';
import { commands, useLatestAck } from '../data';
import { labelFor } from '../lib/panes';
import { sendGuard } from './guards';
import { buzz, keepFocus, useRerenderAt } from './util';

const OK_FLASH_MS = 1500;
/** After a settled setMode, prefer ack.mode until the pane list has caught up. */
const FOLLOW_ACK_MS = 3000;
const FAILED_MS = 5000;

const MODE_NAME: Record<ClaudeMode, string> = {
  default: 'Default',
  acceptEdits: 'Accept edits',
  plan: 'Plan',
  auto: 'Auto',
  bypassPermissions: 'Bypass permissions',
  unknown: 'unknown',
};
const SEG_LABEL: Record<SettableMode, string> = {
  default: 'Default', acceptEdits: 'Accept', plan: 'Plan', auto: 'Auto',
};

interface ModeControlProps { pane: PaneInfo; enabled: boolean }

export function ModeControl({ pane, enabled }: ModeControlProps): JSX.Element {
  const ack = useLatestAck(pane.id, 'setMode');
  const paneMode: ClaudeMode = pane.claude?.mode ?? 'unknown';
  const now = Date.now();

  const pending = ack?.status === 'pending' ? ack : undefined;
  const settledAt = ack && !pending ? (ack.settledAt ?? ack.sentAt) : undefined;
  const age = settledAt === undefined ? Infinity : now - settledAt;
  const okFlash = ack?.status === 'ok' && age < OK_FLASH_MS ? ack : undefined;
  const failed = ack?.status === 'failed' && age < FAILED_MS ? ack : undefined;
  const selected: ClaudeMode = (!pending && ack?.mode && age < FOLLOW_ACK_MS) ? ack.mode : paneMode;
  useRerenderAt(settledAt === undefined ? undefined
    : [OK_FLASH_MS, FOLLOW_ACK_MS, FAILED_MS].map((d) => settledAt + d).find((t) => t > now));

  const choose = (m: SettableMode) => {
    // F22: the composer below may have just moved this row under the finger (QuickKeys does the same).
    if (!enabled || pending || m === selected || sendGuard.heldUntil(pane.id) > Date.now()) return;
    buzz(8);
    commands.setMode(pane.id, m);
  };

  const extra = selected === 'bypassPermissions' ? { text: 'bypass', cls: 'ctl-mode-extra--bypass' }
    : selected === 'unknown' ? { text: '?', cls: 'ctl-mode-extra--unknown' }
    : undefined;

  return (
    <div className="ctl-mode">
      <div className="ctl-mode-row">
        <div className="ctl-seg" role="radiogroup" aria-label="Permission mode" aria-busy={pending ? true : undefined}>
          {SETTABLE_MODES.map((m) => {
            const isTarget = pending?.requestedMode === m;
            const checked = selected === m;
            const cls = ['ctl-seg-btn'];
            if (isTarget) cls.push('ctl-seg-btn--pending');
            if (failed?.requestedMode === m) cls.push('ctl-seg-btn--failed');
            const showCheck = checked && okFlash && (okFlash.requestedMode ?? m) === m;
            return (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={checked}
                aria-label={MODE_NAME[m]}
                data-mode={m}
                className={cls.join(' ')}
                disabled={!enabled || !!pending}
                onPointerDown={keepFocus}
                onMouseDown={keepFocus}
                onClick={() => choose(m)}
              >
                <span>{SEG_LABEL[m]}</span>
                {isTarget && <span className="ctl-spinner ctl-spinner--sm" aria-hidden="true" />}
                {showCheck && <span className="ctl-seg-check" aria-hidden="true">✓</span>}
              </button>
            );
          })}
        </div>
        {extra && (
          <span className={`ctl-mode-extra ${extra.cls}`} title={`Mode: ${labelFor(MODE_NAME, selected, 'unknown')}`}>
            {extra.text}
          </span>
        )}
      </div>
      {failed && (
        <p className="ctl-mode-msg" role="alert">
          Couldn't switch to {failed.requestedMode ? MODE_NAME[failed.requestedMode] : 'that mode'} — still{' '}
          {labelFor(MODE_NAME, failed.mode ?? paneMode, 'unknown')}
          {failed.error && <span className="ctl-mode-msg-detail"> ({failed.error})</span>}
        </p>
      )}
      {pending?.requestedMode && (
        <span className="ctl-sr-only" role="status">Switching to {MODE_NAME[pending.requestedMode]}…</span>
      )}
    </div>
  );
}
