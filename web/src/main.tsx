import './theme.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { startStore } from './data';

/**
 * Keep --app-height equal to the visual viewport, so the layout ends right above the iOS keyboard,
 * and undo the window scroll iOS applies to bring a focused field into view (the views scroll inside).
 */
function trackViewport(): void {
  const root = document.documentElement;
  const vv = window.visualViewport;
  let frame = 0;
  let last = '';
  const apply = () => {
    frame = 0;
    const px = `${vv ? vv.height : window.innerHeight}px`;
    if (px !== last) {
      last = px;
      root.style.setProperty('--app-height', px);
    }
    if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(apply);
  };
  apply();
  vv?.addEventListener('resize', schedule);
  vv?.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', schedule);
  window.addEventListener('pageshow', schedule);
  window.addEventListener('scroll', schedule, { passive: true });
  document.addEventListener('focusin', schedule);
}

async function boot(): Promise<void> {
  trackViewport();
  // Dev only: production builds drop this branch and the mock chunk, so a crafted ?mock=1 link
  // can't show fake panes and prompts on the real origin (F14).
  if (import.meta.env.DEV && new URLSearchParams(location.search).get('mock') === '1') {
    try {
      const { installMock } = await import('./mock');
      installMock();
    } catch (err) {
      console.error('[claudetrol] could not load the mock', err);
    }
  }
  startStore();
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void boot();
