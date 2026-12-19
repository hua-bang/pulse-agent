// @vitest-environment happy-dom
import { act, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { H5_EXIT_GLOBAL_CHAT_EVENT, H5_OPEN_SESSION_EVENT, H5_SELECT_WORKSPACE_EVENT } from '../../platform/web-host/types';
import { useH5WorkspaceEvents } from './useH5WorkspaceEvents';

describe('useH5WorkspaceEvents', () => {
  let container: HTMLDivElement;
  let root: Root;
  const origWebHost = (globalThis as Record<string, unknown>).__PULSE_WEB_HOST__;
  const origWidth = window.innerWidth;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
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
    vi.unstubAllGlobals();
    (globalThis as Record<string, unknown>).__PULSE_WEB_HOST__ = origWebHost;
    Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true });
    delete document.documentElement.dataset.pulseH5Tab;
    delete document.documentElement.dataset.pulseH5Global;
  });

  it('opens initial page chat after the React commit and cancels a stale mount', async () => {
    document.documentElement.dataset.pulseH5Tab = 'chat';
    document.documentElement.dataset.pulseH5Global = 'true';
    const enter = vi.fn();
    function Harness() {
      useH5WorkspaceEvents({
        create: () => 'new',
        select: vi.fn(),
        enterChatTarget: target => flushSync(() => enter(target)),
      });
      return null;
    }

    act(() => root.render(<Harness />));
    expect(enter).not.toHaveBeenCalled();
    act(() => root.render(null));
    await Promise.resolve();
    expect(enter).not.toHaveBeenCalled();

    act(() => root.render(<Harness />));
    const detail = { workspaceId: 'ws-2', sessionId: 'release' };
    window.dispatchEvent(new CustomEvent(H5_OPEN_SESSION_EVENT, { detail }));
    await vi.dynamicImportSettled();
    expect(enter).toHaveBeenCalledOnce();
    expect(enter).toHaveBeenCalledWith(expect.objectContaining({ scopeId: 'ws-2', sessionId: 'release' }));

    act(() => root.render(null));
    enter.mockClear();
    act(() => root.render(<Harness />));
    await Promise.resolve();
    expect(enter).toHaveBeenCalledOnce();
    expect(enter).toHaveBeenCalledWith(expect.objectContaining({ scopeId: '__global_chat__' }));
  });

  it('discards lazy session loads superseded by another session, canvas or unmount', async () => {
    const enter = vi.fn();
    function Harness() {
      useH5WorkspaceEvents({ create: () => 'new', select: vi.fn(), enterChatTarget: enter });
      return null;
    }
    const open = (sessionId: string) => {
      const detail = { workspaceId: 'ws-2', sessionId };
      window.dispatchEvent(new CustomEvent(H5_OPEN_SESSION_EVENT, { detail }));
    };
    act(() => root.render(<Harness />));
    open('first');
    open('second');
    await vi.dynamicImportSettled();
    expect(enter).toHaveBeenCalledOnce();
    expect(enter).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'second' }));

    enter.mockClear();
    open('cancelled');
    window.dispatchEvent(new CustomEvent(H5_EXIT_GLOBAL_CHAT_EVENT));
    await vi.dynamicImportSettled();
    expect(enter).not.toHaveBeenCalled();

    open('unmounted');
    act(() => root.render(null));
    await vi.dynamicImportSettled();
    expect(enter).not.toHaveBeenCalled();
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
