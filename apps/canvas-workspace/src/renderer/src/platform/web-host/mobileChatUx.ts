import { writeH5UrlState } from './mobile/h5UrlState';

export type MobileTab = 'chat' | 'cards' | 'canvas';

/** Sync active H5 tab and chat scope onto document.documentElement dataset + event + URL. */
export function syncMobileModeDataset(
  activeTab: MobileTab,
  chatScope: 'global' | 'workspace',
  workspaceId?: string,
): void {
  document.documentElement.dataset.pulseH5Tab = activeTab;
  if (chatScope === 'global') {
    document.documentElement.dataset.pulseH5Global = 'true';
  } else {
    delete document.documentElement.dataset.pulseH5Global;
  }
  writeH5UrlState({ tab: activeTab, chatScope, workspaceId });
  window.dispatchEvent(new CustomEvent('pulse-h5-tab-change', { detail: activeTab }));
}

/**
 * Mobile H5 Chat UX enhancements layered over the shared React ChatMessages
 * component without modifying desktop chat code:
 * - Dragging/scrolling the message list dismisses the mobile soft keyboard.
 * - A floating frosted-glass scroll-to-bottom pill appears when scrolled up.
 * - Remembers the Cards scroll position across tab switches.
 */
export function bindMobileChatUx(
  host: HTMLElement,
  getActiveTab: () => MobileTab,
  switchTab: (tab: MobileTab) => void,
): () => void {
  host.querySelectorAll<HTMLButtonElement>('[data-h5-tab]').forEach((button) => {
    button.addEventListener('click', () => {
      const next = button.dataset.h5Tab as MobileTab | undefined;
      if (next && next !== getActiveTab()) switchTab(next);
    });
  });
  const cardsScroller = host.querySelector<HTMLElement>('.pulse-h5-card-scroll');
  let cardsScrollTop = 0;
  const rememberCardsScroll = () => {
    if (cardsScroller?.clientHeight && getActiveTab() === 'cards') {
      cardsScrollTop = cardsScroller.scrollTop;
    }
  };
  cardsScroller?.addEventListener('scroll', rememberCardsScroll, { passive: true });
  let tabFrame = 0;
  let touchStartY: number | null = null;

  // Scroll-dismiss keyboard: dragging messages while composer is focused blurs input smoothly
  // in both full-screen Chat tab and the Canvas half/full-screen chat drawer.
  const onTouchStart = (event: TouchEvent) => {
    if (event.touches.length !== 1) return;
    const target = event.target as Element | null;
    if (!target?.closest('.chat-messages')) return;
    touchStartY = event.touches[0].clientY;
  };

  const onTouchMove = (event: TouchEvent) => {
    if (touchStartY === null || event.touches.length !== 1) return;
    if (Math.abs(event.touches[0].clientY - touchStartY) < 12) return;
    touchStartY = null;
    const active = document.activeElement as HTMLElement | null;
    if (active && (active.isContentEditable || active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
      active.blur();
    }
  };

  const onTouchEnd = () => {
    touchStartY = null;
  };

  const onTabChange = () => {
    window.cancelAnimationFrame(tabFrame);
    tabFrame = window.requestAnimationFrame(() => {
      if (getActiveTab() === 'cards' && cardsScroller) {
        cardsScroller.scrollTop = cardsScrollTop;
      }
    });
  };

  window.addEventListener('touchstart', onTouchStart, { passive: true });
  window.addEventListener('touchmove', onTouchMove, { passive: true });
  window.addEventListener('touchend', onTouchEnd, { passive: true });
  window.addEventListener('pulse-h5-tab-change', onTabChange);

  return () => {
    window.cancelAnimationFrame(tabFrame);
    cardsScroller?.removeEventListener('scroll', rememberCardsScroll);
    window.removeEventListener('touchstart', onTouchStart);
    window.removeEventListener('touchmove', onTouchMove);
    window.removeEventListener('touchend', onTouchEnd);
    window.removeEventListener('pulse-h5-tab-change', onTabChange);
  };
}

/** Wires single-bar mobile Chat header actions to the active ChatPageTopbar or RightDock controls. */
export function bindChatTopbarActions(host: HTMLElement, cancelMention?: () => void): void {
  const isGlobal = () => document.documentElement.dataset.pulseH5Global === 'true';
  const historyBtn = host.querySelector<HTMLButtonElement>('[data-h5-action="chat-history"]');
  // Prevent outside-click listeners from closing the session menu before our toggle click fires.
  historyBtn?.addEventListener('mousedown', (e) => e.stopPropagation());
  historyBtn?.addEventListener('pointerdown', (e) => e.stopPropagation());
  historyBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    cancelMention?.();
    const selector = isGlobal()
      ? '.chat-page-topbar [aria-controls="chat-page-session-rail"]'
      : '.right-dock .chat-panel-header .chat-panel-title-btn, .right-dock .chat-panel-header button[aria-expanded]';
    document.querySelector<HTMLButtonElement>(selector)?.click();
  });
  host.querySelector<HTMLButtonElement>('[data-h5-action="chat-new"]')?.addEventListener('click', () => {
    cancelMention?.();
    const scope = isGlobal() ? '.chat-page-topbar' : '.right-dock .chat-panel-header';
    const btns = document.querySelectorAll<HTMLButtonElement>(`${scope} .chat-panel-action-btn`);
    btns[btns.length - 1]?.click();
  });
}
