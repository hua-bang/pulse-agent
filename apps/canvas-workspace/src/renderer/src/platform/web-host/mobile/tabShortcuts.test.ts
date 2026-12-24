// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installTabShortcuts, renderMobileTabbarHtml } from './tabShortcuts';

import { renderMobileShellHtml } from '../mobileDrawer';

vi.mock('../../../i18n', () => {
  throw new Error('Mobile navigation must initialize without the React i18n entry');
});

const originalLang = document.documentElement.lang;
const languageKey = 'pulse-canvas.language';
const originalPreference = localStorage.getItem(languageKey);
const host = document.createElement('div');
let cleanup: () => void;

function mount(showToday = true) {
  host.innerHTML = renderMobileShellHtml({
    canCreateWorkspace: true,
    canEdit: true,
    showDuty: showToday,
    showInbox: true,
  });
  document.body.append(host);
  cleanup = installTabShortcuts(host);
  return Array.from(host.querySelectorAll<HTMLButtonElement>('[data-h5-tab], [data-h5-today-tab]'));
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

describe('mobile navigation (orb-free unified topbar)', () => {
  it('renders no floating nav orb or tabbar scrim', () => {
    expect(renderMobileTabbarHtml(true)).toBe('');
    mount();
    expect(host.querySelector('[data-h5-nav-orb]')).toBeNull();
    expect(host.querySelector('[data-h5-orb-trigger]')).toBeNull();
    expect(host.querySelector('[data-h5-orb-scrim]')).toBeNull();
  });

  it('uses browser language when storage is unavailable during startup', () => {
    document.documentElement.lang = 'en';
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('zh-TW');
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('Storage unavailable');
    });
    mount();
    const backChat = host.querySelector<HTMLElement>('[data-h5-cards-topbar] [data-h5-tab="chat"] [data-h5-tab-label]');
    expect(backChat?.textContent).toBe('对话');
  });

  it('syncs topbar labels and preserves Today badge/status across language changes', async () => {
    document.documentElement.lang = 'en';
    localStorage.setItem(languageKey, 'zh');
    mount(true);
    const today = host.querySelector<HTMLButtonElement>('[data-h5-today-tab]')!;
    const badge = today.querySelector<HTMLElement>('[data-h5-today-badge]')!;
    expect(badge.hidden).toBe(true);
    badge.hidden = false;
    badge.textContent = '99+';
    today.setAttribute('aria-label', 'Today · To do 104');
    await vi.waitFor(() => expect(today.getAttribute('aria-label')).toBe('今日 · 待处理 104'));

    document.documentElement.lang = 'en-US';
    await vi.waitFor(() => {
      const label = host.querySelector<HTMLElement>('[data-h5-cards-topbar] [data-h5-tab="chat"] [data-h5-tab-label]');
      expect(label?.textContent).toBe('Chat');
    });
    expect(today.getAttribute('aria-label')).toBe('Today · To do 104');
    expect(badge.textContent).toBe('99+');
    expect(badge.hidden).toBe(false);

    today.setAttribute('aria-label', 'Today · Status unknown');
    document.documentElement.lang = 'zh-CN';
    await vi.waitFor(() => expect(today.getAttribute('aria-label')).toBe('今日 · 状态未知'));
  });

  it('disconnects language updates on unmount', async () => {
    document.documentElement.lang = 'en-US';
    mount(false);
    expect(host.querySelector('[data-h5-today-tab]')).toBeNull();
    cleanup();
    document.documentElement.lang = 'zh-CN';
    await new Promise(resolve => setTimeout(resolve, 10));
    const label = host.querySelector<HTMLElement>('[data-h5-cards-topbar] [data-h5-tab="chat"] [data-h5-tab-label]');
    expect(label?.textContent).toBe('Chat');
  });
});
