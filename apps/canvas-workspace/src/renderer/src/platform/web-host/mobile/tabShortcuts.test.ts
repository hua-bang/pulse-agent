// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTabShortcuts, renderMobileTabbarHtml } from './tabShortcuts';

let host: HTMLElement;
let cleanup: () => void;
const clicks: string[] = [];

function control(parent: string, action: string) {
  return `<div ${parent}><button type="button" data-h5-action="${action}"></button></div>`;
}

function mount(showToday = true, cards: [string, string][] = [['n1', 'Roadmap'], ['n2', 'Release notes']]) {
  host = document.createElement('div');
  host.innerHTML = `
    ${control('data-h5-chat-topbar', 'open-drawer')}
    ${control('data-h5-canvas-topbar', 'open-drawer')}
    <div data-h5-view="cards"><input id="pulse-h5-search" />
      <div data-h5-cards>${cards.map(([id, title]) => `<button type="button" data-h5-node="${id}"><span class="pulse-h5-card-title">${title}</span></button>`).join('')}</div>
      <button type="button" data-h5-action="quick-create"></button></div>
    ${renderMobileTabbarHtml(showToday)}`;
  host.querySelector('[data-h5-chat-topbar]')!.insertAdjacentHTML('beforeend', '<button type="button" data-h5-action="chat-new"></button>');
  document.body.append(host);
  for (const button of host.querySelectorAll<HTMLButtonElement>('button')) {
    button.addEventListener('click', () => {
      const where = button.closest('[data-h5-chat-topbar]') ? 'chat:' : button.closest('[data-h5-canvas-topbar]') ? 'canvas:' : '';
      const name = button.dataset.h5Action ?? button.dataset.h5Tab
        ?? (button.dataset.h5Node ? `card:${button.dataset.h5Node}` : undefined)
        ?? (button.dataset.h5TodayTab !== undefined ? 'today-tab' : 'item');
      clicks.push(where + name);
    });
  }
  cleanup = installTabShortcuts(host);
}

const tab = (selector: string) => host.querySelector<HTMLButtonElement>(`.pulse-h5-tabbar ${selector}`)!;

function pointer(type: string, target: EventTarget, x = 10, y = 10) {
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true, button: 0 });
  // Some DOM shims ignore isPrimary in the init dictionary.
  if (!event.isPrimary) Object.defineProperty(event, 'isPrimary', { value: true });
  target.dispatchEvent(event);
}

function longPress(button: HTMLButtonElement) {
  pointer('pointerdown', button);
  vi.advanceTimersByTime(480);
  pointer('pointerup', button);
  button.click();
}

describe('H5 bottom bar', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clicks.length = 0;
    document.documentElement.dataset.pulseH5Tab = 'chat';
  });

  afterEach(() => {
    cleanup?.();
    host?.remove();
    vi.useRealTimers();
    delete document.documentElement.dataset.pulseH5Tab;
  });

  it('renders four tabs, with Today outside the view tabs and a hidden badge', () => {
    mount();
    const tabs = Array.from(host.querySelectorAll<HTMLButtonElement>('.pulse-h5-tabbar .pulse-h5-tab'));
    expect(tabs.map(button => button.textContent?.trim())).toEqual(['对话', '今日', '卡片', '画布']);
    const today = tab('[data-h5-today-tab]');
    expect(today.classList.contains('pulse-h5-tab')).toBe(true);
    expect(today.hasAttribute('data-h5-tab')).toBe(false);
    expect(today.querySelector<HTMLElement>('span[data-h5-today-badge]')?.hidden).toBe(true);
  });

  it('omits Today when the role cannot use tasks', () => {
    mount(false);
    expect(host.querySelector('[data-h5-today-tab]')).toBeNull();
    expect(host.querySelectorAll('.pulse-h5-tabbar .pulse-h5-tab')).toHaveLength(3);
  });

  it('keeps a short tap as a normal tab tap', () => {
    mount();
    const cards = tab('[data-h5-tab="cards"]');
    pointer('pointerdown', cards);
    vi.advanceTimersByTime(300);
    pointer('pointerup', cards);
    cards.click();
    expect(clicks).toEqual(['cards']);
    expect(host.querySelector('.pulse-h5-tab-menu')).toBeNull();
  });

  it('opens Chat shortcuts on long press and swallows the release tap', () => {
    mount();
    longPress(tab('[data-h5-tab="chat"]'));
    const items = Array.from(host.querySelectorAll<HTMLButtonElement>('.pulse-h5-tab-menu [role="menuitem"]'));
    expect(items.map(item => item.textContent)).toEqual(['最近会话', '新建对话']);
    expect(clicks).toEqual([]);
    items[0].click();
    expect(clicks).toEqual(['chat:open-drawer']);
    expect(host.querySelector('.pulse-h5-tab-menu')).toBeNull();
  });

  it('starts a new chat only after the chat header is ready', () => {
    mount();
    document.documentElement.dataset.pulseH5Tab = 'canvas';
    longPress(tab('[data-h5-tab="chat"]'));
    host.querySelectorAll<HTMLButtonElement>('.pulse-h5-tab-menu [role="menuitem"]')[1].click();
    // The real tab click switches the view; here the test switches it.
    expect(clicks).toEqual(['chat']);
    document.documentElement.dataset.pulseH5Tab = 'chat';
    const header = document.createElement('div');
    header.dataset.chatSurface = 'page';
    header.dataset.chatStore = '__global_chat__';
    document.body.append(header);
    vi.advanceTimersByTime(50);
    expect(clicks).toEqual(['chat', 'chat:chat-new']);
    header.remove();
  });

  it('runs Today through its own button exactly once and still swallows the release tap', () => {
    mount();
    longPress(tab('[data-h5-today-tab]'));
    expect(clicks).toEqual(['today-tab']);
    longPress(tab('[data-h5-tab="canvas"]'));
    expect(clicks).toEqual(['today-tab', 'canvas:open-drawer']);
  });

  it('opens real cards from the Cards shortcut, then search and creation', () => {
    mount(true, [['n1', 'Roadmap'], ['n2', 'Release notes'], ['n3', 'C'], ['n4', 'D'], ['n5', 'E']]);
    document.documentElement.dataset.pulseH5Tab = 'chat';
    longPress(tab('[data-h5-tab="cards"]'));
    const items = Array.from(host.querySelectorAll<HTMLButtonElement>('.pulse-h5-tab-menu [role="menuitem"]'));
    expect(items.map(item => item.textContent)).toEqual(['Roadmap', 'Release notes', 'C', 'D', '搜索卡片', '新建卡片']);
    items[1].click();
    // Switches to Cards through the real tab, then taps the card itself.
    expect(clicks).toEqual(['cards', 'card:n2']);
  });

  it('offers only search and creation when the grid has no cards', () => {
    mount(true, []);
    longPress(tab('[data-h5-tab="cards"]'));
    const items = Array.from(host.querySelectorAll<HTMLButtonElement>('.pulse-h5-tab-menu [role="menuitem"]'));
    expect(items.map(item => item.textContent)).toEqual(['搜索卡片', '新建卡片']);
  });

  it('cancels on a slide and does not let the release tap switch tabs', () => {
    mount();
    const canvas = tab('[data-h5-tab="canvas"]');
    pointer('pointerdown', canvas, 10, 10);
    pointer('pointermove', canvas, 30, 10);
    vi.advanceTimersByTime(600);
    pointer('pointerup', canvas, 30, 10);
    canvas.click();
    expect(clicks).toEqual([]);
    expect(canvas.classList.contains('is-pressing')).toBe(false);
    // The next real tap works again.
    pointer('pointerdown', canvas);
    pointer('pointerup', canvas);
    canvas.click();
    expect(clicks).toEqual(['canvas']);
  });

  it('expires the swallow window so a later tap is never lost', () => {
    mount();
    const cards = tab('[data-h5-tab="cards"]');
    pointer('pointerdown', cards, 10, 10);
    pointer('pointermove', cards, 10, 40);
    pointer('pointerup', cards, 10, 40);
    vi.advanceTimersByTime(700);
    cards.click();
    expect(clicks).toEqual(['cards']);
  });

  it('opens the menu from the keyboard and closes it with Escape', () => {
    mount();
    const chat = tab('[data-h5-tab="chat"]');
    chat.focus();
    chat.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
    const menu = host.querySelector<HTMLElement>('.pulse-h5-tab-menu')!;
    expect(document.activeElement?.textContent).toBe('最近会话');
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(host.querySelector('.pulse-h5-tab-menu')).toBeNull();
    expect(document.activeElement).toBe(chat);
  });

  it('closes the menu on an outside tap and stops listening after cleanup', () => {
    mount();
    longPress(tab('[data-h5-tab="chat"]'));
    pointer('pointerdown', document.body);
    expect(host.querySelector('.pulse-h5-tab-menu')).toBeNull();
    cleanup();
    longPress(tab('[data-h5-tab="chat"]'));
    expect(host.querySelector('.pulse-h5-tab-menu')).toBeNull();
    expect(clicks).toEqual(['chat']);
  });
});
