// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindChatTopbarActions } from '../mobileChatUx';
import { H5_EXIT_GLOBAL_CHAT_EVENT } from '../types';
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

  it('toggles workspace chat session menu from H5 topbar history button without outside-click race', () => {
    delete document.documentElement.dataset.pulseH5Global;
    const outsideMouseDown = vi.fn();
    document.addEventListener('mousedown', outsideMouseDown);

    const titleClick = vi.fn();
    const dock = document.createElement('aside');
    dock.className = 'right-dock';
    dock.innerHTML = '<div class="chat-panel-header"><button class="chat-panel-title-btn" aria-expanded="false">Chat</button></div>';
    dock.querySelector('.chat-panel-title-btn')!.addEventListener('click', titleClick);
    document.body.appendChild(dock);

    const host = document.createElement('div');
    host.innerHTML = '<button data-h5-action="chat-history"></button>';
    document.body.appendChild(host);

    bindChatTopbarActions(host);
    const historyBtn = host.querySelector<HTMLButtonElement>('[data-h5-action="chat-history"]')!;
    historyBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    historyBtn.click();

    expect(outsideMouseDown).not.toHaveBeenCalled();
    expect(titleClick).toHaveBeenCalledTimes(1);
    document.removeEventListener('mousedown', outsideMouseDown);
  });
});
