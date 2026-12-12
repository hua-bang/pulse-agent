// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import { onOpenWorkerTerminal } from '../../shared/workerTerminalEvents';
import { mountMobileWebShell } from './mobileShell';
import { writePendingWebNav } from './webWorkspaceList';
import {
  H5_EXIT_GLOBAL_CHAT_EVENT,
  H5_OPEN_GLOBAL_CHAT_EVENT,
  H5_SELECT_WORKSPACE_EVENT,
  type WebHostAuthSession,
} from './types';

function createMockApi(): CanvasWorkspaceApi {
  const canvasData = {
    version: 1,
    nodes: [
      { id: 'f1', type: 'frame', title: 'Sprint', x: 0, y: 0, width: 500, height: 500, data: {} },
      { id: 'n1', type: 'text', title: 'Architecture', x: 50, y: 50, width: 300, height: 200, data: { content: 'Design notes' } },
      { id: 'n2', type: 'image', title: 'Diagram', x: 600, y: 50, width: 300, height: 200, data: { filePath: 'pulse-remote:///ws-1/assets/a.png' } },
      { id: 'n3', type: 'mindmap', title: 'Roadmap', x: 100, y: 120, width: 400, height: 300, data: { root: { id: 'r1', text: 'Roadmap', children: [{ id: 'c1', text: 'Q1' }] } } },
    ],
    edges: [],
  };

  return {
    store: {
      load: vi.fn(async (id: string) => {
        if (id === '__workspaces__') {
          return { ok: true, data: { workspaces: [{ id: 'ws-1', name: 'Main' }, { id: 'ws-2', name: 'Second' }], activeId: 'ws-1' } };
        }
        return { ok: true, data: canvasData };
      }),
      save: vi.fn(async (_id: string, next: typeof canvasData) => {
        if (next && Array.isArray(next.nodes)) {
          canvasData.nodes = next.nodes;
          canvasData.edges = next.edges ?? [];
        }
        return { ok: true };
      }),
      onExternalUpdate: vi.fn(() => () => {}),
    },
    pty: {
      getScrollback: vi.fn(async () => ({ ok: true, text: '$ npm test\nAll green!' })),
    },
    remoteVps: {
      getPresence: vi.fn(async () => ({ ok: true, peers: [{ clientId: 'c1', name: 'Alice' }] })),
    },
  } as unknown as CanvasWorkspaceApi;
}

const session: WebHostAuthSession = {
  endpoint: 'https://vps.example.test',
  token: 'tok',
  role: 'admin',
  clientId: 'c1',
  senderName: 'Alice',
};

describe('mountMobileWebShell', () => {
  let unmount: (() => void) | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
    unmount?.();
    unmount = null;
    document.body.innerHTML = '';
  });

  it.each([
    ['admin', ' pty-42 ', true],
    ['collaborator', 'pty-42', true],
    ['viewer', 'pty-42', false],
    ['admin', '   ', false],
  ] as const)('opens the original Agent terminal only when allowed (%s, "%s")', async (role, sessionId, opens) => {
    vi.stubGlobal('innerWidth', 390);
    const api = createMockApi();
    const node = {
      id: 'agent-1', type: 'agent', title: 'AGY', x: 0, y: 0, width: 300, height: 200,
      data: { sessionId, agentType: 'agy', cwd: '/work', cliSessionId: 'cli', inlinePrompt: 'once' },
    };
    await api.store.save('ws-1', { nodes: [node], edges: [] });
    const open = vi.fn();
    const dispose = onOpenWorkerTerminal(open);
    try {
      unmount = mountMobileWebShell(api, { ...session, role });
      await vi.waitFor(() => expect(document.querySelector('[data-h5-node="agent-1"]')).toBeTruthy());
      document.querySelector<HTMLButtonElement>('[data-h5-tab="cards"]')!.click();
      document.querySelector<HTMLButtonElement>('[data-filter-value="agent"]')!.click();
      document.querySelector<HTMLButtonElement>('[data-h5-node="agent-1"]')!.click();
      expect(document.documentElement.dataset.pulseH5Tab).toBe('cards');
      expect(document.querySelector('[data-h5-view="reader"]')?.classList.contains('is-open')).toBe(!opens);
      expect(open).toHaveBeenCalledTimes(opens ? 1 : 0);
      if (opens) {
        expect(open).toHaveBeenCalledWith({
          dispatchId: 'agent-1', ptySessionId: 'pty-42', workspaceId: 'ws-1',
          agentType: 'agy', title: 'AGY', cwd: '/work', subscribe: expect.any(Function),
        });
      }
    } finally {
      dispose();
    }
  });

  it('filters masonry cards by type, frame, and search without recreating the search input', async () => {
    unmount = mountMobileWebShell(createMockApi(), session);
    await new Promise((r) => setTimeout(r, 10));

    const searchInput = document.querySelector<HTMLInputElement>('#pulse-h5-search')!;
    expect(searchInput).toBeTruthy();
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(3);

    // Filter by type: image
    const imageChip = document.querySelector<HTMLButtonElement>('[data-filter-kind="type"][data-filter-value="image"]')!;
    imageChip.click();
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(1);
    expect(document.querySelector('.pulse-h5-card-title')?.textContent).toBe('Diagram');

    // Filter by frame: f1 (contains n1 and n3)
    const frameChip = document.querySelector<HTMLButtonElement>('[data-filter-kind="frame"][data-filter-value="f1"]')!;
    frameChip.click();
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(2);

    // Reset to all and search — input DOM node identity must remain identical (IME-safe).
    document.querySelector<HTMLButtonElement>('[data-filter-kind="all"]')!.click();
    searchInput.value = 'Design';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.querySelector('#pulse-h5-search')).toBe(searchInput);
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(1);
    expect(document.querySelector('.pulse-h5-card-title')?.textContent).toBe('Architecture');
  });

  it('syncs workspace selection to React and switches to chat without double-toggling the FAB', async () => {
    const fab = document.createElement('button');
    fab.className = 'chat-floating-button';
    const fabClick = vi.fn();
    fab.addEventListener('click', fabClick);
    document.body.appendChild(fab);

    const selectedIds: string[] = [];
    const onSelect = (e: Event) => selectedIds.push((e as CustomEvent<{ id: string }>).detail.id);
    window.addEventListener(H5_SELECT_WORKSPACE_EVENT, onSelect);

    const tabs: string[] = [];
    const onTab = (e: Event) => tabs.push((e as CustomEvent<string>).detail);
    window.addEventListener('pulse-h5-tab-change', onTab);

    try {
      unmount = mountMobileWebShell(createMockApi(), session);
      await new Promise((r) => setTimeout(r, 10));

      const chatTopbar = document.querySelector<HTMLElement>('[data-h5-chat-topbar]')!;
      expect(chatTopbar.hidden).toBe(false);
      const triggers = chatTopbar.querySelectorAll<HTMLButtonElement>(
        '[data-h5-action="open-drawer"]',
      );
      expect(triggers).toHaveLength(1);
      expect(triggers[0].querySelector('[data-h5-chat-scope-label]')).not.toBeNull();
      triggers[0].click();
      expect(document.querySelector('.pulse-h5-drawer[role="dialog"]')).not.toBeNull();
      document.querySelector<HTMLButtonElement>('[data-drawer-ws="ws-2"]')!.click();
      expect(selectedIds).toContain('ws-2');

      document.querySelector<HTMLButtonElement>('[data-h5-tab="canvas"]')!.click();
      document.querySelector<HTMLButtonElement>('[data-h5-tab="chat"]')!.click();
      expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');
      expect(tabs.slice(-2)).toEqual(['canvas', 'chat']);
      // Must never click .chat-floating-button (which caused the double-toggle bug).
      expect(fabClick).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(H5_SELECT_WORKSPACE_EVENT, onSelect);
      window.removeEventListener('pulse-h5-tab-change', onTab);
    }
  });

  it('supports quick-create note, inline card edit/delete, and Ask Agent contentEditable prefill', async () => {
    const dock = document.createElement('div');
    dock.className = 'right-dock';
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    editable.setAttribute('role', 'textbox');
    dock.appendChild(editable);
    document.body.appendChild(dock);

    unmount = mountMobileWebShell(createMockApi(), session);
    await new Promise((r) => setTimeout(r, 10));

    // Quick create a new note
    document.querySelector<HTMLButtonElement>('[data-h5-action="quick-create"]')!.click();
    const titleInput = document.querySelector<HTMLInputElement>('#pulse-h5-create-title')!;
    const contentInput = document.querySelector<HTMLTextAreaElement>('#pulse-h5-create-content')!;
    titleInput.value = 'Quick Idea';
    contentInput.value = 'Ship H5 fast';
    document.querySelector<HTMLFormElement>('#pulse-h5-create-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(4);

    // Open first card -> Ask Agent prefills contentEditable
    document.querySelector<HTMLButtonElement>('[data-h5-node="n1"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-h5-action="ask-node"]')!.click();
    expect(editable.textContent).toContain('Architecture');

    // Switch back to cards -> edit and delete n1
    document.querySelector<HTMLButtonElement>('[data-h5-tab="cards"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-h5-action="toggle-edit"]')!.click();
    const editTitle = document.querySelector<HTMLInputElement>('#pulse-h5-edit-title')!;
    editTitle.value = 'Updated Architecture';
    document.querySelector<HTMLFormElement>('#pulse-h5-edit-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelector('.pulse-h5-reader-title')?.textContent).toBe('Updated Architecture');

    document.querySelector<HTMLButtonElement>('[data-h5-action="toggle-edit"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-h5-action="delete-node"]')!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelectorAll('.pulse-h5-card')).toHaveLength(3);
  });

  it('renders visual SVG mindmaps in cards/reader with zoom and exposes Global Agent tab', async () => {
    const api = createMockApi();
    const baseLoad = api.store.load;
    api.store.load = vi.fn(async (wsId: string) => {
      const res = await baseLoad(wsId);
      if (wsId !== '__workspaces__' && res.data) {
        return {
          ...res,
          data: {
            ...res.data,
            nodes: [
              ...(res.data.nodes ?? []),
              {
                id: 'mm1',
                type: 'mindmap',
                title: 'Product Map',
                x: 40,
                y: 260,
                width: 400,
                height: 240,
                data: {
                  layout: 'right',
                  root: {
                    id: 'r',
                    text: 'Pulse Canvas',
                    children: [
                      { id: 'c1', text: 'Web H5', children: [] },
                      { id: 'c2', text: 'Global Agent', children: [] },
                    ],
                  },
                },
              },
            ],
          },
        };
      }
      return res;
    }) as typeof api.store.load;

    const events: string[] = [];
    const onOpen = () => events.push('open-global');
    const onExit = () => events.push('exit-global');
    window.addEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpen);
    window.addEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExit);
    try {
      unmount = mountMobileWebShell(api, session);
      await new Promise((r) => setTimeout(r, 10));

      // Unified 3-tab bar (chat / cards / canvas) with Today sheet trigger in chat topbar
      expect(document.querySelectorAll('.pulse-h5-tab')).toHaveLength(3);
      expect(document.querySelector('[data-h5-action="open-today"]')).not.toBeNull();
      expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');
      expect(events).toEqual(['open-global']);

      // Switching to Cards exits global chat and renders real SVG mindmap preview
      document.querySelector<HTMLButtonElement>('[data-h5-tab="cards"]')!.click();
      expect(events).toEqual(['open-global', 'exit-global']);
      const mmCard = document.querySelector<HTMLButtonElement>('[data-h5-node="mm1"]')!;
      expect(mmCard.querySelector('svg.pulse-h5-mindmap-thumb-svg')).toBeTruthy();

      // Opening reader renders full SVG mindmap with zoom controls
      mmCard.click();
      expect(document.querySelector('svg.pulse-h5-mindmap-svg')).toBeTruthy();
      expect(document.querySelector('.pulse-h5-mindmap-pct')?.textContent).toBe('100%');
      document.querySelector<HTMLButtonElement>('[data-h5-action="mm-zoom-in"]')!.click();
      expect(document.querySelector('.pulse-h5-mindmap-pct')?.textContent).toBe('125%');

      // Switching back to unified chat tab re-enters Global Agent route
      document.querySelector<HTMLButtonElement>('[data-h5-tab="chat"]')!.click();
      expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');
      expect(events).toEqual(['open-global', 'exit-global', 'open-global']);
    } finally {
      window.removeEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpen);
      window.removeEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExit);
    }
  });

  it('sets data-pulse-h5-keyboard when focusing a text input or contenteditable composer on mobile', async () => {
    const origWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    const composer = document.createElement('div');
    composer.setAttribute('contenteditable', 'true');
    composer.tabIndex = 0;
    document.body.appendChild(composer);
    try {
      unmount = mountMobileWebShell(createMockApi(), session);
      await new Promise((r) => setTimeout(r, 10));
      expect(document.documentElement.dataset.pulseH5Keyboard).toBeUndefined();

      composer.focus();
      composer.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      expect(document.documentElement.dataset.pulseH5Keyboard).toBe('true');

      composer.blur();
      composer.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
      expect(document.documentElement.dataset.pulseH5Keyboard).toBeUndefined();
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true });
    }
  });

  it('uses Pulse Agent label for global chat in topbar and drawer', async () => {
    unmount = mountMobileWebShell(createMockApi(), session);
    await new Promise((r) => setTimeout(r, 10));

    expect(document.querySelector('[data-h5-chat-scope-label]')?.textContent).toBe('Pulse Agent');
    document.querySelector<HTMLButtonElement>('[data-h5-chat-topbar] [data-h5-action="open-drawer"]')!.click();
    expect(document.querySelector('[data-drawer-action="global"]')?.textContent).toContain('Pulse Agent');
  });

  it('restores workspace chat scope once after cross-host reload instead of falling back to global chat', async () => {
    writePendingWebNav({ workspaceId: 'ws-2', chatScope: 'workspace', tab: 'chat' });

    const events: Array<{ type: string; keepDockOpen?: boolean }> = [];
    const onOpen = () => events.push({ type: 'open-global' });
    const onExit = (e: Event) =>
      events.push({ type: 'exit-global', keepDockOpen: (e as CustomEvent<{ keepDockOpen?: boolean }>).detail?.keepDockOpen });
    window.addEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpen);
    window.addEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExit);
    try {
      unmount = mountMobileWebShell(createMockApi(), session);
      await new Promise((r) => setTimeout(r, 10));

      expect(document.documentElement.dataset.pulseH5Tab).toBe('chat');
      expect(document.documentElement.dataset.pulseH5Global).toBeUndefined();
      expect(document.querySelector('[data-h5-chat-scope-label]')?.textContent).toBe('Second');
      expect(events.some((ev) => ev.type === 'open-global')).toBe(false);
      expect(events.some((ev) => ev.type === 'exit-global' && ev.keepDockOpen === true)).toBe(true);

      // Subsequent mount without pending nav defaults back to Pulse Agent global chat.
      unmount();
      unmount = null;
      events.length = 0;

      unmount = mountMobileWebShell(createMockApi(), session);
      await new Promise((r) => setTimeout(r, 10));
      expect(document.documentElement.dataset.pulseH5Global).toBe('true');
      expect(document.querySelector('[data-h5-chat-scope-label]')?.textContent).toBe('Pulse Agent');
      expect(events.some((ev) => ev.type === 'open-global')).toBe(true);
    } finally {
      window.removeEventListener(H5_OPEN_GLOBAL_CHAT_EVENT, onOpen);
      window.removeEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, onExit);
    }
  });
});
