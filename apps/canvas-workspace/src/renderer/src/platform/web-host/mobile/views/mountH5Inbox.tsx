import { createRoot, type Root } from 'react-dom/client';
import './h5Inbox.css';
import { H5InboxView, type H5InboxProps } from './H5InboxView';

export type H5InboxState = Omit<H5InboxProps, 'refreshTick'>;

export interface H5InboxController {
  update: (patch: Partial<H5InboxState>) => void;
  refreshSessions: () => void;
  destroy: () => void;
}

/**
 * Mounts the Web-only React H5 Inbox surface inside the mobile shell host.
 * Kept lazy/Web-only so Electron desktop builds pay zero extra bytes.
 */
export function mountH5Inbox(host: HTMLElement, initial: H5InboxState): H5InboxController {
  const container = document.createElement('div');
  container.className = 'pulse-h5-inbox-root';
  host.appendChild(container);

  let state: H5InboxState = { ...initial };
  let refreshTick = 0;
  let root: Root | null = createRoot(container);

  const render = () => {
    root?.render(<H5InboxView {...state} refreshTick={refreshTick} />);
  };

  render();

  return {
    update(patch) {
      state = { ...state, ...patch };
      render();
    },
    refreshSessions() {
      refreshTick += 1;
      render();
    },
    destroy() {
      const target = root;
      root = null;
      target?.unmount();
      container.remove();
    },
  };
}
