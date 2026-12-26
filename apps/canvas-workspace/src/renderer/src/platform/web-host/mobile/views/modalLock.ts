let modalLockCount = 0;
const escapeStack: Array<() => void> = [];
let keydownBound = false;

function handleGlobalKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || escapeStack.length === 0) return;
  const top = escapeStack[escapeStack.length - 1];
  event.preventDefault();
  event.stopPropagation();
  top();
}

function syncLockAttribute(): void {
  if (typeof document === 'undefined') return;
  if (modalLockCount > 0) {
    document.documentElement.dataset.pulseH5Modal = 'true';
  } else {
    delete document.documentElement.dataset.pulseH5Modal;
  }
}

/**
 * Ref-counted background scroll lock shared by all H5 modals, drawers, and sheets
 * so closing a nested overlay never unlocks a parent overlay beneath it.
 */
export function acquireH5ModalLock(): () => void {
  modalLockCount += 1;
  syncLockAttribute();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    modalLockCount = Math.max(0, modalLockCount - 1);
    syncLockAttribute();
  };
}

/**
 * LIFO Escape-key handler stack so pressing Escape closes only the top-most
 * H5 overlay instead of dismissing parent and child modals simultaneously.
 */
export function registerH5EscapeHandler(onClose: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  escapeStack.push(onClose);
  if (!keydownBound) {
    keydownBound = true;
    window.addEventListener('keydown', handleGlobalKeyDown);
  }
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const idx = escapeStack.lastIndexOf(onClose);
    if (idx !== -1) escapeStack.splice(idx, 1);
    if (escapeStack.length === 0 && keydownBound) {
      keydownBound = false;
      window.removeEventListener('keydown', handleGlobalKeyDown);
    }
  };
}
