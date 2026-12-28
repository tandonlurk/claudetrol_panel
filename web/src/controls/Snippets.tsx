import type { JSX } from 'react';
import type { PaneId } from '@claudetrol/shared';
import { commands } from '../data';
import { sendGuard } from './guards';
import { insertIntoComposer } from './insert';
import { buzz, keepFocus } from './util';

type Snippet = { label: string; name: string; text: string } | { label: string; name: string; tab: true };

/** Characters and commands that are slow to reach on a phone keyboard. They fill the composer; nothing runs until Send. */
const SNIPPETS: readonly Snippet[] = [
  { label: 'Tab', name: 'Tab (complete)', tab: true },
  { label: '~', name: 'Tilde', text: '~' },
  { label: '/', name: 'Slash', text: '/' },
  { label: '\\', name: 'Backslash', text: '\\' },
  { label: '|', name: 'Pipe', text: '|' },
  { label: '-', name: 'Dash', text: '-' },
  { label: '_', name: 'Underscore', text: '_' },
  { label: 'cd', name: 'cd', text: 'cd ' },
  { label: 'cd ..', name: 'cd ..', text: 'cd ..' },
  { label: 'cd ~', name: 'cd ~', text: 'cd ~' },
  { label: 'ls', name: 'ls', text: 'ls ' },
  { label: '&&', name: 'And', text: ' && ' },
  { label: '>', name: 'Redirect', text: ' > ' },
  { label: '~/', name: 'Home directory', text: '~/' },
  { label: '../', name: 'Parent directory', text: '../' },
];

interface SnippetsProps { paneId: PaneId; enabled: boolean }

export function Snippets({ paneId, enabled }: SnippetsProps): JSX.Element {
  const press = (s: Snippet) => {
    if (!enabled) return;
    buzz(8);
    if ('tab' in s) {
      // Like a quick key, this acts at once, so it respects the hold after a composer resize (F22).
      if (sendGuard.heldUntil(paneId) > Date.now()) return;
      commands.sendKeys(paneId, ['Tab']);
    } else {
      insertIntoComposer(paneId, s.text);
    }
  };
  return (
    <div className="ctl-keys ctl-snips" role="toolbar" aria-label="Typing shortcuts">
      {SNIPPETS.map((s) => (
        <button
          key={s.label}
          type="button"
          className="ctl-key ctl-snip"
          aria-label={s.name}
          title={'tab' in s ? 'Send Tab' : `Insert ${s.name}`}
          disabled={!enabled}
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={() => press(s)}
        >
          {s.label}
        </button>
      ))}
    </div>
  );
}
