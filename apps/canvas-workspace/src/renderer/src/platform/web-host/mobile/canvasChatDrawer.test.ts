// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountMobileWebShell } from '../mobileShell';
import { H5_CHAT_HEADER_CHANGE, H5_EXIT_GLOBAL_CHAT_EVENT, H5_SELECT_WORKSPACE_EVENT, type H5WorkspaceSelection } from '../types';
import { writePendingWebNav } from '../webWorkspaceList';
import type { MobileApi } from './workspaceSwitch';
import { createCanvasChatDrawer } from './canvasChatDrawer';

describe('createCanvasChatDrawer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    delete document.documentElement.dataset.pulseH5CanvasChat;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    delete document.documentElement.dataset.pulseH5CanvasChat;
    delete document.documentElement.dataset.pulseH5Keyboard;
    window.history.replaceState({}, '', '/');
  });

  it('opens half-screen Pulse Agent drawer on capture-phase .node-add-to-chat click even when stopPropagation is called', () => {
    const floatClick = vi.fn();
    const chatTabClick = vi.fn();
    const openDock = vi.fn();
    window.addEventListener(H5_EXIT_GLOBAL_CHAT_EVENT, openDock, { once: true });

    const floatBtn = document.createElement('button');
    floatBtn.className = 'chat-floating-button';
    floatBtn.addEventListener('click', floatClick);
    document.body.appendChild(floatBtn);

    const dock = document.createElement('aside');
    dock.className = 'right-dock';
    dock.dataset.expanded = 'false';
    const chatTab = document.createElement('button');
    chatTab.className = 'right-dock__tab--chat';
    chatTab.addEventListener('click', chatTabClick);
    const chatPane = document.createElement('div');
    chatPane.className = 'right-dock__pane--chat';
    dock.append(chatTab, chatPane);
    document.body.appendChild(dock);

    const pulseBtn = document.createElement('button');
    pulseBtn.className = 'node-add-to-chat';
    pulseBtn.addEventListener('click', (e) => e.stopPropagation());
    document.body.appendChild(pulseBtn);

    const drawer = createCanvasChatDrawer(() => 'ws-1', () => true);

    pulseBtn.click();
    vi.advanceTimersByTime(80);

    expect(drawer.isOpen()).toBe(true);
    expect(document.documentElement.dataset.pulseH5CanvasChat).toBe('half');
    expect(openDock).toHaveBeenCalledWith(expect.objectContaining({ detail: { keepDockOpen: true } }));
    expect(floatClick).not.toHaveBeenCalled();
    expect(chatTabClick).not.toHaveBeenCalled();
    expect(dock.querySelector('.pulse-h5-canvas-chat-handle')).not.toBeNull();

    // Toggle to full screen and back, then close
    dock.querySelector<HTMLButtonElement>('[data-h5-canvas-chat="toggle"]')?.click();
    expect(document.documentElement.dataset.pulseH5CanvasChat).toBe('full');
    dock.querySelector<HTMLButtonElement>('[data-h5-canvas-chat="close"]')?.click();
    expect(drawer.isOpen()).toBe(false);
    expect(document.documentElement.dataset.pulseH5CanvasChat).toBeUndefined();

    drawer.destroy();
  });

  it('attaches the handle when the dock mounts and cancels pending work on close', async () => {
    const drawer = createCanvasChatDrawer(() => 'ws-1', () => true);
    const dock = document.createElement('aside');
    dock.className = 'right-dock';
    try {
      drawer.open();
      document.body.append(dock);
      await vi.advanceTimersByTimeAsync(1);
      expect(dock.querySelectorAll('.pulse-h5-canvas-chat-handle')).toHaveLength(1);
      dock.remove();
      drawer.open();
      drawer.close();
      const replacement = document.createElement('aside');
      replacement.className = 'right-dock';
      document.body.append(replacement);
      await vi.advanceTimersByTimeAsync(1);
      expect(replacement.childElementCount).toBe(0);
    } finally {
      drawer.destroy();
    }
  });

  it('dismisses the keyboard without discarding the draft or closing the drawer', () => {
    const dock = document.createElement('aside');
    dock.className = 'right-dock';
    const editor = document.createElement('textarea');
    editor.value = '继续这段草稿';
    dock.append(editor);
    document.body.append(dock);
    const drawer = createCanvasChatDrawer(() => 'ws-1', () => true);
    try {
      drawer.open('half');
      document.documentElement.dataset.pulseH5Keyboard = 'true';
      editor.focus();
      dock.querySelector<HTMLButtonElement>('[data-h5-canvas-chat="keyboard"]')!.click();
      expect(document.activeElement).not.toBe(editor);
      expect(editor.value).toBe('继续这段草稿');
      expect(document.documentElement.dataset.pulseH5CanvasChat).toBe('half');
      editor.focus();
      dock.querySelector<HTMLButtonElement>('[data-h5-canvas-chat="close"]')!.click();
      expect(document.activeElement).not.toBe(editor);
      expect(drawer.isOpen()).toBe(false);
    } finally {
      drawer.destroy();
    }
  });

  it('opens half-screen drawer when form.node-ask-bar submits on H5 Canvas', () => {
    const dock = document.createElement('aside');
    dock.className = 'right-dock';
    dock.dataset.expanded = 'true';
    const chatPane = document.createElement('div');
    chatPane.className = 'right-dock__pane--chat right-dock__pane--active';
    dock.appendChild(chatPane);
    document.body.appendChild(dock);

    const form = document.createElement('form');
    form.className = 'node-ask-bar';
    document.body.appendChild(form);

    const drawer = createCanvasChatDrawer(() => 'ws-1', () => true);
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    vi.advanceTimersByTime(80);

    expect(drawer.isOpen()).toBe(true);
    expect(document.documentElement.dataset.pulseH5CanvasChat).toBe('half');
    drawer.destroy();
  });

  it('mounts a floating Pulse Agent trigger on Canvas that opens half-screen drawer and cleans up on destroy', () => {
    const dock = document.createElement('aside');
    dock.className = 'right-dock';
    dock.dataset.expanded = 'true';
    const chatPane = document.createElement('div');
    chatPane.className = 'right-dock__pane--chat right-dock__pane--active';
    dock.appendChild(chatPane);
    document.body.appendChild(dock);

    const drawer = createCanvasChatDrawer(() => 'ws-1', () => true);
    const trigger = document.querySelector<HTMLButtonElement>('[data-h5-action="open-canvas-agent"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toBe('');
    expect(trigger?.getAttribute('aria-label')).toBe('唤起 Pulse Agent');
    expect(trigger?.querySelector('img')?.getAttribute('src')).toBe('/icon.png');

    trigger?.click();
    expect(drawer.isOpen()).toBe(true);
    expect(document.documentElement.dataset.pulseH5CanvasChat).toBe('half');

    drawer.destroy();
    expect(document.querySelector('[data-h5-action="open-canvas-agent"]')).toBeNull();
  });

  function mountChatMenu(chatScope: 'workspace' | 'global') {
    const workspaces = [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }];
    const api = {
      store: {
        load: async (id: string) => ({
          ok: true,
          data: id === '__workspaces__' ? { workspaces, activeId: 'A' } : { nodes: [], edges: [] },
        }),
        save: async () => ({ ok: true }),
        onExternalUpdate: () => () => {},
      },
      agent: { listSessions: async () => ({ ok: true, sessions: [] }) },
      remoteVps: {},
    } as unknown as MobileApi;
    if (chatScope === 'workspace') writePendingWebNav({ workspaceId: 'A', chatScope, tab: 'chat' });
    else window.history.replaceState({}, '', '/?h5_scope=global&h5_tab=chat');
    const unmount = mountMobileWebShell(api, {
      role: 'editor',
      endpoint: 'https://example.test',
      clientId: 'mobile',
      senderName: 'Test',
      token: 'test',
    });
    const bar = document.querySelector<HTMLElement>('[data-h5-chat-topbar]')!;
    return {
      bar,
      menu: bar.querySelector<HTMLButtonElement>('[data-h5-action="open-drawer"]')!,
      plus: bar.querySelector<HTMLButtonElement>('[data-h5-action="chat-new"]')!,
      unmount,
    };
  }

  it('opens on the first tap, dismisses outside and routes + to the workspace selected in the drawer', async () => {
    document.body.innerHTML = `<aside class="right-dock">
      <div data-chat-surface="dock" data-chat-store="B" data-chat-title="Other">
        <button data-chat-action="new"></button>
      </div>
      <div data-chat-surface="dock" data-chat-store="A" data-chat-title="Release">
        <button data-chat-action="new"></button>
      </div>
    </aside>`;
    const createA = vi.fn();
    const createB = vi.fn();
    document.querySelector('[data-chat-store="A"] button')!.addEventListener('click', createA);
    document.querySelector('[data-chat-store="B"] button')!.addEventListener('click', createB);
    const confirm = (event: Event) => {
      (event as CustomEvent<H5WorkspaceSelection>).detail.confirmed = true;
    };
    window.addEventListener(H5_SELECT_WORKSPACE_EVENT, confirm);
    const { bar, menu, plus, unmount } = mountChatMenu('workspace');
    try {
      await vi.advanceTimersByTimeAsync(40);
      expect(bar.querySelector('[data-h5-chat-title]')?.textContent).toBe('Release');
      expect(document.querySelector('.pulse-h5-drawer')).toBeNull();
      menu.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      menu.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      menu.click();
      await vi.advanceTimersByTimeAsync(40);
      const backdrop = document.querySelector<HTMLElement>('.pulse-h5-drawer-backdrop.is-open')!;
      expect(backdrop.querySelector('[data-drawer-ws="A"].is-active')).toBeTruthy();
      backdrop.querySelector<HTMLInputElement>('.pulse-h5-drawer-search')!.click();
      expect(backdrop.classList.contains('is-open')).toBe(true);
      backdrop.click();
      await vi.advanceTimersByTimeAsync(300);
      expect(backdrop.isConnected).toBe(false);
      expect(document.documentElement.dataset.pulseH5Modal).toBeUndefined();
      plus.click();
      expect(createA).toHaveBeenCalledOnce();
      expect(createB).not.toHaveBeenCalled();

      menu.click();
      await vi.advanceTimersByTimeAsync(40);
      document.querySelector<HTMLButtonElement>('[data-drawer-ws="B"]')!.click();
      await vi.advanceTimersByTimeAsync(300);
      expect(document.querySelector('.pulse-h5-drawer')).toBeNull();
      expect(bar.querySelector('[data-h5-chat-scope-label]')?.textContent).toBe('Beta');
      plus.click();
      expect(createB).toHaveBeenCalledOnce();
      expect(createA).toHaveBeenCalledOnce();
      document.querySelector('[data-chat-store="B"]')!.remove();
      plus.click();
      expect(createA).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener(H5_SELECT_WORKSPACE_EVENT, confirm);
      unmount();
    }
  });

  it('opens the menu on an unresolved page without forwarding + to a mounted dock', async () => {
    document.body.innerHTML = `<div data-chat-surface="dock" data-chat-store="A">
      <button data-chat-action="new"></button>
    </div>
    <div data-chat-surface="page" data-chat-title="Previous">
      <button data-chat-action="new"></button>
    </div>`;
    const page = document.querySelector<HTMLElement>('[data-chat-surface="page"]')!;
    const dockClick = vi.fn();
    const create = vi.fn();
    document.querySelector('[data-chat-surface="dock"]')!.addEventListener('click', dockClick);
    page.querySelector('button')!.addEventListener('click', create);
    const { bar, menu, plus, unmount } = mountChatMenu('global');
    try {
      await vi.advanceTimersByTimeAsync(40);
      expect(bar.querySelector('[data-h5-chat-title]')?.textContent).toBe('');
      menu.click();
      await vi.advanceTimersByTimeAsync(40);
      const backdrop = document.querySelector<HTMLElement>('.pulse-h5-drawer-backdrop.is-open')!;
      expect(backdrop.querySelector('[data-drawer-ws="B"]')).toBeTruthy();
      backdrop.click();
      await vi.advanceTimersByTimeAsync(300);
      plus.click();
      page.dataset.chatStore = '';
      plus.click();
      expect(create).not.toHaveBeenCalled();
      expect(plus.disabled).toBe(true);
      page.dataset.chatStore = 'B';
      window.dispatchEvent(new Event(H5_CHAT_HEADER_CHANGE));
      expect(plus.disabled).toBe(false);
      expect(bar.querySelector('[data-h5-chat-scope-label][data-project]')).toBeTruthy();
      plus.click();
      expect(create).toHaveBeenCalledOnce();
      page.remove();
      plus.click();
      expect(dockClick).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });
});
