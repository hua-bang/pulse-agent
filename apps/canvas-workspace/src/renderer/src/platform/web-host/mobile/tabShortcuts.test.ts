// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installTabShortcuts, renderMobileTabbarHtml } from './tabShortcuts';

vi.mock('../../../i18n', () => {
  throw new Error('Mobile navigation must initialize without the React i18n entry');
});

const originalLang = document.documentElement.lang;
const languageKey = 'pulse-canvas.language';
const originalPreference = localStorage.getItem(languageKey);
const host = document.createElement('div');
let cleanup: () => void;

function mount(showToday = true) {
  host.innerHTML = renderMobileTabbarHtml(showToday);
  document.body.append(host);
  cleanup = installTabShortcuts(host);
  return Array.from(host.querySelectorAll<HTMLButtonElement>('button.pulse-h5-tab'));
}

afterEach(() => {
  cleanup?.();
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.documentElement.lang = originalLang;
  if (originalPreference === null) localStorage.removeItem(languageKey);
  else localStorage.setItem(languageKey, originalPreference);
});

describe('mobile navigation', () => {
  it('uses browser language when storage is unavailable during startup', () => {
    document.documentElement.lang = 'en';
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-TW');
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('Storage unavailable');
    });
    expect(mount()[0].textContent).toBe('对话');
  });

  it('uses the saved language before React mounts and preserves Today state across language changes', async () => {
    document.documentElement.lang = 'en';
    localStorage.setItem(languageKey, 'zh');
    const tabs = mount();
    const labels = () => tabs.map(button => button.querySelector('span')?.textContent);
    expect(labels()).toEqual(['对话', '今日', '卡片', '画布']);
    const today = tabs[1];
    expect(today.hasAttribute('data-h5-today-tab')).toBe(true);
    expect(today.hasAttribute('data-h5-tab')).toBe(false);
    const badge = today.querySelector<HTMLElement>('[data-h5-today-badge]')!;
    expect(badge.hidden).toBe(true);
    badge.hidden = false;
    badge.textContent = '99+';
    today.setAttribute('aria-label', 'Today · To do 104');
    await vi.waitFor(() => expect(today.getAttribute('aria-label')).toBe('今日 · 待处理 104'));
    today.setAttribute('aria-current', 'page');
    today.focus();
    document.documentElement.lang = 'en-US';
    await vi.waitFor(() => expect(labels()).toEqual(['Chat', 'Today', 'Cards', 'Canvas']));
    expect(host.querySelector('nav')?.getAttribute('aria-label')).toBe('Mobile navigation');
    expect(today.getAttribute('aria-label')).toBe('Today · To do 104');
    expect(today.getAttribute('aria-current')).toBe('page');
    expect(document.activeElement).toBe(today);
    expect(today.querySelector('[data-h5-today-badge]')).toBe(badge);
    expect(badge.textContent).toBe('99+');
    expect(badge.hidden).toBe(false);

    today.setAttribute('aria-label', 'Today · Status unknown');
    document.documentElement.lang = 'zh-CN';
    await vi.waitFor(() => expect(today.getAttribute('aria-label')).toBe('今日 · 状态未知'));
    expect(host.querySelector('nav')?.getAttribute('aria-label')).toBe('移动端导航');
  });

  it('supports three tabs and disconnects language updates on unmount', async () => {
    document.documentElement.lang = 'en-US';
    const tabs = mount(false);
    expect(tabs.map(button => button.dataset.h5Tab)).toEqual(['chat', 'cards', 'canvas']);
    cleanup();
    document.documentElement.lang = 'zh-CN';
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(tabs[0].textContent).toBe('Chat');
  });

  it('leaves native activation and context keys alone after holds and slides on every tab', () => {
    vi.useFakeTimers();
    const tabs = mount();
    for (const button of tabs) {
      expect(button.type).toBe('button');
      expect(button.tabIndex).toBe(0);
      expect(button.hasAttribute('aria-haspopup')).toBe(false);
      expect(button.hasAttribute('aria-description')).toBe(false);
      const click = vi.fn();
      button.addEventListener('click', click);
      for (const key of ['Enter', ' ', 'ContextMenu', 'F10']) {
        const event = new KeyboardEvent('keydown', {
          key,
          shiftKey: key === 'F10',
          bubbles: true,
          cancelable: true,
        });
        expect(button.dispatchEvent(event)).toBe(true);
      }
      for (const slide of [false, true]) {
        const pointer = (type: string, clientX: number) => {
          const event = new PointerEvent(type, { bubbles: true, clientX, pointerId: 1, isPrimary: true });
          if (!event.isPrimary) Object.defineProperty(event, 'isPrimary', { value: true });
          button.dispatchEvent(event);
        };
        pointer('pointerdown', 0);
        if (slide) pointer('pointermove', 50);
        vi.advanceTimersByTime(800);
        expect(host.querySelector('[role="menu"]')).toBeNull();
        expect(click).not.toHaveBeenCalled();
        pointer('pointerup', slide ? 50 : 0);
        button.click();
        expect(click).toHaveBeenCalledTimes(1);
        click.mockClear();
      }
    }
  });

  it('expands the Pulse logo floating orb on tap and auto-collapses on tab selection or scrim tap', () => {
    const tabs = mount();
    const orb = host.querySelector<HTMLElement>('[data-h5-nav-orb]')!;
    const trigger = host.querySelector<HTMLButtonElement>('[data-h5-orb-trigger]')!;
    const scrim = host.querySelector<HTMLElement>('[data-h5-orb-scrim]')!;

    expect(trigger.querySelector('img')?.getAttribute('src')).toBe('/icon.png');
    expect(orb.classList.contains('is-expanded')).toBe(false);

    trigger.click();
    expect(orb.classList.contains('is-expanded')).toBe(true);
    expect(scrim.classList.contains('is-open')).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    tabs[0].click();
    expect(orb.classList.contains('is-expanded')).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    trigger.click();
    expect(orb.classList.contains('is-expanded')).toBe(true);
    scrim.click();
    expect(orb.classList.contains('is-expanded')).toBe(false);
  });
});
