import { GLOBAL_CHAT_STORE_ID, scheduledTaskIdFromStoreId } from '../../../../shared/agent-chat';
import { H5_CHAT_HEADER_CHANGE } from './types';
import { writeH5UrlState } from './mobile/h5UrlState';
import { h5Copy } from './mobile/h5Copy';

export type MobileTab = 'inbox' | 'chat' | 'cards' | 'canvas';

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
  let touchStartX: number | null = null;
  let touchStartY: number | null = null;

  // Scroll-dismiss keyboard: vertical drag on messages while composer is focused blurs input smoothly
  // in both full-screen Chat tab and the Canvas half/full-screen chat drawer.
  const onTouchStart = (event: TouchEvent) => {
    if (event.touches.length !== 1 || window.innerWidth > 768) return;
    if (getActiveTab() !== 'chat' && !document.documentElement.dataset.pulseH5CanvasChat) return;
    const target = event.target as Element | null;
    if (!target?.closest('.chat-messages, .chat-empty-state')) return;
    touchStartX = event.touches[0].clientX;
    touchStartY = event.touches[0].clientY;
  };

  const onTouchMove = (event: TouchEvent) => {
    if (touchStartY === null || touchStartX === null || event.touches.length !== 1) return;
    const dx = Math.abs(event.touches[0].clientX - touchStartX);
    const dy = Math.abs(event.touches[0].clientY - touchStartY);
    if (dy < 30 || dy <= dx) return;
    touchStartX = null;
    touchStartY = null;
    const active = document.activeElement as HTMLElement | null;
    if (active && (active.isContentEditable || active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
      active.blur();
    }
  };

  const onTouchEnd = () => {
    touchStartX = null;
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

export function setMobileChatTitle(host: HTMLElement, value: string) {
  const title = host.querySelector<HTMLElement>('[data-h5-chat-title]')!;
  const label = host.querySelector<HTMLElement>('[data-h5-chat-scope-label]')!;
  title.textContent = value;
  const pill = title.closest<HTMLElement>('[data-h5-action="open-drawer"]');
  pill?.setAttribute('aria-label', h5Copy().pillLabel(value, label.textContent ?? ''));
}

/** Wires single-bar mobile Chat header actions to the active ChatPageTopbar or RightDock controls. */
export function bindChatTopbarActions(
  host: HTMLElement,
  activeWorkspace: () => string,
  workspaceName: (id: string) => string,
  cancelMention: () => void,
) {
  const title = host.querySelector<HTMLElement>('[data-h5-chat-title]')!;
  const label = host.querySelector<HTMLElement>('[data-h5-chat-scope-label]')!;
  // The page can show any project selected from history, independently of the canvas.
  const isPage = () => document.documentElement.dataset.pulseH5Global === 'true';
  function currentHeader() {
    if (isPage()) return document.querySelector<HTMLElement>('[data-chat-surface="page"]');
    const workspace = activeWorkspace();
    if (!workspace) return undefined;
    const docks = document.querySelectorAll<HTMLElement>('[data-chat-surface="dock"][data-chat-store]');
    return Array.from(docks).find(header => header.dataset.chatStore === workspace);
  }

  function refresh() {
    const data = currentHeader()?.dataset;
    const store = data?.chatStore;
    const project = store && store !== GLOBAL_CHAT_STORE_ID && !scheduledTaskIdFromStoreId(store);
    label.toggleAttribute('data-project', Boolean(project));
    if (create) create.disabled = isPage() && (!store || Boolean(scheduledTaskIdFromStoreId(store)));
    title.hidden = !store;
    const copy = h5Copy();
    if (!store) label.textContent = isPage() ? 'Pulse Agent' : workspaceName(activeWorkspace());
    else if (store === GLOBAL_CHAT_STORE_ID) label.textContent = copy.global;
    else if (scheduledTaskIdFromStoreId(store)) label.textContent = copy.scheduled;
    else label.textContent = data.chatWorkspace || workspaceName(store);
    label.title = label.textContent ?? '';
    // Narrow screens truncate the title; assistive tech still hears the full title and owner.
    setMobileChatTitle(host, store ? data.chatTitle ?? '' : '');
  }

  const create = host.querySelector<HTMLButtonElement>('[data-h5-action="chat-new"]');
  create?.addEventListener('click', () => {
    cancelMention();
    const header = currentHeader();
    if (!header?.dataset.chatStore) return;
    header.querySelector<HTMLButtonElement>('[data-chat-action="new"]')?.click();
  });
  window.addEventListener(H5_CHAT_HEADER_CHANGE, refresh);
  window.addEventListener('pulse-h5-tab-change', refresh);
  return {
    refresh,
    // After cross-host navigation the workspace is known before its dock mounts.
    // A global page can instead belong to a different project selected from history.
    storeId: () => currentHeader()?.dataset.chatStore ?? (isPage() ? undefined : activeWorkspace()),
    page() {
      const data = isPage() ? currentHeader()?.dataset : undefined;
      if (!data?.chatStore || !data.chatSession) return undefined;
      return { workspaceId: data.chatStore, sessionId: data.chatSession };
    },
    destroy() {
      window.removeEventListener(H5_CHAT_HEADER_CHANGE, refresh);
      window.removeEventListener('pulse-h5-tab-change', refresh);
    },
  };
}
