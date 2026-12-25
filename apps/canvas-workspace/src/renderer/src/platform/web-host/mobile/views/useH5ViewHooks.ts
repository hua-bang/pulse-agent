import { useEffect, useState } from 'react';
import { isEnglishUi } from '../h5Copy';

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
 * Shared modal/sheet lifecycle for H5 React overlays: Escape-key dismissal
 * and background scroll lock (`data-pulse-h5-modal="true"`).
 */
export function useH5ModalLifecycle(open: boolean, onClose: () => void): void {
  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    document.documentElement.dataset.pulseH5Modal = 'true';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      delete document.documentElement.dataset.pulseH5Modal;
    };
  }, [open, onClose]);
}
