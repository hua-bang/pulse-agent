// @vitest-environment happy-dom
/**
 * Scope isolation for New chat (+) and composer drafts across the full chat
 * page and the H5 single-bar header / dock drawer.
 *
 * Real units under test: ChatPage (scope + pending-intent state machine),
 * useChatPageNewSession, useChatComposerInput (draft store), ChatPageTopbar,
 * ChatHeader, and bindChatTopbarActions. Only the session backend is faked:
 * ChatPageBody is replaced by a probe that "loads" a pending session and
 * "creates" a session in its current scope, the way the real controller's
 * useChatPagePendingSession / handleNewSession report success.
 */
import { act, createRef, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../i18n';
import type { AgentScope } from '../../../../types';
import { GLOBAL_CHAT_STORE_ID, scopeSessionStoreId } from '../../../../../../shared/agent-chat';
import { resetChatComposerDraftsForTests } from '../../composer/chatComposerDraftStore';
import { bindChatTopbarActions } from '../../../../platform/web-host/mobileChatUx';
import type { ChatPageBodyProps } from '../ChatPageBody/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WS_A = 'workspace-a';
const WORKSPACES = [{ id: WS_A, name: 'Project A' }];

const probe = vi.hoisted(() => ({
  /** When false, a pending history pick stays pending until loadPending(). */
  autoLoad: true,
  /** storeId -> active session id, i.e. what the backend reports per scope. */
  activeByStore: {} as Record<string, string>,
  createdInStores: [] as string[],
  latest: null as null | {
    props: ChatPageBodyProps;
    input: string;
    sessionId: string | undefined;
    replaceInput: (text: string) => void;
    loadPending: () => void;
  },
}));

vi.mock('../ChatPageBody', async () => {
  const React = await import('react');
  const { useChatPageNewSession } = await import('../ChatPageBody/hooks/useChatPageNewSession');
  const { useChatComposerInput } = await import('../ChatComposer/useChatComposerInput');
  const { ChatPageTopbar } = await import('../ChatPageBody/ChatPageNavigationChrome');
  const { scopeSessionStoreId: storeIdOf } = await import('../../../../../../shared/agent-chat');

  const ChatPageBody = (props: ChatPageBodyProps) => {
    const storeId = storeIdOf(props.agentScope);
    const [, rerender] = React.useState(0);
    const sessionId = probe.activeByStore[storeId];
    const sessionLoading = props.pendingSessionId !== null;

    const loadPending = React.useCallback(() => {
      if (!props.pendingSessionId || props.pendingSessionIntentId === null) return;
      probe.activeByStore[storeId] = props.pendingSessionId;
      props.onSessionConsumed(props.pendingSessionIntentId, true);
      rerender(n => n + 1);
    }, [props, storeId]);

    React.useEffect(() => {
      if (probe.autoLoad) loadPending();
    }, [loadPending]);

    const composer = useChatComposerInput({
      agentScope: props.agentScope,
      sessionId,
      onSubmit: async () => true,
    });

    // Mirrors the real handleNewSession: creates in the body's CURRENT scope.
    const handleNewSession = React.useCallback(async () => {
      probe.createdInStores.push(storeId);
      probe.activeByStore[storeId] = `${storeId}-new-${probe.createdInStores.length}`;
      rerender(n => n + 1);
      return { ok: true };
    }, [storeId]);

    const newSession = useChatPageNewSession({
      agentScope: props.agentScope,
      sessionStoreId: storeId,
      sessionLoading,
      busyElsewhere: false,
      pendingSessionId: props.pendingSessionId,
      focusInput: composer.focusInput,
      handleNewSession,
      onClearBackStack: props.onClearBackStack,
      onCreateNewSessionInScope: props.onCreateNewSessionInScope,
      onNewSessionCreated: props.onNewSessionCreated,
    });

    probe.latest = {
      props,
      input: composer.input,
      sessionId,
      replaceInput: composer.replaceInput,
      loadPending,
    };

    const scope = props.agentScope;
    const workspaceLabel = scope.kind === 'workspace'
      ? props.allWorkspaces.find(w => w.id === scope.workspaceId)?.name
      : undefined;

    return React.createElement('div', { 'data-page-scope': storeId },
      React.createElement(ChatPageTopbar, {
        mobileStoreId: sessionLoading ? undefined : storeId,
        mobileTitleSource: `title of ${sessionId ?? 'none'}`,
        workspaceLabel,
        railCollapsed: true,
        onToggleRail: () => {},
        anchors: [],
        onJumpAnchor: () => {},
        onNewSession: newSession.handleNewSessionFromTopbar,
        newSessionDisabled: false,
        dockTabsVisible: false,
        onToggleDockTabs: () => {},
      }),
      React.createElement('button', {
        type: 'button',
        'data-rail-new': true,
        onClick: (event: { currentTarget: Element }) => newSession.handleNewSessionFromRail(event.currentTarget),
      }, 'rail new'),
      React.createElement('button', {
        type: 'button',
        'data-workspace-new': true,
        onClick: (event: { currentTarget: Element }) => {
          if (scope.kind === 'workspace') newSession.handleNewSessionInWorkspace(scope.workspaceId, event.currentTarget);
        },
      }, 'new in this workspace'),
      React.createElement('div', { ref: composer.editableRef, contentEditable: true, 'data-composer': true }),
    );
  };
  return { ChatPageBody };
});

import { ChatPage } from '../ChatPage';
import { ChatHeader } from '../ChatPanel/ChatHeader';

let root: Root | null = null;
let host: HTMLDivElement | null = null;
const newSessionIpc = vi.fn();

function setViewport(kind: 'h5' | 'desktop') {
  vi.stubGlobal('__PULSE_WEB_HOST__', kind === 'h5');
  vi.stubGlobal('innerWidth', kind === 'h5' ? 390 : 1280);
  document.documentElement.dataset.pulseH5Tab = 'chat';
}

beforeEach(() => {
  probe.autoLoad = true;
  probe.activeByStore = { [GLOBAL_CHAT_STORE_ID]: 'g-1', [WS_A]: 'a-latest' };
  probe.createdInStores = [];
  probe.latest = null;
  newSessionIpc.mockReset();
  newSessionIpc.mockImplementation(async ({ scope }: { scope: AgentScope }) => {
    const storeId = scopeSessionStoreId(scope);
    const id = `${storeId}-ipc-new`;
    return { ok: true, activeSessionId: id };
  });
  Object.defineProperty(window, 'canvasWorkspace', {
    configurable: true,
    value: { agent: { newSession: newSessionIpc } },
  });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.pulseH5Tab;
  delete document.documentElement.dataset.pulseH5Global;
  document.body.innerHTML = '';
  resetChatComposerDraftsForTests();
});

async function renderPage(extra?: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <I18nProvider>
        <ChatPage allWorkspaces={WORKSPACES} onExit={() => {}} onOpenAppSettings={() => {}} />
        {extra}
      </I18nProvider>,
    );
  });
}

const pageScope = () => host?.querySelector<HTMLElement>('[data-page-scope]')?.dataset.pageScope;

async function openFromHistory(sessionId: string, workspaceId: string) {
  await act(async () => {
    probe.latest?.props.onSelectSession({
      sessionId,
      workspaceId,
      workspaceName: workspaceId,
      date: '2026-12-18',
      messageCount: 2,
    } as Parameters<ChatPageBodyProps['onSelectSession']>[0]);
  });
}

async function clickPagePlus() {
  await act(async () => {
    host?.querySelector<HTMLButtonElement>('.chat-page-topbar [data-chat-action="new"]')?.click();
    await Promise.resolve();
  });
}

async function type(text: string) {
  await act(async () => probe.latest?.replaceInput(text));
}

describe('full page +: scope inheritance after opening history', () => {
  it('H5: global history -> open project A session -> + creates in A', async () => {
    setViewport('h5');
    await renderPage();
    expect(pageScope()).toBe(GLOBAL_CHAT_STORE_ID);

    await openFromHistory('a-1', WS_A);
    expect(pageScope()).toBe(WS_A);
    expect(probe.latest?.sessionId).toBe('a-1');

    await clickPagePlus();

    expect(probe.createdInStores).toEqual([WS_A]);
    expect(newSessionIpc).not.toHaveBeenCalled();
    expect(pageScope()).toBe(WS_A);
    expect(probe.latest?.sessionId).toBe(`${WS_A}-new-1`);
  });

  it('H5: global session -> + stays global', async () => {
    setViewport('h5');
    await renderPage();

    await clickPagePlus();

    expect(probe.createdInStores).toEqual([GLOBAL_CHAT_STORE_ID]);
    expect(newSessionIpc).not.toHaveBeenCalled();
    expect(pageScope()).toBe(GLOBAL_CHAT_STORE_ID);
  });

  it('H5: A -> back to a global history item -> + is global again', async () => {
    setViewport('h5');
    await renderPage();
    await openFromHistory('a-1', WS_A);
    await openFromHistory('g-1', GLOBAL_CHAT_STORE_ID);
    expect(pageScope()).toBe(GLOBAL_CHAT_STORE_ID);

    await clickPagePlus();

    expect(probe.createdInStores).toEqual([GLOBAL_CHAT_STORE_ID]);
  });

  it('H5: + is ignored while the history pick is still loading (no wrong-scope create)', async () => {
    setViewport('h5');
    probe.autoLoad = false;
    await renderPage();
    await openFromHistory('a-1', WS_A);
    expect(probe.latest?.props.pendingSessionId).toBe('a-1');

    await clickPagePlus();
    expect(probe.createdInStores).toEqual([]);
    expect(newSessionIpc).not.toHaveBeenCalled();

    await act(async () => probe.latest?.loadPending());
    await clickPagePlus();
    expect(probe.createdInStores).toEqual([WS_A]);
  });

  it('desktop: topbar + keeps the "unassigned global draft" rule even inside A', async () => {
    setViewport('desktop');
    await renderPage();
    await openFromHistory('a-1', WS_A);

    await clickPagePlus();

    expect(probe.createdInStores).toEqual([]);
    expect(newSessionIpc).toHaveBeenCalledWith({ scope: { kind: 'global' } });
    expect(pageScope()).toBe(GLOBAL_CHAT_STORE_ID);
    expect(probe.latest?.sessionId).toBe(`${GLOBAL_CHAT_STORE_ID}-ipc-new`);
  });

  it('H5: rail "New chat" stays global even inside A', async () => {
    setViewport('h5');
    await renderPage();
    await openFromHistory('a-1', WS_A);

    await act(async () => {
      host?.querySelector<HTMLButtonElement>('[data-rail-new]')?.click();
      await Promise.resolve();
    });

    expect(newSessionIpc).toHaveBeenCalledWith({ scope: { kind: 'global' } });
    expect(pageScope()).toBe(GLOBAL_CHAT_STORE_ID);
  });
});

describe('composer drafts do not leak across sessions or scopes', () => {
  it('switching history items keeps each session draft separate and restores it', async () => {
    setViewport('h5');
    await renderPage();
    await type('global draft');

    await openFromHistory('a-1', WS_A);
    expect(probe.latest?.input).toBe('');
    expect(host?.querySelector('[data-composer]')?.textContent).toBe('');
    await type('A1 draft');

    await openFromHistory('a-2', WS_A);
    expect(probe.latest?.input).toBe('');

    await openFromHistory('g-1', GLOBAL_CHAT_STORE_ID);
    expect(probe.latest?.input).toBe('global draft');

    await openFromHistory('a-1', WS_A);
    expect(probe.latest?.input).toBe('A1 draft');
    expect(host?.querySelector('[data-composer]')?.textContent).toBe('A1 draft');
  });

  it('H5 + in A opens a blank composer and does not touch the global draft', async () => {
    setViewport('h5');
    await renderPage();
    await type('global draft');
    await openFromHistory('a-1', WS_A);
    await type('A1 draft');

    await clickPagePlus();
    expect(probe.latest?.sessionId).toBe(`${WS_A}-new-1`);
    expect(probe.latest?.input).toBe('');

    await openFromHistory('g-1', GLOBAL_CHAT_STORE_ID);
    expect(probe.latest?.input).toBe('global draft');
  });

  it.each(['h5', 'desktop'] as const)('%s: topbar + from A keeps the unsent draft of A1', async (viewport) => {
    setViewport(viewport);
    await renderPage();
    await openFromHistory('a-1', WS_A);
    await type('A1 draft');

    await clickPagePlus();
    // H5 inherits A; desktop keeps the "New chat is global" rule.
    expect(pageScope()).toBe(viewport === 'h5' ? WS_A : GLOBAL_CHAT_STORE_ID);
    expect(probe.latest?.input).toBe('');

    await openFromHistory('a-1', WS_A);
    expect(probe.latest?.input).toBe('A1 draft');
  });

  it.each(['h5', 'desktop'] as const)('%s: same-scope New chat in A opens blank and keeps A1', async (viewport) => {
    setViewport(viewport);
    await renderPage();
    await openFromHistory('a-1', WS_A);
    await type('A1 draft');

    await act(async () => {
      host?.querySelector<HTMLButtonElement>('[data-workspace-new]')?.click();
      await Promise.resolve();
    });
    expect(probe.createdInStores).toEqual([WS_A]);
    expect(probe.latest?.sessionId).toBe(`${WS_A}-new-1`);
    expect(probe.latest?.input).toBe('');
    expect(host?.querySelector('[data-composer]')?.textContent).toBe('');

    await openFromHistory('a-1', WS_A);
    expect(probe.latest?.input).toBe('A1 draft');
  });

  it.each(['h5', 'desktop'] as const)('%s: cross-scope New chat (rail, A -> global) opens blank and keeps A1', async (viewport) => {
    setViewport(viewport);
    await renderPage();
    await type('global draft');
    await openFromHistory('a-1', WS_A);
    await type('A1 draft');

    await act(async () => {
      host?.querySelector<HTMLButtonElement>('[data-rail-new]')?.click();
      await Promise.resolve();
    });

    expect(pageScope()).toBe(GLOBAL_CHAT_STORE_ID);
    expect(probe.latest?.sessionId).toBe(`${GLOBAL_CHAT_STORE_ID}-ipc-new`);
    expect(probe.latest?.input).toBe('');
    await openFromHistory('a-1', WS_A);
    expect(probe.latest?.input).toBe('A1 draft');
    await openFromHistory('g-1', GLOBAL_CHAT_STORE_ID);
    expect(probe.latest?.input).toBe('global draft');
  });
});

describe('H5 single-bar header (drawer) routes + to the visible surface', () => {
  function renderH5Bar() {
    const bar = document.createElement('div');
    bar.innerHTML = `<button data-h5-action="chat-history"></button>
      <button data-h5-action="chat-new"></button>
      <span data-h5-chat-title></span><span data-h5-chat-scope-label></span>`;
    document.body.appendChild(bar);
    return bar;
  }

  const dockHeader = (storeId: string, onNewSession: () => Promise<void>) => (
    <aside className="right-dock" key={storeId}>
      <ChatHeader
        mobileTitle={`dock ${storeId}`}
        title="Dock"
        sessionMenuOpen={false}
        sessionMenuRef={createRef()}
        sessions={[]}
        otherSessions={[]}
        scopeLabel={storeId === WS_A ? 'Project A' : storeId}
        scopeStoreId={storeId}
        onToggleSessionMenu={async () => {}}
        onCloseSessionMenu={() => {}}
        onNewSession={onNewSession}
        onLoadSession={async () => {}}
        onOpenSettings={() => {}}
        settingsLabel="Settings"
        onOpenPromptSettings={() => {}}
        onClose={() => {}}
      />
    </aside>
  );

  it('page mode: history A then H5 + creates in A; global page + stays global; dock untouched', async () => {
    setViewport('h5');
    document.documentElement.dataset.pulseH5Global = 'true';
    const dockNew = vi.fn(async () => {});
    await renderPage(dockHeader(WS_A, dockNew));
    const bar = renderH5Bar();
    const binding = bindChatTopbarActions(bar, () => WS_A, id => id, () => {});
    const h5New = bar.querySelector<HTMLButtonElement>('[data-h5-action="chat-new"]')!;

    await act(async () => {
      h5New.click();
      await Promise.resolve();
    });
    expect(probe.createdInStores).toEqual([GLOBAL_CHAT_STORE_ID]);

    await openFromHistory('a-1', WS_A);
    await act(async () => binding.refresh());
    expect(bar.querySelector('[data-h5-chat-scope-label]')?.textContent).toBe('Project A');

    await act(async () => {
      h5New.click();
      await Promise.resolve();
    });
    expect(probe.createdInStores).toEqual([GLOBAL_CHAT_STORE_ID, WS_A]);
    expect(dockNew).not.toHaveBeenCalled();
    binding.destroy();
  });

  it('dock (drawer) mode: H5 + goes to the active workspace dock, never to the page', async () => {
    setViewport('h5');
    const dockA = vi.fn(async () => {});
    const dockB = vi.fn(async () => {});
    await renderPage(<>{dockHeader('workspace-b', dockB)}{dockHeader(WS_A, dockA)}</>);
    const bar = renderH5Bar();
    let active = WS_A;
    const binding = bindChatTopbarActions(bar, () => active, id => id, () => {});
    const h5New = bar.querySelector<HTMLButtonElement>('[data-h5-action="chat-new"]')!;

    await act(async () => h5New.click());
    expect(dockA).toHaveBeenCalledOnce();
    expect(dockB).not.toHaveBeenCalled();
    expect(probe.createdInStores).toEqual([]);

    active = 'workspace-b';
    await act(async () => h5New.click());
    expect(dockB).toHaveBeenCalledOnce();

    active = 'workspace-c';
    await act(async () => h5New.click());
    expect(dockA).toHaveBeenCalledOnce();
    expect(dockB).toHaveBeenCalledOnce();
    expect(probe.createdInStores).toEqual([]);
    binding.destroy();
  });
});
