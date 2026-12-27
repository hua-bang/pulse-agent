import type { RecentOptions } from './mobile/recentSessions';
import { bindProjectPicker } from './mobile/drawer/projectPicker';
import type { CanvasNode } from '../../../../shared/canvas';
import type { MobileTab } from './mobileChatUx';
import {
  H5_ICONS,
  nodeTypeLabel,
  type MobileWorkspaceFolder,
  type MobileWorkspaceItem,
} from './mobileCardsRender';

import { renderMobileTodaySheetHtml } from './mobile/dutyCenter';
import { armTwoTapConfirm, showH5ActionToast } from './mobile/h5SafeDelete';
import { renderDrawer } from './mobile/drawer/markup';
import { h5Copy } from './mobile/h5Copy';
import { replaceChildrenFromHtml } from './mobile/navigation/domHtml';
import { renderMobileTabbarHtml } from './mobile/tabShortcuts';
import { acquireH5ModalLock } from './mobile/views/modalLock';

const DRAWER_ID = 'pulse-h5-drawer-backdrop';
const NODE_SHEET_ID = 'pulse-h5-node-sheet-backdrop';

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
  const releaseLock = acquireH5ModalLock();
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
    releaseLock();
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

    let ignored = false;

    panel.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      ignored = e.target instanceof Element && Boolean(e.target.closest('input, textarea, [contenteditable="true"]'));
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      delta = 0;
      dragging = false;
    }, { passive: true });

    panel.addEventListener('touchmove', (e) => {
      if (ignored || e.touches.length !== 1) return;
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
  replaceChildrenFromHtml(backdrop, renderDrawer(opts));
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
  const sheet = document.createElement('div');
  sheet.className = 'pulse-h5-sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', copy.nodeActions);

  const handle = document.createElement('div');
  handle.className = 'pulse-h5-sheet-handle';
  handle.setAttribute('aria-hidden', 'true');

  const head = document.createElement('div');
  head.className = 'pulse-h5-sheet-head';
  const titleEl = document.createElement('span');
  titleEl.className = 'pulse-h5-sheet-title';
  titleEl.textContent = `${opts.node.title || copy.untitledNode} · ${nodeTypeLabel(opts.node.type)}`;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'pulse-h5-sheet-close';
  closeBtn.dataset.nsClose = '';
  closeBtn.setAttribute('aria-label', copy.close);
  replaceChildrenFromHtml(closeBtn, H5_ICONS.close);
  head.append(titleEl, closeBtn);

  const actions = document.createElement('div');
  actions.className = 'pulse-h5-node-sheet-actions';
  const makeBtn = (action: string, label: string, danger = false) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = danger ? 'pulse-h5-menu-btn pulse-h5-menu-btn--danger' : 'pulse-h5-menu-btn';
    btn.dataset.nsAction = action;
    btn.textContent = label;
    return btn;
  };
  actions.append(makeBtn('read', primaryLabel));
  if (opts.onFullscreen) actions.append(makeBtn('fullscreen', copy.fullscreen));
  if (opts.onAskAgent) actions.append(makeBtn('ask', copy.askAgent));
  if (opts.canEdit) actions.append(makeBtn('delete', copy.deleteNode, true));

  sheet.append(handle, head, actions);
  backdrop.append(sheet);

  const close = mountAnimatedBackdrop(backdrop, sheet, 'y');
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
        <button type="button" role="tab" aria-selected="${tab === 'cards' ? 'true' : 'false'}" class="pulse-h5-seg-btn${tab === 'cards' ? ' is-active' : ''}" data-h5-tab="cards">
          <span data-h5-tab-label>${copy.cards}</span>
        </button>
        <button type="button" role="tab" aria-selected="${tab === 'canvas' ? 'true' : 'false'}" class="pulse-h5-seg-btn${tab === 'canvas' ? ' is-active' : ''}" data-h5-tab="canvas">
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
        <input id="pulse-h5-search" type="search" aria-label="${copy.searchCardsPlaceholder}" placeholder="${copy.searchCardsPlaceholder}" autocomplete="off" />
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

export { bindMobileViewport } from './mobileViewport';
