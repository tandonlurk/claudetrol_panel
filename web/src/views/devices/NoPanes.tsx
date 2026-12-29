import type { JSX } from 'react';
import './devices.css';

/** What to do when tmux has nothing to show. */
export function NoPanes(): JSX.Element {
  return (
    <div className="dv-nopanes">
      <p className="dv-nopanes-title">Nothing is running in tmux yet</p>
      <p>In a terminal on your Mac, run <code>tmux new -s work</code> and start <code>claude</code> in it. It shows up here on its own.</p>
    </div>
  );
}
