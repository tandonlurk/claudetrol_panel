// Follow one touch gesture with native listeners on its start target.
//
// Touch events keep targeting the element the finger first landed on. The terminal rewrites line
// HTML at up to 5 Hz, so that element (an ansi_up <span>) is often removed mid-gesture; after that
// its touchmove/touchend no longer bubble to React's root listener, and a gesture tracked with
// onTouchMove/onTouchEnd would never end. Listeners on the target itself still fire.

export interface TouchFollow {
  move?: (e: TouchEvent) => void;
  /** touchend or touchcancel (`cancelled`). Called once; listeners are removed first. */
  end: (e: TouchEvent, cancelled: boolean) => void;
}

export function followTouch(target: EventTarget | null, f: TouchFollow): void {
  if (!target) return;
  const move = (e: Event) => f.move?.(e as TouchEvent);
  const onEnd = (e: Event) => {
    cleanup();
    f.end(e as TouchEvent, false);
  };
  const onCancel = (e: Event) => {
    cleanup();
    f.end(e as TouchEvent, true);
  };
  const cleanup = () => {
    target.removeEventListener('touchmove', move);
    target.removeEventListener('touchend', onEnd);
    target.removeEventListener('touchcancel', onCancel);
  };
  target.addEventListener('touchmove', move, { passive: true });
  target.addEventListener('touchend', onEnd);
  target.addEventListener('touchcancel', onCancel);
}
