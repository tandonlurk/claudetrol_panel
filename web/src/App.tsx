import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { PaneId } from '@claudetrol/shared';
import { ConnectionBanner, useAttention } from './controls';
import { IncomingPrompt } from './views/files/IncomingPrompt';
import { FilesView } from './views/files/FilesView';
import { DevicesView } from './views/devices/DevicesView';
import { HostNotice } from './views/HostNotice';
import { commands, usePanes } from './data';
import { useAdoptDecor } from './lib/decor';
import { sameIds } from './lib/panes';
import { ackReady, useReadyPanes, watchReady } from './lib/ready';
import { Dashboard } from './views/Dashboard';
import { FocusView } from './views/FocusView';
import { useTileCount, useTileIds } from './views/layout';
import { useRoute } from './views/nav';
import './App.css';

const NONE: PaneId[] = [];

export default function App(): JSX.Element {
  useAttention();
  // Here rather than in party mode, so a turn that ends while another view is open still counts.
  useEffect(watchReady, []);
  const route = useRoute();
  const panes = usePanes();
  useAdoptDecor(panes);
  const tileCount = useTileCount();
  const focusId = route.view === 'pane' ? route.id : undefined;
  // Panes displayed in the focus view: the focused one, plus neighbours on wide screens.
  const tileIds = useTileIds(panes, focusId, tileCount);

  // Cards on screen in the dashboard (reported by its IntersectionObserver).
  const [visible, setVisible] = useState<PaneId[]>(NONE);
  const onVisibleChange = useCallback((ids: PaneId[]) => {
    setVisible((prev) => (sameIds(prev, ids) ? prev : ids));
  }, []);

  // The only subscribe call in the app. Dashboard: previews of visible cards. Focus view: every
  // displayed tile live. Each call replaces the previous one; the store dedupes repeats.
  const live = route.view === 'pane' ? tileIds : NONE;
  const preview = route.view === 'dashboard' ? visible : NONE;
  useEffect(() => {
    commands.subscribe(live, preview);
  }, [live, preview]);

  // A pane on screen has been looked at, also one that becomes ready while you watch it.
  const ready = useReadyPanes();
  useEffect(() => {
    for (const id of live) if (ready.has(id)) ackReady(id);
  }, [live, ready]);

  // The banner pads itself for the top safe area; while it's in flow the views must not do it too.
  const rootRef = useRef<HTMLDivElement>(null);
  const bannerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const banner = bannerRef.current;
    if (!root || !banner) return;
    const update = () => root.toggleAttribute('data-banner', banner.offsetHeight > 0);
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(banner);
    return () => ro.disconnect();
  }, []);

  return (
    <div className="view-root" ref={rootRef}>
      <div className="view-banner" ref={bannerRef}>
        <ConnectionBanner />
        <HostNotice />
        <IncomingPrompt />
      </div>
      <main className="view-main">
        {route.view === 'pane' ? (
          <FocusView activeId={route.id} tileIds={tileIds} />
        ) : route.view === 'files' ? (
          <FilesView host={route.host} path={route.path} />
        ) : route.view === 'devices' ? (
          <DevicesView />
        ) : (
          <Dashboard onVisibleChange={onVisibleChange} />
        )}
      </main>
    </div>
  );
}
