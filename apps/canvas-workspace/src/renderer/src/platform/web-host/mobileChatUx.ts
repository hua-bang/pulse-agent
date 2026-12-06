export type MobileTab = 'chat' | 'cards' | 'canvas';

/** Sync active H5 tab and chat scope onto document.documentElement dataset + event. */
export function syncMobileModeDataset(activeTab: MobileTab, chatScope: 'global' | 'workspace'): void {
  document.documentElement.dataset.pulseH5Tab = activeTab;
  if (chatScope === 'global') {
    document.documentElement.dataset.pulseH5Global = 'true';
  } else {
    delete document.documentElement.dataset.pulseH5Global;
  }
  window.dispatchEvent(new CustomEvent('pulse-h5-tab-change', { detail: activeTab }));
}

/**
 * Mobile H5 Chat UX enhancements layered over the shared React ChatMessages
 * component without modifying desktop chat code:
 * - Dragging/scrolling the message list dismisses the mobile soft keyboard.
 * - A floating frosted-glass scroll-to-bottom pill appears when scrolled up.
 * - Remembers scroll positions for Chat & Cards across tab switches.
 */
export function bindMobileChatUx(
  host: HTMLElement,
  getActiveTab: () => MobileTab,
): () => void {
  const scrollBtn = document.createElement('button');
  scrollBtn.type = 'button';
  scrollBtn.className = 'pulse-h5-scroll-bottom-btn';
  scrollBtn.setAttribute('aria-label', '回到底部');
  scrollBtn.innerHTML =
    '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
    + '<path d="M8 3.5v9M4.2 8.8L8 12.6l3.8-3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'
    + '</svg>';
  host.appendChild(scrollBtn);

  const findChatScroller = (): HTMLElement | null =>
    document.querySelector<HTMLElement>('.chat-page .chat-messages, .right-dock .chat-messages');

  const findCardsScroller = (): HTMLElement | null =>
    host.querySelector<HTMLElement>('[data-h5-view="cards"]');

  const savedScroll: { chat: number | null; cards: number | null } = { chat: null, cards: null };
  let lastTab: 'chat' | 'cards' | 'canvas' = getActiveTab();
  let touchStartY: number | null = null;
  let boundScroller: HTMLElement | null = null;

  const updateScrollBtn = () => {
    const scroller = findChatScroller();
    if (!scroller || getActiveTab() !== 'chat' || window.innerWidth > 768) {
      scrollBtn.classList.remove('is-visible');
      return;
    }
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    scrollBtn.classList.toggle('is-visible', distance > 120);
  };

  const attachScroller = () => {
    const next = findChatScroller();
    if (next === boundScroller) return;
    if (boundScroller) boundScroller.removeEventListener('scroll', updateScrollBtn);
    boundScroller = next;
    if (boundScroller) boundScroller.addEventListener('scroll', updateScrollBtn, { passive: true });
    updateScrollBtn();
  };

  scrollBtn.addEventListener('click', () => {
    const scroller = findChatScroller();
    if (!scroller) return;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
  });

  // Scroll-dismiss keyboard: dragging messages while composer is focused blurs input smoothly.
  const onTouchStart = (event: TouchEvent) => {
    if (getActiveTab() !== 'chat' || event.touches.length !== 1) return;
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

  const onTabChange = (event: Event) => {
    const nextTab = (event as CustomEvent<'chat' | 'cards' | 'canvas'>).detail;
    if (lastTab === 'chat') {
      const scroller = findChatScroller();
      if (scroller) savedScroll.chat = scroller.scrollTop;
    } else if (lastTab === 'cards') {
      const scroller = findCardsScroller();
      if (scroller) savedScroll.cards = scroller.scrollTop;
    }
    lastTab = nextTab;
    window.requestAnimationFrame(() => {
      attachScroller();
      if (nextTab === 'chat' && savedScroll.chat !== null) {
        const scroller = findChatScroller();
        if (scroller) scroller.scrollTop = savedScroll.chat;
      } else if (nextTab === 'cards' && savedScroll.cards !== null) {
        const scroller = findCardsScroller();
        if (scroller) scroller.scrollTop = savedScroll.cards;
      }
      updateScrollBtn();
    });
  };

  // Re-attach if React mounts/swaps the .chat-messages container after workspace/scope switches.
  const observer = new MutationObserver(() => attachScroller());
  observer.observe(document.body, { childList: true, subtree: true });
  attachScroller();

  window.addEventListener('touchstart', onTouchStart, { passive: true });
  window.addEventListener('touchmove', onTouchMove, { passive: true });
  window.addEventListener('touchend', onTouchEnd, { passive: true });
  window.addEventListener('pulse-h5-tab-change', onTabChange);

  return () => {
    observer.disconnect();
    if (boundScroller) boundScroller.removeEventListener('scroll', updateScrollBtn);
    window.removeEventListener('touchstart', onTouchStart);
    window.removeEventListener('touchmove', onTouchMove);
    window.removeEventListener('touchend', onTouchEnd);
    window.removeEventListener('pulse-h5-tab-change', onTabChange);
    scrollBtn.remove();
  };
}

/** Wires single-bar mobile Chat header actions to the active ChatPageTopbar or RightDock controls. */
export function bindChatTopbarActions(host: HTMLElement): void {
  const isGlobal = () => document.documentElement.dataset.pulseH5Global === 'true';
  const historyBtn = host.querySelector<HTMLButtonElement>('[data-h5-action="chat-history"]');
  // Prevent outside-click listeners from closing the session menu before our toggle click fires.
  historyBtn?.addEventListener('mousedown', (e) => e.stopPropagation());
  historyBtn?.addEventListener('pointerdown', (e) => e.stopPropagation());
  historyBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const selector = isGlobal()
      ? '.chat-page-topbar [aria-controls="chat-page-session-rail"]'
      : '.right-dock .chat-panel-header .chat-panel-title-btn, .right-dock .chat-panel-header button[aria-expanded]';
    document.querySelector<HTMLButtonElement>(selector)?.click();
  });
  host.querySelector<HTMLButtonElement>('[data-h5-action="chat-new"]')?.addEventListener('click', () => {
    const scope = isGlobal() ? '.chat-page-topbar' : '.right-dock .chat-panel-header';
    const btns = document.querySelectorAll<HTMLButtonElement>(`${scope} .chat-panel-action-btn`);
    btns[btns.length - 1]?.click();
  });
}
