/** Check the current composer at dispatch time, including shared-room enqueue. */
export function hasPendingReference(editor?: HTMLElement | null): boolean {
  const host = editor?.closest('[data-h5-mention-host]');
  const reference = host?.querySelector<HTMLElement>(':scope > .pulse-h5-reference');
  return !!reference && reference.dataset.state !== 'ready';
}
