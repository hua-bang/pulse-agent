// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { H5_EXIT_GLOBAL_CHAT_EVENT, H5_SELECT_WORKSPACE_EVENT } from '../../platform/web-host/types';
import { useH5WorkspaceEvents } from './useH5WorkspaceEvents';

describe('useH5WorkspaceEvents', () => {
  let container: HTMLDivElement;
  let root: Root;
  const origWebHost = (globalThis as Record<string, unknown>).__PULSE_WEB_HOST__;
  const origWidth = window.innerWidth;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).__PULSE_WEB_HOST__ = true;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    delete document.documentElement.dataset.pulseH5Tab;
    delete document.documentElement.dataset.pulseH5Global;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    (globalThis as Record<string, unknown>).__PULSE_WEB_HOST__ = origWebHost;
    Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true });
    delete document.documentElement.dataset.pulseH5Tab;
    delete document.documentElement.dataset.pulseH5Global;
  });

  it('confirms only a workspace that React actually activated', () => {
    function Harness() {
      const [activeWorkspaceId, select] = useState('ws-1');
      useH5WorkspaceEvents({
        activeWorkspaceId, create: () => 'new',
        select: (id) => { if (id === 'ws-2') select(id); },
      });
      return <div>{activeWorkspaceId}</div>;
    }
    act(() => root.render(<Harness />));
    for (const id of ['ws-2', 'denied']) {
      const detail = { id, confirmed: false };
      act(() => { window.dispatchEvent(new CustomEvent(H5_SELECT_WORKSPACE_EVENT, { detail })); });
      expect(detail.confirmed).toBe(id === 'ws-2');
      expect(container.textContent).toBe('ws-2');
    }
  });

  it('opens dock chat on H5 workspace chat mount, exit-global keepDockOpen, and workspace switch', () => {
    const openDockChat = vi.fn();
    const collapseDock = vi.fn();
    const exitGlobalChat = vi.fn();
    const enterChatTarget = vi.fn();

    function Harness({ activeWorkspaceId }: { activeWorkspaceId: string }) {
      useH5WorkspaceEvents({
        create: () => 'new',
        select: () => {},
        openDockChat,
        collapseDock,
        exitGlobalChat,
        enterChatTarget,
        activeWorkspaceId,
      });
      return null;
    }

    document.documentElement.dataset.pulseH5Tab = 'chat';

    act(() => {
      root.render(<Harness activeWorkspaceId="ws-1" />);
    });

    // Mount on H5 workspace chat opens dock chat (not global chat)
    expect(openDockChat).toHaveBeenCalled();
    expect(enterChatTarget).not.toHaveBeenCalled();

    openDockChat.mockClear();

    // Switching workspaces while on H5 workspace chat re-asserts dock chat (beats persisted terminal tab)
    act(() => {
      root.render(<Harness activeWorkspaceId="ws-2" />);
    });
    expect(openDockChat).toHaveBeenCalledTimes(1);

    openDockChat.mockClear();

    // Exit global chat with keepDockOpen=true activates dock chat instead of collapsing
    act(() => {
      window.dispatchEvent(new CustomEvent(H5_EXIT_GLOBAL_CHAT_EVENT, { detail: { keepDockOpen: true } }));
    });
    expect(openDockChat).toHaveBeenCalledTimes(1);
    expect(collapseDock).not.toHaveBeenCalled();
    expect(exitGlobalChat).toHaveBeenCalled();
  });
});
