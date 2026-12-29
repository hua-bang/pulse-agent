/**
 * Attach non-passive window touch and Safari gesture listeners only while the
 * Canvas tab is active. Detaching them on Chat/Cards tabs lets mobile browsers
 * run native compositor-thread scrolling without blocking on JS touch handlers.
 */
export interface TouchBridgeListenerHandlers {
  isInactive: () => boolean;
  onTouchStart: (event: TouchEvent) => void;
  onTouchMove: (event: TouchEvent) => void;
  onTouchEnd: (event: TouchEvent) => void;
  onGesture: (event: Event) => void;
  onDetach: () => void;
}

export function bindTabScopedTouchListeners(handlers: TouchBridgeListenerHandlers): () => void {
  let attached = false;

  const attach = () => {
    if (attached) return;
    attached = true;
    window.addEventListener('touchstart', handlers.onTouchStart, { passive: false });
    window.addEventListener('touchmove', handlers.onTouchMove, { passive: false });
    window.addEventListener('touchend', handlers.onTouchEnd, { passive: true });
    window.addEventListener('touchcancel', handlers.onTouchEnd, { passive: true });
    window.addEventListener('gesturestart', handlers.onGesture, { passive: false });
    window.addEventListener('gesturechange', handlers.onGesture, { passive: false });
    window.addEventListener('gestureend', handlers.onGesture, { passive: false });
  };

  const detach = () => {
    if (!attached) return;
    attached = false;
    handlers.onDetach();
    window.removeEventListener('touchstart', handlers.onTouchStart);
    window.removeEventListener('touchmove', handlers.onTouchMove);
    window.removeEventListener('touchend', handlers.onTouchEnd);
    window.removeEventListener('touchcancel', handlers.onTouchEnd);
    window.removeEventListener('gesturestart', handlers.onGesture);
    window.removeEventListener('gesturechange', handlers.onGesture);
    window.removeEventListener('gestureend', handlers.onGesture);
  };

  const sync = () => {
    if (handlers.isInactive()) detach();
    else attach();
  };

  sync();
  const tabObserver = typeof MutationObserver !== 'undefined'
    ? new MutationObserver(sync)
    : null;
  tabObserver?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-pulse-h5-tab'],
  });

  return () => {
    tabObserver?.disconnect();
    detach();
  };
}
