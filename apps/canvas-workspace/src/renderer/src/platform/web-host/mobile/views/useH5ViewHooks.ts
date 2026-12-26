import { useEffect, useRef, useState } from 'react';
import { isEnglishUi } from '../h5Copy';
import { acquireH5ModalLock, registerH5EscapeHandler } from './modalLock';

/**
 * Reactively tracks `<html lang>` so H5 React views re-render when the user
 * switches UI language without reloading the page.
 */
export function useH5EnglishUi(): boolean {
  const [en, setEn] = useState(() => isEnglishUi());

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const sync = () => setEn(isEnglishUi());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
    return () => observer.disconnect();
  }, []);

  return en;
}

/**
 * Shared modal/sheet lifecycle for H5 React overlays: LIFO Escape-key dismissal,
 * ref-counted background scroll lock (`data-pulse-h5-modal="true"`), and focus restore.
 */
export function useH5ModalLifecycle(open: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const releaseLock = acquireH5ModalLock();
    const unregisterEscape = registerH5EscapeHandler(() => onCloseRef.current());
    return () => {
      unregisterEscape();
      releaseLock();
      if (previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [open]);
}
