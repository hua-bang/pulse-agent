import type { RecentOptions } from './mobile/recentSessions';
import { bindProjectPicker } from './mobile/drawer/projectPicker';
import type { CanvasNode } from '../../../../shared/canvas';
import type { MobileTab } from './mobileChatUx';
import {
  H5_ICONS,
  escapeHtml,
  nodeTypeLabel,
  type MobileWorkspaceFolder,
  type MobileWorkspaceItem,
} from './mobileCardsRender';

import { renderMobileTodaySheetHtml } from './mobile/dutyCenter';
import { armTwoTapConfirm, showH5ActionToast } from './mobile/h5SafeDelete';
import { renderDrawer } from './mobile/drawer/markup';
import { h5Copy } from './mobile/h5Copy';
import { renderMobileTabbarHtml } from './mobile/tabShortcuts';

const DRAWER_ID = 'pulse-h5-drawer-backdrop';
const NODE_SHEET_ID = 'pulse-h5-node-sheet-backdrop';
let openModalCount = 0;

function syncModalScrollLock(): void {
  if (openModalCount > 0) {
    document.documentElement.dataset.pulseH5Modal = 'true';
  } else {
    delete document.documentElement.dataset.pulseH5Modal;
  }
}

/**
 * Mounts a backdrop + sliding panel with spring enter/exit transitions,
 * background scroll lock, and finger-tracking swipe-to-dismiss (`x` = swipe left
 * for drawers, `y` = swipe down for bottom sheets).
 */
export function mountAnimatedBackdrop(
  backdrop: HTMLElement,
  panel: HTMLElement | null,
  axis: 'x' | 'y',
  onClose?: () => void,
): () => void {
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (panel) {
    if (!panel.hasAttribute('role')) panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    if (!panel.hasAttribute('tabindex')) panel.setAttribute('tabindex', '-1');
  }
  document.body.appendChild(backdrop);
  openModalCount += 1;
  syncModalScrollLock();
  window.requestAnimationFrame(() => {
    if (closed) return;
    backdrop.classList.add('is-open');
    panel?.focus({ preventScroll: true });
  });

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    onClose?.();
    openModalCount = Math.max(0, openModalCount - 1);
    syncModalScrollLock();
    backdrop.classList.remove('is-open');
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const cleanup = () => {
      const shouldRestoreFocus = typeof document !== 'undefined' && backdrop.contains(document.activeElement);
      backdrop.remove();
      if (shouldRestoreFocus && previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
    if (reduced) cleanup();
    else window.setTimeout(cleanup, 230);
  };

  backdrop.onkeydown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  if (panel) {
    let startX = 0;
    let startY = 0;
    let delta = 0;
    let dragging = false;

    panel.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      delta = 0;
      dragging = false;
    }, { passive: true });

    panel.addEventListener('touchmove', (e) => {
      if (e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (!dragging) {
        if (axis === 'x' && dx < -10 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          dragging = true;
          panel.style.transition = 'none';
        } else if (axis === 'y' && dy > 10 && Math.abs(dy) > Math.abs(dx) * 1.2 && panel.scrollTop <= 0) {
          dragging = true;
          panel.style.transition = 'none';
        } else {
          return;
        }
      }
      delta = axis === 'x' ? Math.min(0, dx) : Math.max(0, dy);
      panel.style.transform = axis === 'x'
        ? `translate3d(${delta}px, 0, 0)`
        : `translate3d(0, ${delta}px, 0)`;
    }, { passive: true });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      panel.style.transition = '';
      panel.style.transform = '';
      if (Math.abs(delta) > 72) close();
      delta = 0;
    };
    panel.addEventListener('touchend', endDrag, { passive: true });
    panel.addEventListener('touchcancel', endDrag, { passive: true });
  }

  return close;
}

/** Show a lightweight floating toast at the top of the mobile screen. */
export function showH5Toast(message: string): void {
  showH5ActionToast(message);
}

export interface MobileDrawerOptions extends RecentOptions {
  globalLabel?: string;
  workspaces: readonly MobileWorkspaceItem[];
  folders?: readonly MobileWorkspaceFolder[];
  activeWorkspaceId: string;
  usesGlobalChat: boolean;
  isGlobalActive?: boolean;
  canCreateWorkspace: boolean;
  peerCount: number;
  currentEndpoint?: string;
  savedWorkspaces?: ReadonlyArray<{ workspaceId: string; endpoint: string; shareLabel?: string }>;
  deviceLabels?: ReadonlyMap<string, string>;
  primaryHostHtml?: string;
  onPrimaryHostAction?: (action: 'bind' | 'return' | 'unbind' | 'switch') => void;
  onNewChat?: () => void;
  onSelectGlobal: () => void;
  onToday?: () => void;
  onSelectWorkspace: (id: string) => void;
  onRemoveWorkspace?: (id: string) => void;
  onCreateWorkspace: () => void;
  onJoinShared: () => void;
  onOpenMenu: () => void;
}

/** Open the left slide-out drawer for switching Global Agent / workspaces / connection menu. */
export function openMobileDrawer(opts: MobileDrawerOptions): () => void {
  document.getElementById(DRAWER_ID)?.remove();
  const backdrop = document.createElement('div');
  backdrop.id = DRAWER_ID;
  backdrop.className = 'pulse-h5-drawer-backdrop';
  backdrop.innerHTML = renderDrawer(opts);
  const controller = new AbortController();
  const panel = backdrop.querySelector<HTMLElement>('.pulse-h5-drawer')!;
  const close = mountAnimatedBackdrop(backdrop, panel, 'x', () => controller.abort());
  bindProjectPicker(panel, opts, close, controller.signal);
  backdrop.querySelector('[data-drawer-close]')?.addEventListener('click', close);
  backdrop.querySelector('[data-drawer-switch-host]')?.addEventListener('click', () => { close(); opts.onPrimaryHostAction?.('switch'); });
  backdrop.querySelector('[data-drawer-bind-primary]')?.addEventListener('click', () => { close(); opts.onPrimaryHostAction?.('bind'); });
  backdrop.querySelector('[data-drawer-return-primary]')?.addEventListener('click', () => { close(); opts.onPrimaryHostAction?.('return'); });
  backdrop.querySelector('[data-drawer-unbind-primary]')?.addEventListener('click', () => { close(); opts.onPrimaryHostAction?.('unbind'); });
  backdrop.querySelectorAll('[data-drawer-action="global"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      close();
      opts.onSelectGlobal();
    });
  });
  backdrop.querySelector('[data-drawer-action="today"]')?.addEventListener('click', () => {
    close();
    opts.onToday?.();
  });
  backdrop.querySelectorAll<HTMLButtonElement>('[data-drawer-ws]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.drawerWs;
      if (id) opts.onSelectWorkspace(id);
    });
  });
  backdrop.querySelectorAll<HTMLButtonElement>('[data-drawer-remove-ws]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!armTwoTapConfirm(btn, h5Copy().removeConfirm)) return;
      const id = btn.dataset.drawerRemoveWs;
      btn.disabled = true;
      close();
      if (id) opts.onRemoveWorkspace?.(id);
    });
  });
  backdrop.querySelector('[data-drawer-action="new-ws"]')?.addEventListener('click', () => {
    close();
    opts.onCreateWorkspace();
  });
  backdrop.querySelector('[data-drawer-action="join-ws"]')?.addEventListener('click', () => {
    close();
    opts.onJoinShared();
  });
  backdrop.querySelector('[data-drawer-action="more"]')?.addEventListener('click', () => {
    close();
    opts.onOpenMenu();
  });
  return close;
}

export interface CanvasNodeSheetOptions {
  node: CanvasNode;
  canEdit: boolean;
  onOpenReader: () => void;
  onFullscreen?: () => void;
  onAskAgent?: () => void;
  onDelete: () => void;
}

/** Bottom action sheet shown when tapping a canvas node header on mobile. */
export function openCanvasNodeSheet(opts: CanvasNodeSheetOptions): void {
  document.getElementById(NODE_SHEET_ID)?.remove();
  const backdrop = document.createElement('div');
  backdrop.id = NODE_SHEET_ID;
  backdrop.className = 'pulse-h5-sheet-backdrop';

  const copy = h5Copy();
  const isTerminalNode = opts.node.type === 'agent' || opts.node.type === 'terminal';
  const primaryLabel = isTerminalNode ? copy.openTerminal : copy.readOrEdit;
  backdrop.innerHTML = `
    <div class="pulse-h5-sheet" role="dialog" aria-label="${copy.nodeActions}">
      <div class="pulse-h5-sheet-handle" aria-hidden="true"></div>
      <div class="pulse-h5-sheet-head">
        <span class="pulse-h5-sheet-title">${escapeHtml(opts.node.title || copy.untitledNode)} · ${escapeHtml(nodeTypeLabel(opts.node.type))}</span>
        <button type="button" class="pulse-h5-sheet-close" data-ns-close aria-label="${copy.close}">${H5_ICONS.close}</button>
      </div>
      <div class="pulse-h5-node-sheet-actions">
        <button type="button" class="pulse-h5-menu-btn" data-ns-action="read">${primaryLabel}</button>
        ${opts.onFullscreen ? `<button type="button" class="pulse-h5-menu-btn" data-ns-action="fullscreen">${copy.fullscreen}</button>` : ''}
        ${opts.onAskAgent ? `<button type="button" class="pulse-h5-menu-btn" data-ns-action="ask">${copy.askAgent}</button>` : ''}
        ${opts.canEdit ? `<button type="button" class="pulse-h5-menu-btn pulse-h5-menu-btn--danger" data-ns-action="delete">${copy.deleteNode}</button>` : ''}
      </div>
    </div>
  `;

  const close = mountAnimatedBackdrop(backdrop, backdrop.querySelector<HTMLElement>('.pulse-h5-sheet'), 'y');
  backdrop.querySelector('[data-ns-close]')?.addEventListener('click', close);
  backdrop.querySelector('[data-ns-action="read"]')?.addEventListener('click', () => {
    close();
    opts.onOpenReader();
  });
  backdrop.querySelector('[data-ns-action="fullscreen"]')?.addEventListener('click', () => {
    close();
    opts.onFullscreen?.();
  });
  backdrop.querySelector('[data-ns-action="ask"]')?.addEventListener('click', () => {
    close();
    opts.onAskAgent?.();
  });
  const remove = backdrop.querySelector<HTMLButtonElement>('[data-ns-action="delete"]');
  remove?.addEventListener('click', () => {
    if (!armTwoTapConfirm(remove, copy.tapAgainDelete)) return;
    remove.disabled = true;
    close();
    opts.onDelete();
  });
}

type ShellOptions = { canCreateWorkspace: boolean; canEdit: boolean; showDuty?: boolean; showInbox?: boolean };

const TOPBAR_TODAY_ICON =
  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M8 3v4M16 3v4M3.5 10h17M8.5 14.5l2.2 2.2 4.3-4.3"/></svg>';
const TOPBAR_CARDS_ICON =
  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="7" height="7" rx="1.5"/><rect x="14" y="4" width="7" height="10" rx="1.5"/><rect x="3" y="14" width="7" height="6" rx="1.5"/><rect x="14" y="17" width="7" height="3" rx="1.5"/></svg>';

function renderTabTopbar(tab: Exclude<MobileTab, 'inbox'>, opts: ShellOptions): string {
  const copy = h5Copy();
  if (tab === 'chat') {
    return `
    <div class="pulse-h5-float-topbar" data-h5-chat-topbar hidden>
      <button type="button" class="pulse-h5-context-pill" data-h5-action="open-drawer" aria-haspopup="dialog" aria-description="${copy.openDrawerDesc}">
        ${H5_ICONS.drawer}
        <img src="/icon.png" class="pulse-h5-topbar-logo" alt="" draggable="false" />
        <span class="pulse-h5-chat-context">
          <span data-h5-chat-title hidden></span>
          <span class="pulse-h5-context-label" data-h5-chat-scope-label>Pulse Agent</span>
        </span>
      </button>
      <div class="pulse-h5-pill-group">
        ${opts.showDuty ? `<button type="button" class="pulse-h5-pill-icon-btn" data-h5-today-tab aria-label="${copy.today}">
          ${TOPBAR_TODAY_ICON}
          <span class="pulse-h5-tab-badge" data-h5-today-badge hidden></span>
        </button>` : ''}
        <button type="button" class="pulse-h5-pill-icon-btn" data-h5-tab="cards" aria-label="${copy.cards}">
          ${TOPBAR_CARDS_ICON}
        </button>
        ${opts.canEdit ? `<button type="button" class="pulse-h5-pill-icon-btn" data-h5-action="chat-new" aria-label="${copy.newChat}">
          ${H5_ICONS.plus}
        </button>` : ''}
      </div>
    </div>`;
  }

  const create = tab === 'canvas' && opts.canEdit;
  const action = create ? 'quick-create' : 'more';
  const label = create ? copy.createCard : copy.connectionAndMore;
  return `
    <div class="pulse-h5-float-topbar" data-h5-${tab}-topbar ${tab === 'cards' ? '' : 'hidden'}>
      <button type="button" class="pulse-h5-back-chat-btn" data-h5-tab="chat" aria-label="${copy.chat}">
        ${H5_ICONS.back}
        <span data-h5-tab-label>${copy.chat}</span>
      </button>
      <div class="pulse-h5-seg-group" role="tablist" aria-label="${copy.navigation}">
        <button type="button" role="tab" class="pulse-h5-seg-btn${tab === 'cards' ? ' is-active' : ''}" data-h5-tab="cards">
          <span data-h5-tab-label>${copy.cards}</span>
        </button>
        <button type="button" role="tab" class="pulse-h5-seg-btn${tab === 'canvas' ? ' is-active' : ''}" data-h5-tab="canvas">
          <span data-h5-tab-label>${copy.canvas}</span>
        </button>
      </div>
      <div class="pulse-h5-pill-group">
        ${create ? `<button type="button" class="pulse-h5-pill-icon-btn" data-h5-action="more" aria-label="${copy.more}">${H5_ICONS.more}</button>` : ''}
        <button type="button" class="pulse-h5-pill-icon-btn" data-h5-action="${action}" aria-label="${label}">
          ${action === 'more' ? H5_ICONS.more : H5_ICONS.plus}
        </button>
      </div>
    </div>`;
}

/** Build the static outer DOM skeleton for the H5 mobile shell. */
export function renderMobileShellHtml(opts: ShellOptions): string {
  const copy = h5Copy();
  return `
    ${renderTabTopbar('chat', opts)}
    ${renderTabTopbar('canvas', opts)}
    ${opts.showDuty ? renderMobileTodaySheetHtml() : ''}
    <div class="pulse-h5-overlay" data-h5-view="cards">
      ${renderTabTopbar('cards', opts)}
      <div class="pulse-h5-search-bar">
        <input id="pulse-h5-search" type="search" placeholder="${copy.searchCardsPlaceholder}" autocomplete="off" />
      </div>
      <div class="pulse-h5-filter-bar" data-h5-filters></div>
      <div class="pulse-h5-card-scroll">
        <div class="pulse-h5-masonry" data-h5-cards></div>
      </div>
      ${opts.canEdit ? `<button type="button" class="pulse-h5-fab" data-h5-action="quick-create" aria-label="${copy.createCard}">${H5_ICONS.plus}</button>` : ''}
    </div>
    <div class="pulse-h5-overlay pulse-h5-reader-overlay" data-h5-view="reader" aria-hidden="true">
      <div class="pulse-h5-topbar">
        <button type="button" class="pulse-h5-back" data-h5-action="back" aria-label="${copy.back}">${H5_ICONS.back}<span>${copy.back}</span></button>
        <div class="pulse-h5-reader-actions">
          <button type="button" class="pulse-h5-ws-action" data-h5-action="locate-node">${copy.locate}</button>
          ${opts.canEdit ? `<button type="button" class="pulse-h5-ws-action" data-h5-action="toggle-edit">${copy.edit}</button>` : ''}
          ${opts.showDuty ? `<button type="button" class="pulse-h5-ask-btn" data-h5-action="ask-node">${copy.askAgent}</button>` : ''}
        </div>
      </div>
      <div class="pulse-h5-reader" data-h5-reader-body></div>
    </div>
    ${renderMobileTabbarHtml(Boolean(opts.showDuty))}
  `;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

function isTextEditableElement(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly;
  if (el instanceof HTMLInputElement) {
    return !el.disabled && !el.readOnly && !NON_TEXT_INPUT_TYPES.has((el.type || 'text').toLowerCase());
  }
  return Boolean(el.closest('[contenteditable="true"], [contenteditable=""]'));
}

/** Sync CSS visualViewport variables and keyboard-open dataset on mobile. */
export function bindMobileViewport(): () => void {
  const vv = window.visualViewport;
  let blurTimer: number | null = null;
  let wasShrunk = false;

  const isViewportShrunk = () => {
    if (!vv) return false;
    return window.innerHeight - vv.height > 120 || document.documentElement.clientHeight - vv.height > 120;
  };

  const setKeyboard = (open: boolean) => {
    if (open) {
      if (document.documentElement.dataset.pulseH5Keyboard !== 'true') {
        document.documentElement.dataset.pulseH5Keyboard = 'true';
      }
    } else if ('pulseH5Keyboard' in document.documentElement.dataset) {
      delete document.documentElement.dataset.pulseH5Keyboard;
    }
  };

  let lastVvHeight = '';
  let lastVvOffsetTop = '';

  const sync = () => {
    if (window.innerWidth > 768) {
      setKeyboard(false);
      if (lastVvHeight) {
        lastVvHeight = '';
        document.documentElement.style.removeProperty('--h5-vv-height');
      }
      if (lastVvOffsetTop) {
        lastVvOffsetTop = '';
        document.documentElement.style.removeProperty('--h5-vv-offset-top');
      }
      return;
    }
    if (vv) {
      const nextH = `${Math.round(vv.height)}px`;
      const nextTop = `${Math.round(vv.offsetTop)}px`;
      if (nextH !== lastVvHeight) {
        lastVvHeight = nextH;
        document.documentElement.style.setProperty('--h5-vv-height', nextH);
      }
      if (nextTop !== lastVvOffsetTop) {
        lastVvOffsetTop = nextTop;
        document.documentElement.style.setProperty('--h5-vv-offset-top', nextTop);
      }
      const shrunk = isViewportShrunk();
      if (wasShrunk && !shrunk && isTextEditableElement(document.activeElement)) {
        (document.activeElement as HTMLElement).blur?.();
      }
      wasShrunk = shrunk;
      setKeyboard(shrunk);
      return;
    }
    setKeyboard(isTextEditableElement(document.activeElement));
  };

  // Only fall back to focusin/focusout when visualViewport is unavailable; otherwise
  // let visualViewport.resize drive keyboard state cleanly without 2-stage bounce.
  const onFocusIn = (event: FocusEvent) => {
    if (vv || window.innerWidth > 768) return;
    if (blurTimer !== null) {
      window.clearTimeout(blurTimer);
      blurTimer = null;
    }
    const target = event.target instanceof Element ? event.target : document.activeElement;
    if (isTextEditableElement(target)) setKeyboard(true);
  };

  const onFocusOut = () => {
    // Returning focus from the drawer must not overwrite a newer viewport update.
    if (vv) return;
    if (blurTimer !== null) window.clearTimeout(blurTimer);
    blurTimer = window.setTimeout(() => {
      blurTimer = null;
      sync();
    }, 120);
  };

  vv?.addEventListener('resize', sync);
  vv?.addEventListener('scroll', sync);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('focusout', onFocusOut, true);
  sync();
  return () => {
    if (blurTimer !== null) window.clearTimeout(blurTimer);
    vv?.removeEventListener('resize', sync);
    vv?.removeEventListener('scroll', sync);
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('focusout', onFocusOut, true);
    setKeyboard(false);
  };
}
