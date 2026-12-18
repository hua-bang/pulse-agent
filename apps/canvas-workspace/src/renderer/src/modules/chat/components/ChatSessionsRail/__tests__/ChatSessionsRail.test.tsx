// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../../i18n';
import { ChatSessionsRail, type UnifiedSession } from '..';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  window.localStorage.clear();
});

const sessions: UnifiedSession[] = [
  {
    sessionId: 'session-a',
    workspaceId: 'workspace-a',
    workspaceName: 'Workspace A',
    date: '2026-07-29',
    messageCount: 2,
    preview: 'First conversation',
  },
  {
    sessionId: 'session-b',
    workspaceId: 'workspace-a',
    workspaceName: 'Workspace A',
    date: '2026-07-28',
    messageCount: 1,
    preview: 'Second conversation',
  },
  {
    sessionId: 'session-c',
    workspaceId: 'workspace-b',
    workspaceName: 'Workspace B',
    date: '2026-07-27',
    messageCount: 1,
    preview: 'Third conversation',
  },
];

const globalSession: UnifiedSession = {
  sessionId: 'global-session',
  workspaceId: '__global_chat__',
  workspaceName: 'Global Chat',
  date: '2026-07-29',
  messageCount: 1,
  preview: 'Global conversation',
};

describe('ChatSessionsRail workspace tree', () => {
  it('marks a running session with a quiet single-line spinner', async () => {
    const runningSession: UnifiedSession = {
      ...sessions[0]!,
      running: true,
    };
    const rail = (
      <I18nProvider>
        <ChatSessionsRail
          allSessions={[runningSession]}
          workspaces={[{ id: 'workspace-a', name: 'Workspace A' }]}
          onSelectSession={() => undefined}
          onNewSession={() => undefined}
        />
      </I18nProvider>
    );
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(rail);
    });

    const marker = host.querySelector('.chat-page-rail-item-running');
    expect(marker).not.toBeNull();
    expect(marker?.textContent).toBe('');
    expect(marker?.getAttribute('aria-label')).toBe('Running');
    expect(marker?.querySelector('.chat-page-rail-item-running-spinner')).not.toBeNull();
  });

  it('keeps a completed background session marked until it is opened', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={[{ ...sessions[0]!, completionStatus: 'done' }]}
            workspaces={[{ id: 'workspace-a', name: 'Workspace A' }]}
            onSelectSession={vi.fn()}
            onNewSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(host.querySelector('.chat-page-rail-item-completion--done')?.textContent)
      .toContain('Done');
  });

  it('shows every real workspace and starts a draft from its row action', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onNewSessionInWorkspace = vi.fn();

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={[]}
            workspaces={[
              { id: 'workspace-a', name: 'Workspace A' },
              { id: 'workspace-empty', name: 'Empty workspace' },
            ]}
            onNewSession={vi.fn()}
            onNewSessionInWorkspace={onNewSessionInWorkspace}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(Array.from(
      host.querySelectorAll('.chat-page-rail-folder-name'),
      node => node.textContent,
    )).toEqual(['Empty workspace', 'Workspace A']);

    const newChat = host.querySelector<HTMLButtonElement>(
      '[aria-label="New chat in Empty workspace"]',
    );
    expect(newChat).not.toBeNull();
    await act(async () => newChat?.click());

    expect(onNewSessionInWorkspace).toHaveBeenCalledWith('workspace-empty', newChat);
  });

  it('uses one fixed trailing slot for the session count and workspace action', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={sessions}
            workspaces={[
              { id: 'workspace-a', name: 'Workspace A' },
              { id: 'workspace-b', name: 'Workspace B' },
            ]}
            onNewSession={vi.fn()}
            onNewSessionInWorkspace={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const rows = Array.from(host.querySelectorAll('.chat-page-rail-folder-row'));
    expect(rows).toHaveLength(2);

    for (const row of rows) {
      const slot = row.querySelector('.chat-page-rail-folder-action-slot');
      expect(slot).not.toBeNull();
      expect(slot?.querySelector('.chat-page-rail-folder-count')).not.toBeNull();
      expect(slot?.querySelector('.chat-page-rail-folder-new')).not.toBeNull();
      expect(row.querySelector('.chat-page-rail-folder > .chat-page-rail-folder-count')).toBeNull();
    }
  });

  it('groups sessions by workspace and lets each folder collapse independently', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={sessions}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const folders = Array.from(host.querySelectorAll<HTMLButtonElement>('.chat-page-rail-folder'));
    expect(folders).toHaveLength(2);
    expect(folders[0].textContent).toContain('Workspace A');
    expect(folders[0].closest('.chat-page-rail-folder-row')?.querySelector('.chat-page-rail-folder-count')?.textContent).toBe('2');
    expect(host.textContent).toContain('First conversation');
    expect(host.textContent).not.toContain('Third conversation');

    await act(async () => {
      folders[1].click();
    });

    expect(folders[1].getAttribute('aria-expanded')).toBe('true');
    expect(host.textContent).toContain('Third conversation');

    await act(async () => {
      folders[0].click();
    });

    expect(folders[0].getAttribute('aria-expanded')).toBe('false');
    expect(host.textContent).not.toContain('First conversation');
    expect(host.textContent).not.toContain('Second conversation');
    expect(host.textContent).toContain('Third conversation');
  });

  it('keeps folder and session order stable when the current session changes', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const render = async (value: UnifiedSession[]) => {
      await act(async () => {
        root?.render(
          <I18nProvider>
            <ChatSessionsRail
              allSessions={value}
              onNewSession={vi.fn()}
              onSelectSession={vi.fn()}
            />
          </I18nProvider>,
        );
      });
    };

    await render(sessions);
    const scroll = host.querySelector<HTMLElement>('.chat-page-rail-scroll')!;
    scroll.scrollTop = 120;
    const initialFolders = Array.from(
      host.querySelectorAll('.chat-page-rail-folder-name'),
      (node) => node.textContent,
    );
    const initialItems = Array.from(
      host.querySelectorAll('.chat-page-rail-item-text'),
      (node) => node.textContent,
    );

    await render(sessions.slice().reverse().map((session) => ({
      ...session,
      isCurrent: session.sessionId === 'session-b',
    })));

    expect(Array.from(
      host.querySelectorAll('.chat-page-rail-folder-name'),
      (node) => node.textContent,
    )).toEqual(initialFolders);
    expect(Array.from(
      host.querySelectorAll('.chat-page-rail-item-text'),
      (node) => node.textContent,
    )).toEqual(initialItems);
    expect(scroll.scrollTop).toBe(120);
    expect(host.querySelector('.chat-page-rail-item--active')?.textContent).toContain('Second conversation');
  });

  it('preserves manually expanded folders when the current session changes', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const renderRail = async (value: UnifiedSession[]) => {
      await act(async () => {
        root?.render(
          <I18nProvider>
            <ChatSessionsRail
              allSessions={value}
              onNewSession={vi.fn()}
              onSelectSession={vi.fn()}
            />
          </I18nProvider>,
        );
      });
    };

    await renderRail(sessions.map((session) => ({
      ...session,
      isCurrent: session.sessionId === 'session-a',
    })));
    let folders = Array.from(host.querySelectorAll<HTMLButtonElement>('.chat-page-rail-folder'));
    await act(async () => folders[1].click());
    expect(folders[1].getAttribute('aria-expanded')).toBe('true');

    await renderRail(sessions.map((session) => ({
      ...session,
      isCurrent: session.sessionId === 'session-b',
    })));
    folders = Array.from(host.querySelectorAll<HTMLButtonElement>('.chat-page-rail-folder'));
    expect(folders[1].getAttribute('aria-expanded')).toBe('true');
  });

  it('does not reopen a manually collapsed active folder when the session list refreshes', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const renderRail = async () => {
      await act(async () => {
        root?.render(
          <I18nProvider>
            <ChatSessionsRail
              allSessions={sessions.map((session) => ({
                ...session,
                isCurrent: session.sessionId === 'session-a',
              }))}
              onNewSession={vi.fn()}
              onSelectSession={vi.fn()}
            />
          </I18nProvider>,
        );
      });
    };

    await renderRail();
    let folders = Array.from(host.querySelectorAll<HTMLButtonElement>('.chat-page-rail-folder'));
    await act(async () => folders[0].click());
    expect(folders[0].getAttribute('aria-expanded')).toBe('false');

    await renderRail();
    folders = Array.from(host.querySelectorAll<HTMLButtonElement>('.chat-page-rail-folder'));
    expect(folders[0].getAttribute('aria-expanded')).toBe('false');
  });

  it('shows global sessions as an ungrouped list before workspace folders', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={[...sessions, globalSession]}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(host.querySelector('.chat-page-rail-group--global .chat-page-rail-item-text')?.textContent)
      .toBe('Global conversation');
    expect(Array.from(
      host.querySelectorAll('.chat-page-rail-folder-name'),
      node => node.textContent,
    )).toEqual(['Workspace A', 'Workspace B']);
  });

  it('orders same-day sessions by their precise update time', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={[
              { ...sessions[0], sessionId: 'session-z', preview: 'Older', updatedAt: 100 },
              { ...sessions[0], sessionId: 'session-a', preview: 'Newer', updatedAt: 200 },
            ]}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(Array.from(
      host.querySelectorAll('.chat-page-rail-item-text'),
      (node) => node.textContent,
    )).toEqual(['Newer', 'Older']);
  });

  it('keeps session rows title-only without leading or metadata columns', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={[
              { ...sessions[0], sessionId: 'repeat-a', preview: 'Repeated', updatedAt: 100, messageCount: 2 },
              { ...sessions[0], sessionId: 'repeat-b', preview: 'Repeated', updatedAt: 200, messageCount: 9 },
            ]}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(host.querySelectorAll('.chat-page-rail-item')).toHaveLength(2);
    expect(host.querySelector('.chat-page-rail-item > svg')).toBeNull();
    expect(host.querySelector('.chat-page-rail-item-meta')).toBeNull();
  });

  it('previews ten sessions in a large folder and lets the user show all or fewer', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const manySessions = Array.from({ length: 15 }, (_, index): UnifiedSession => ({
      sessionId: `session-${index}`,
      workspaceId: 'workspace-a',
      workspaceName: 'Workspace A',
      date: `2026-07-${String(30 - index).padStart(2, '0')}`,
      messageCount: 1,
      preview: `Conversation ${index + 1}`,
      isCurrent: index === 0,
    }));

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={manySessions}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(host.querySelectorAll('.chat-page-rail-item')).toHaveLength(10);
    let more = host.querySelector<HTMLButtonElement>('.chat-page-rail-more');
    expect(more).not.toBeNull();

    await act(async () => more?.click());
    expect(host.querySelectorAll('.chat-page-rail-item')).toHaveLength(15);

    more = host.querySelector<HTMLButtonElement>('.chat-page-rail-more');
    await act(async () => more?.click());
    expect(host.querySelectorAll('.chat-page-rail-item')).toHaveLength(10);
  });

  it('keeps an older current session visible in a limited folder preview', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const manySessions = Array.from({ length: 15 }, (_, index): UnifiedSession => ({
      sessionId: `session-${index}`,
      workspaceId: 'workspace-a',
      workspaceName: 'Workspace A',
      date: `2026-07-${String(30 - index).padStart(2, '0')}`,
      messageCount: 1,
      preview: `Conversation ${index + 1}`,
      isCurrent: index === 14,
    }));

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={manySessions}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(host.querySelectorAll('.chat-page-rail-item')).toHaveLength(10);
    expect(host.querySelector('.chat-page-rail-item--active')?.textContent).toContain('Conversation 15');
  });

  it('keeps global sessions visible and collapses workspace folders when global chat is active', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={[
              { ...globalSession, isCurrent: true },
              ...sessions,
            ]}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const folders = Array.from(host.querySelectorAll<HTMLButtonElement>('.chat-page-rail-folder'));
    expect(folders[0].getAttribute('aria-expanded')).toBe('false');
    expect(folders[1].getAttribute('aria-expanded')).toBe('false');
    expect(host.textContent).toContain('Global conversation');
    expect(host.textContent).not.toContain('First conversation');
  });

  it('labels the session tree, exposes the current chat, and filters locally', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={sessions.map((session) => ({
              ...session,
              isCurrent: session.sessionId === 'session-b',
            }))}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(host.querySelector('aside')?.getAttribute('aria-label')).toBe('Chat sessions');
    expect(host.querySelector('.chat-page-rail-item--active')?.getAttribute('aria-current')).toBe('page');
    for (const folder of host.querySelectorAll<HTMLButtonElement>('.chat-page-rail-folder')) {
      const listId = folder.getAttribute('aria-controls');
      expect(listId).toBeTruthy();
      expect(host.querySelector(`#${CSS.escape(listId!)}`)).not.toBeNull();
    }

    const search = host.querySelector<HTMLInputElement>('input[type="search"]');
    expect(search?.getAttribute('aria-label')).toBe('Search chats');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'third');
      search!.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });

    expect(host.textContent).toContain('Third conversation');
    expect(host.textContent).not.toContain('First conversation');
    expect(host.textContent).not.toContain('Second conversation');
  });

  it('adds sessions whose message text matches after the user pauses typing', async () => {
    vi.useFakeTimers();
    const searchSessions = vi.fn(async () => ({
      ok: true,
      hits: [{ sessionId: 'session-a' }],
    }));
    (window as unknown as { canvasWorkspace: unknown }).canvasWorkspace = { agent: { searchSessions } };
    try {
      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);
      await act(async () => {
        root?.render(
          <I18nProvider>
            <ChatSessionsRail allSessions={sessions} onNewSession={vi.fn()} onSelectSession={vi.fn()} />
          </I18nProvider>,
        );
      });

      const search = host.querySelector<HTMLInputElement>('input[type="search"]');
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'kubernetes');
        search!.dispatchEvent(new InputEvent('input', { bubbles: true }));
      });
      expect(host.textContent).not.toContain('First conversation');
      expect(searchSessions).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

      expect(searchSessions).toHaveBeenCalledWith('kubernetes', 200, 'content');
      expect(host.textContent).toContain('First conversation');
      expect(host.textContent).not.toContain('Second conversation');
    } finally {
      vi.useRealTimers();
      delete (window as unknown as { canvasWorkspace?: unknown }).canvasWorkspace;
    }
  });

  it('offers pin, rename, and confirmed delete only when callbacks are provided', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onTogglePinSession = vi.fn(async () => undefined);
    const onRenameSession = vi.fn(async () => undefined);
    const onDeleteSession = vi.fn(async () => undefined);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={[sessions[0]]}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
            onTogglePinSession={onTogglePinSession}
            onRenameSession={onRenameSession}
            onDeleteSession={onDeleteSession}
          />
        </I18nProvider>,
      );
    });
    const testHost = host;
    if (!testHost) throw new Error('Expected rail host');

    const pin = testHost.querySelector<HTMLButtonElement>('[aria-label="Pin First conversation"]');
    const rename = testHost.querySelector<HTMLButtonElement>('[aria-label="Rename First conversation"]');
    const remove = testHost.querySelector<HTMLButtonElement>('[aria-label="Delete First conversation"]');
    expect(pin).not.toBeNull();
    expect(rename).not.toBeNull();
    expect(remove).not.toBeNull();

    await act(async () => {
      pin?.click();
      await Promise.resolve();
    });
    expect(onTogglePinSession).toHaveBeenCalledWith(sessions[0]);

    await act(async () => {
      rename?.click();
    });
    const renameInput = testHost.querySelector<HTMLInputElement>('[aria-label="Rename First conversation"]');
    expect(renameInput).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(renameInput, 'Decision log');
      renameInput?.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    await act(async () => {
      testHost.querySelector<HTMLButtonElement>('[aria-label="Save rename"]')?.click();
      await Promise.resolve();
    });
    expect(onRenameSession).toHaveBeenCalledWith(sessions[0], 'Decision log');

    await act(async () => {
      testHost.querySelector<HTMLButtonElement>('[aria-label="Delete First conversation"]')?.click();
    });
    expect(onDeleteSession).not.toHaveBeenCalled();
    // The visible cancel copy names the general action, not a rename.
    expect(testHost.querySelector('[aria-label="Cancel deleting First conversation"]')?.textContent).toBe('Cancel');
    await act(async () => {
      testHost.querySelector<HTMLButtonElement>('[aria-label="Confirm delete First conversation"]')?.click();
      await Promise.resolve();
    });
    expect(onDeleteSession).toHaveBeenCalledWith(sessions[0]);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={[sessions[0]]}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(testHost.querySelector('.chat-page-rail-item-actions')).toBeNull();
  });

  it('opens the row actions from a right-click menu', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onTogglePinSession = vi.fn(async () => undefined);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={[sessions[0]]}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
            onTogglePinSession={onTogglePinSession}
            onRenameSession={vi.fn(async () => undefined)}
            onDeleteSession={vi.fn(async () => undefined)}
          />
        </I18nProvider>,
      );
    });
    const testHost = host;
    const row = testHost.querySelector('.chat-page-rail-item-shell');
    const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Actions for First conversation"] [role="menuitem"]')];

    await act(async () => {
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }));
    });
    expect(menuItems().map((item) => item.textContent)).toEqual(['Pin', 'Rename', 'Delete']);

    await act(async () => {
      menuItems()[0].click();
      await Promise.resolve();
    });
    expect(onTogglePinSession).toHaveBeenCalledWith(sessions[0]);
    expect(menuItems()).toEqual([]);

    await act(async () => {
      row?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      menuItems()[1].click();
    });
    expect(testHost.querySelector('input[aria-label="Rename First conversation"]')).not.toBeNull();
  });

  it('keeps session rail readable while preventing session changes during generation', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onNewSession = vi.fn();
    const onSelectSession = vi.fn();

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={sessions}
            disabled
            onNewSession={onNewSession}
            onSelectSession={onSelectSession}
          />
        </I18nProvider>,
      );
    });

    const rail = host.querySelector<HTMLElement>('.chat-page-rail');
    const newSession = host.querySelector<HTMLButtonElement>('.chat-page-rail-new');
    const search = host.querySelector<HTMLInputElement>('.chat-page-rail-search');
    const folders = Array.from(host.querySelectorAll<HTMLButtonElement>('.chat-page-rail-folder'));
    const firstSession = host.querySelector<HTMLButtonElement>('.chat-page-rail-item');

    expect(rail?.getAttribute('aria-busy')).toBe('true');
    expect(rail?.classList.contains('chat-page-rail--interaction-paused')).toBe(true);
    expect(newSession?.disabled).toBe(false);
    expect(newSession?.getAttribute('aria-disabled')).toBe('true');
    expect(search?.disabled).toBe(false);
    expect(folders[0].disabled).toBe(false);
    expect(firstSession?.disabled).toBe(false);
    expect(firstSession?.getAttribute('aria-disabled')).toBe('true');

    await act(async () => {
      newSession?.click();
      firstSession?.click();
      folders[1].click();
    });

    expect(onNewSession).not.toHaveBeenCalled();
    expect(onSelectSession).not.toHaveBeenCalled();
    expect(folders[1].getAttribute('aria-expanded')).toBe('true');
    expect(host.textContent).toContain('Third conversation');
  });

  it('keeps the list visible and marks the selected conversation busy while it opens', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={sessions.map((session) => ({
              ...session,
              isCurrent: session.sessionId === 'session-a',
            }))}
            pendingSessionKey="workspace-a:session-a"
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(host.querySelector('.chat-page-rail')?.getAttribute('aria-busy')).toBe('true');
    expect(host.querySelector('.chat-page-rail-item--active')?.getAttribute('aria-busy')).toBe('true');
    expect(host.querySelector('.chat-page-rail-item--active .chat-spin')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('.chat-page-rail-folder')?.disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>('.chat-page-rail-item')?.disabled).toBe(false);
    expect(host.textContent).toContain('Second conversation');
  });

  it('can pause draft creation without blocking history navigation', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onNewSession = vi.fn();
    const onSelectSession = vi.fn();

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={[sessions[0]]}
            newSessionDisabled
            onNewSession={onNewSession}
            onSelectSession={onSelectSession}
          />
        </I18nProvider>,
      );
    });

    const newSession = host.querySelector<HTMLButtonElement>('.chat-page-rail-new');
    const existingSession = host.querySelector<HTMLButtonElement>('.chat-page-rail-item');
    await act(async () => {
      newSession?.click();
      existingSession?.click();
    });

    expect(newSession?.getAttribute('aria-disabled')).toBe('true');
    expect(onNewSession).not.toHaveBeenCalled();
    expect(onSelectSession).toHaveBeenCalledWith(sessions[0]);
  });

  it('orders workspaces by urgency and recent activity rather than alphabetically', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const recencySessions: UnifiedSession[] = [
      {
        sessionId: 's-alpha',
        workspaceId: 'ws-alpha',
        workspaceName: 'Alpha',
        date: '2026-07-10',
        updatedAt: 1_000,
        messageCount: 1,
        preview: 'Old alpha chat',
      },
      {
        sessionId: 's-zebra',
        workspaceId: 'ws-zebra',
        workspaceName: 'Zebra',
        date: '2026-07-29',
        updatedAt: 5_000,
        messageCount: 1,
        preview: 'Recent zebra chat',
      },
      {
        sessionId: 's-run',
        workspaceId: 'ws-run',
        workspaceName: 'Middle Running',
        date: '2026-07-15',
        updatedAt: 2_000,
        messageCount: 1,
        preview: 'Running chat',
        running: true,
      },
      {
        sessionId: 's-wait',
        workspaceId: 'ws-wait',
        workspaceName: 'Waiting Approval',
        date: '2026-07-12',
        updatedAt: 1_500,
        messageCount: 1,
        preview: 'Waiting chat',
        waitingApproval: true,
      },
    ];

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={recencySessions}
            workspaces={[
              { id: 'ws-alpha', name: 'Alpha' },
              { id: 'ws-empty', name: 'Empty' },
              { id: 'ws-run', name: 'Middle Running' },
              { id: 'ws-wait', name: 'Waiting Approval' },
              { id: 'ws-zebra', name: 'Zebra' },
            ]}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(Array.from(
      host.querySelectorAll('.chat-page-rail-folder-name'),
      (node) => node.textContent,
    )).toEqual(['Waiting Approval', 'Middle Running', 'Zebra', 'Alpha', 'Empty']);
  });

  it('promotes a workspace on session select without reordering when toggling its folder', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onSelectSession = vi.fn();

    const orderedSessions: UnifiedSession[] = [
      {
        sessionId: 's-recent',
        workspaceId: 'ws-recent',
        workspaceName: 'Recent WS',
        date: '2026-07-29',
        updatedAt: 5_000,
        messageCount: 1,
        preview: 'Recent chat',
      },
      {
        sessionId: 's-older',
        workspaceId: 'ws-older',
        workspaceName: 'Older WS',
        date: '2026-07-20',
        updatedAt: 1_000,
        messageCount: 1,
        preview: 'Older chat',
      },
    ];

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={orderedSessions}
            onNewSession={vi.fn()}
            onSelectSession={onSelectSession}
          />
        </I18nProvider>,
      );
    });

    const folderNames = () => Array.from(
      host!.querySelectorAll('.chat-page-rail-folder-name'),
      (node) => node.textContent,
    );
    expect(folderNames()).toEqual(['Recent WS', 'Older WS']);

    // Expanding the second folder to peek must not jump its position.
    const folders = Array.from(host.querySelectorAll<HTMLButtonElement>('.chat-page-rail-folder'));
    await act(async () => folders[1].click());
    expect(folderNames()).toEqual(['Recent WS', 'Older WS']);

    // Selecting a session inside Older WS records a visit and promotes it.
    const olderItem = Array.from(host.querySelectorAll<HTMLButtonElement>('.chat-page-rail-item'))
      .find((item) => item.textContent?.includes('Older chat'));
    expect(olderItem).toBeDefined();
    await act(async () => olderItem?.click());
    expect(onSelectSession).toHaveBeenCalledWith(orderedSessions[1]);
    expect(folderNames()).toEqual(['Older WS', 'Recent WS']);
  });

  it('collapses global chat independently and previews four global sessions by default', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const manyGlobal: UnifiedSession[] = Array.from({ length: 7 }, (_, index) => ({
      sessionId: `g-${index}`,
      workspaceId: '__global_chat__',
      workspaceName: 'Global Chat',
      date: `2026-07-${String(29 - index).padStart(2, '0')}`,
      updatedAt: 10_000 - index * 100,
      messageCount: 1,
      preview: `Global item ${index + 1}`,
    }));

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={[...manyGlobal, ...sessions]}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const globalSection = host.querySelector('.chat-page-rail-group--global')!;
    expect(globalSection.querySelectorAll('.chat-page-rail-item')).toHaveLength(4);
    expect(globalSection.querySelector('.chat-page-rail-more')?.textContent).toBe('Show 3 more');

    const toggle = globalSection.querySelector<HTMLButtonElement>('.chat-page-rail-global-toggle');
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');

    await act(async () => toggle?.click());
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(globalSection.querySelectorAll('.chat-page-rail-item')).toHaveLength(0);
  });

  it('folds overflow workspaces beyond six while keeping the active workspace visible and searchable', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const manyWorkspaces = Array.from({ length: 8 }, (_, index) => ({
      id: `ws-${index}`,
      name: `Workspace ${index + 1}`,
    }));
    const manyWorkspaceSessions: UnifiedSession[] = manyWorkspaces.map((workspace, index) => ({
      sessionId: `sess-${index}`,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      date: `2026-07-${String(28 - index).padStart(2, '0')}`,
      updatedAt: 10_000 - index * 100,
      messageCount: 1,
      preview: `Chat in ${workspace.name}`,
      isCurrent: index === 7,
    }));

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatSessionsRail
            allSessions={manyWorkspaceSessions}
            workspaces={manyWorkspaces}
            onNewSession={vi.fn()}
            onSelectSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const visibleNames = () => Array.from(
      host!.querySelectorAll('.chat-page-rail-folder-name'),
      (node) => node.textContent,
    );
    expect(visibleNames()).toHaveLength(6);
    expect(visibleNames()).toContain('Workspace 8');

    const moreWorkspaces = host.querySelector<HTMLButtonElement>('.chat-page-rail-more-workspaces');
    expect(moreWorkspaces?.textContent).toBe('Show 2 more workspaces');

    await act(async () => moreWorkspaces?.click());
    expect(visibleNames()).toHaveLength(8);
  });
});
