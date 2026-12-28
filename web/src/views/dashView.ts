// Which dashboard the user last picked: the card list or the tmux layout (Round 3). The layout is the
// default until they pick the cards.
import { useCallback, useState } from 'react';

export type DashView = 'cards' | 'layout';

const KEY = 'ct.dashView';

function load(): DashView {
  try {
    return localStorage.getItem(KEY) === 'cards' ? 'cards' : 'layout';
  } catch {
    return 'layout'; // storage blocked (private mode, sandboxed frame)
  }
}

export function useDashView(): [DashView, (v: DashView) => void] {
  const [view, setView] = useState<DashView>(load);
  const set = useCallback((v: DashView) => {
    setView(v);
    try {
      localStorage.setItem(KEY, v);
    } catch {
      // The choice still holds for this page load.
    }
  }, []);
  return [view, set];
}
