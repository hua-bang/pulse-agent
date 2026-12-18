// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { useChatPageNewSession } from '../useChatPageNewSession';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('useChatPageNewSession', () => {
  it('starts the primary New chat as an unassigned draft even from a workspace', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const handleNewSession = vi.fn(async () => ({ ok: true }));
    const onCreateNewSessionInScope = vi.fn(async () => ({
      ok: true as const,
      activeSessionId: 'global-draft',
    }));

    const Harness = () => {
      const newSession = useChatPageNewSession({
        agentScope: { kind: 'workspace', workspaceId: 'workspace-a' },
        sessionStoreId: 'workspace-a',
        sessionLoading: false,
        busyElsewhere: false,
        pendingSessionId: null,
        focusInput: vi.fn(),
        clearInput: vi.fn(),
        handleNewSession,
        onCreateNewSessionInScope,
      });
      return (
        <button type="button" onClick={(event) => newSession.handleNewSessionFromRail(event.currentTarget)}>
          New chat
        </button>
      );
    };

    await act(async () => root.render(<Harness />));
    await act(async () => {
      host.querySelector('button')?.click();
      await Promise.resolve();
    });

    expect(onCreateNewSessionInScope).toHaveBeenCalledWith({ kind: 'global' });
    expect(handleNewSession).not.toHaveBeenCalled();

    act(() => root.unmount());
    host.remove();
  });

  it.each([
    [true, 320, 'topbar', true],
    [true, 390, 'rail', false],
    [true, 1280, 'topbar', false],
    [false, 390, 'topbar', false],
    [true, 390, 'workspace', true],
  ] as const)('web=%s width=%i %s creates in workspace=%s', async (web, width, entry, sameScope) => {
    vi.stubGlobal('__PULSE_WEB_HOST__', web);
    vi.stubGlobal('innerWidth', width);
    document.documentElement.dataset.pulseH5Tab = 'chat';
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const handleNewSession = vi.fn(async () => ({ ok: true }));
    const onCreateNewSessionInScope = vi.fn(async () => ({
      ok: true as const,
      activeSessionId: 'workspace-b',
    }));

    const Harness = () => {
      const newSession = useChatPageNewSession({
        agentScope: { kind: 'workspace', workspaceId: 'workspace-a' },
        sessionStoreId: 'workspace-a',
        sessionLoading: false,
        busyElsewhere: false,
        pendingSessionId: null,
        focusInput: vi.fn(),
        clearInput: vi.fn(),
        handleNewSession,
        onCreateNewSessionInScope,
      });
      return (
        <button type="button" onClick={(event) => {
          if (entry === 'topbar') newSession.handleNewSessionFromTopbar();
          if (entry === 'rail') newSession.handleNewSessionFromRail(event.currentTarget);
          if (entry === 'workspace') newSession.handleNewSessionInWorkspace('workspace-a', event.currentTarget);
        }}>
          New chat in workspace
        </button>
      );
    };

    await act(async () => root.render(<Harness />));
    await act(async () => {
      host.querySelector('button')?.click();
      await Promise.resolve();
    });

    vi.unstubAllGlobals();
    delete document.documentElement.dataset.pulseH5Tab;
    expect(handleNewSession).toHaveBeenCalledTimes(sameScope ? 1 : 0);
    expect(onCreateNewSessionInScope).toHaveBeenCalledTimes(sameScope ? 0 : 1);
    if (!sameScope) expect(onCreateNewSessionInScope).toHaveBeenCalledWith({ kind: 'global' });

    act(() => root.unmount());
    host.remove();
  });
});
