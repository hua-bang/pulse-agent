const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

function isTextEditableElement(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly;
  if (el instanceof HTMLInputElement) {
    return (
      !el.disabled && !el.readOnly && !NON_TEXT_INPUT_TYPES.has((el.type || 'text').toLowerCase())
    );
  }
  return Boolean(el.closest('[contenteditable="true"], [contenteditable=""]'));
}

/** Sync CSS visualViewport variables and keyboard-open dataset on mobile. */
export function bindMobileViewport(): () => void {
  const vv = window.visualViewport;
  let blurTimer: number | null = null;
  let wasShrunk = false;
  const currentHeight = () =>
    Math.max(window.innerHeight, document.documentElement.clientHeight, vv?.height ?? 0);
  let maxLayoutHeight = currentHeight();
  let lastInnerWidth = window.innerWidth;

  const isViewportShrunk = () => {
    if (!vv) return false;
    return (
      window.innerHeight - vv.height > 120 ||
      document.documentElement.clientHeight - vv.height > 120 ||
      maxLayoutHeight - vv.height > 120
    );
  };

  const setKeyboard = (open: boolean) => {
    if (open) {
      if (document.documentElement.dataset.pulseH5Keyboard !== 'true') {
        document.documentElement.dataset.pulseH5Keyboard = 'true';
      }
    } else if ('pulseH5Keyboard' in document.documentElement.dataset) {
      delete document.documentElement.dataset.pulseH5Keyboard;
    }
  };

  let lastVvHeight = '';
  let lastVvOffsetTop = '';

  const isMobileViewport = () => {
    if (window.innerWidth <= 768) return true;
    return (
      Math.min(window.innerWidth, window.innerHeight) <= 768 &&
      Boolean(window.matchMedia?.('(pointer: coarse)').matches)
    );
  };

  const sync = () => {
    if (Math.abs(window.innerWidth - lastInnerWidth) > 40) {
      lastInnerWidth = window.innerWidth;
      maxLayoutHeight = currentHeight();
    } else if (!isTextEditableElement(document.activeElement)) {
      maxLayoutHeight = Math.max(maxLayoutHeight, currentHeight());
    }
    if (!isMobileViewport()) {
      setKeyboard(false);
      if (lastVvHeight) {
        lastVvHeight = '';
        document.documentElement.style.removeProperty('--h5-vv-height');
      }
      if (lastVvOffsetTop) {
        lastVvOffsetTop = '';
        document.documentElement.style.removeProperty('--h5-vv-offset-top');
      }
      return;
    }
    if (vv) {
      const nextH = `${Math.round(vv.height)}px`;
      const nextTop = `${Math.max(0, Math.round(vv.offsetTop))}px`;
      if (nextH !== lastVvHeight) {
        lastVvHeight = nextH;
        document.documentElement.style.setProperty('--h5-vv-height', nextH);
      }
      if (nextTop !== lastVvOffsetTop) {
        lastVvOffsetTop = nextTop;
        document.documentElement.style.setProperty('--h5-vv-offset-top', nextTop);
      }
      const shrunk = isViewportShrunk();
      if (
        wasShrunk &&
        !shrunk &&
        !document.hidden &&
        isTextEditableElement(document.activeElement)
      ) {
        (document.activeElement as HTMLElement).blur?.();
      }
      wasShrunk = shrunk;
      setKeyboard(shrunk);
      return;
    }
    setKeyboard(isTextEditableElement(document.activeElement));
  };

  // Only fall back to focusin/focusout when visualViewport is unavailable; otherwise
  // let visualViewport.resize drive keyboard state cleanly without 2-stage bounce.
  const onFocusIn = (event: FocusEvent) => {
    if (vv || window.innerWidth > 768) return;
    if (blurTimer !== null) {
      window.clearTimeout(blurTimer);
      blurTimer = null;
    }
    const target = event.target instanceof Element ? event.target : document.activeElement;
    if (isTextEditableElement(target)) setKeyboard(true);
  };

  const onFocusOut = () => {
    // Returning focus from the drawer must not overwrite a newer viewport update.
    if (vv) return;
    if (blurTimer !== null) window.clearTimeout(blurTimer);
    blurTimer = window.setTimeout(() => {
      blurTimer = null;
      sync();
    }, 120);
  };

  let rafId = 0;
  const scheduleSync = () => {
    if (rafId) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      sync();
    });
  };

  vv?.addEventListener('resize', sync);
  vv?.addEventListener('scroll', scheduleSync);
  window.addEventListener('resize', sync);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('focusout', onFocusOut, true);
  sync();

  return () => {
    if (blurTimer !== null) window.clearTimeout(blurTimer);
    if (rafId) window.cancelAnimationFrame(rafId);
    vv?.removeEventListener('resize', sync);
    vv?.removeEventListener('scroll', scheduleSync);
    window.removeEventListener('resize', sync);
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('focusout', onFocusOut, true);
    setKeyboard(false);
  };
}
