import type { RecentOptions } from './mobile/recentSessions';
import { bindProjectPicker } from './mobile/drawer/projectPicker';
import type { CanvasNode } from '../../../../shared/canvas';
import type { MobileTab } from './mobileChatUx';
import {
  H5_ICONS,
  escapeHtml,
  nodeTypeLabel,
  renderDrawerWorkspaceRows,
  type MobileWorkspaceFolder,
  type MobileWorkspaceItem,
} from './mobileCardsRender';

import { renderMobileTodaySheetHtml } from './mobile/dutyCenter';
import { armTwoTapConfirm, showH5ActionToast } from './mobile/h5SafeDelete';
import { h5Copy, isEnglishUi } from './mobile/h5Copy';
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
      const shouldRestoreFocus = backdrop.contains(document.activeElement);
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
  const en = isEnglishUi();
  const backdrop = document.createElement('div');
  backdrop.id = DRAWER_ID;
  backdrop.className = 'pulse-h5-drawer-backdrop';
  const wsRows = renderDrawerWorkspaceRows({
    workspaces: opts.workspaces,
    folders: opts.folders,
    activeWorkspaceId: opts.activeWorkspaceId,
    isGlobalActive: Boolean(opts.isGlobalActive),
    canRemove: Boolean(opts.onRemoveWorkspace),
    currentEndpoint: opts.currentEndpoint,
    savedWorkspaces: opts.savedWorkspaces,
  });
  const project = opts.isGlobalActive
    ? opts.globalLabel ?? 'Pulse Agent'
    : opts.workspaces.find(item => item.id === opts.activeWorkspaceId)?.name;
  const switchLabel = en ? 'Switch project' : '切换项目';
  const searchLabel = en ? 'Search chats' : '搜索会话';
  const search = `<input type="search" class="pulse-h5-drawer-search" aria-label="${searchLabel}" placeholder="${searchLabel}" autocomplete="off" />`;
  backdrop.innerHTML = `
    <div class="pulse-h5-drawer" role="dialog" aria-label="${en ? 'Chats and workspaces' : '会话与工作区'}">
      <div class="pulse-h5-drawer-head">
        <button type="button" class="pulse-h5-project-picker" data-drawer-projects aria-expanded="false"
          aria-controls="pulse-h5-projects" aria-label="${switchLabel} · ${escapeHtml(project || switchLabel)}">
          <span>${escapeHtml(project || switchLabel)}</span><span aria-hidden="true">${document.documentElement.dataset.pulseH5Tab === 'chat' ? H5_ICONS.chevronDown : '⌄'}</span>
        </button>
        <button type="button" class="pulse-h5-sheet-close" data-drawer-close aria-label="${en ? 'Close' : '关闭'}">${H5_ICONS.close}</button>
      </div>
      ${opts.onNewChat ? `
        <div class="pulse-h5-drawer-tools">${search}
          <button type="button" data-drawer-new aria-label="${h5Copy().newChat}">${H5_ICONS.plus}</button>
        </div>` : search}
      <div class="pulse-h5-drawer-section">
        <div class="pulse-h5-recent"></div>
      </div>
      <div class="pulse-h5-drawer-section" id="pulse-h5-projects" hidden>
        ${
          opts.usesGlobalChat
            ? `<button type="button" class="pulse-h5-drawer-item pulse-h5-drawer-item--global${opts.isGlobalActive ? ' is-active' : ''}" data-drawer-action="global"><span>${escapeHtml(opts.globalLabel ?? '◎ Pulse Agent')}</span></button>`
            : ''
        }
        ${opts.onToday ? `<button type="button" class="pulse-h5-drawer-item" data-drawer-action="today">${en ? 'Today and tasks' : '今日与任务动态'}</button>` : ''}
        <div class="pulse-h5-drawer-label">${en ? 'Workspaces' : '工作区'}</div>
        <div class="pulse-h5-drawer-list">${wsRows}</div>
      </div>
      <div class="pulse-h5-drawer-foot">
        ${opts.primaryHostHtml ?? ''}
        <div class="pulse-h5-drawer-actions">
          ${opts.canCreateWorkspace ? `<button type="button" class="pulse-h5-menu-btn" data-drawer-action="new-ws">${en ? '+ New workspace' : '+ 新建工作区'}</button>` : ''}
          <button type="button" class="pulse-h5-menu-btn" data-drawer-action="join-ws">${en ? 'Join shared' : '加入分享'}</button>
        </div>
        <div class="pulse-h5-drawer-meta">
          <span>${en ? `${opts.peerCount} online` : `${opts.peerCount} 人在线`}</span>
          <button type="button" class="pulse-h5-ws-action" data-drawer-action="more">${en ? 'Connection and settings' : '连接与设置'}</button>
        </div>
      </div>
    </div>
  `;
  const controller = new AbortController();
  const panel = backdrop.querySelector<HTMLElement>('.pulse-h5-drawer')!;
  const close = mountAnimatedBackdrop(backdrop, panel, 'x', () => controller.abort());
  bindProjectPicker(panel, opts, close, controller.signal);
  backdrop.querySelector('[data-drawer-close]')?.addEventListener('click', close);
  backdrop.querySelector('[data-drawer-switch-host]')?.addEventListener('click', () => { close(); opts.onPrimaryHostAction?.('switch'); });
  backdrop.querySelector('[data-drawer-bind-primary]')?.addEventListener('click', () => { close(); opts.onPrimaryHostAction?.('bind'); });
  backdrop.querySelector('[data-drawer-return-primary]')?.addEventListener('click', () => { close(); opts.onPrimaryHostAction?.('return'); });
  backdrop.querySelector('[data-drawer-unbind-primary]')?.addEventListener('click', () => { close(); opts.onPrimaryHostAction?.('unbind'); });
  backdrop.querySelector('[data-drawer-action="global"]')?.addEventListener('click', () => {
    close();
    opts.onSelectGlobal();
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
  onAskAgent?: () => void;
  onDelete: () => void;
}

/** Bottom action sheet shown when tapping a canvas node header on mobile. */
export function openCanvasNodeSheet(opts: CanvasNodeSheetOptions): void {
  document.getElementById(NODE_SHEET_ID)?.remove();
  const backdrop = document.createElement('div');
  backdrop.id = NODE_SHEET_ID;
  backdrop.className = 'pulse-h5-sheet-backdrop';

  backdrop.innerHTML = `
    <div class="pulse-h5-sheet" role="dialog" aria-label="节点操作">
      <div class="pulse-h5-sheet-handle" aria-hidden="true"></div>
      <div class="pulse-h5-sheet-head">
        <span class="pulse-h5-sheet-title">${escapeHtml(opts.node.title || '未命名节点')} · ${escapeHtml(nodeTypeLabel(opts.node.type))}</span>
        <button type="button" class="pulse-h5-sheet-close" data-ns-close aria-label="关闭">${H5_ICONS.close}</button>
      </div>
      <div class="pulse-h5-node-sheet-actions">
        <button type="button" class="pulse-h5-menu-btn" data-ns-action="read">阅读 / 编辑</button>
        ${opts.onAskAgent ? '<button type="button" class="pulse-h5-menu-btn" data-ns-action="ask">问 Agent</button>' : ''}
        ${opts.canEdit ? '<button type="button" class="pulse-h5-menu-btn pulse-h5-menu-btn--danger" data-ns-action="delete">删除节点</button>' : ''}
      </div>
    </div>
  `;

  const close = mountAnimatedBackdrop(backdrop, backdrop.querySelector<HTMLElement>('.pulse-h5-sheet'), 'y');
  backdrop.querySelector('[data-ns-close]')?.addEventListener('click', close);
  backdrop.querySelector('[data-ns-action="read"]')?.addEventListener('click', () => {
    close();
    opts.onOpenReader();
  });
  backdrop.querySelector('[data-ns-action="ask"]')?.addEventListener('click', () => {
    close();
    opts.onAskAgent?.();
  });
  const remove = backdrop.querySelector<HTMLButtonElement>('[data-ns-action="delete"]');
  remove?.addEventListener('click', () => {
    if (!armTwoTapConfirm(remove, '再次点击删除')) return;
    remove.disabled = true;
    close();
    opts.onDelete();
  });
}

type ShellOptions = { canCreateWorkspace: boolean; canEdit: boolean; showDuty?: boolean };

function renderTabTopbar(tab: MobileTab, opts: ShellOptions): string {
  const chat = tab === 'chat';
  const create = tab === 'canvas' && opts.canEdit;
  const action = chat ? 'chat-new' : create ? 'quick-create' : 'more';
  const label = chat ? '新建对话' : create ? '新建卡片' : '连接与更多';
  const title = chat ? 'chat-scope' : `${tab}-ws`;
  return `
    <div class="pulse-h5-float-topbar" data-h5-${tab}-topbar ${tab === 'cards' ? '' : 'hidden'}>
      <button type="button" class="pulse-h5-context-pill" data-h5-action="open-drawer" aria-haspopup="dialog" aria-description="打开会话与工作区">
        ${H5_ICONS.drawer}
        <span class="pulse-h5-dot" ${chat ? 'data-h5-chat-dot' : ''}></span>
        ${chat ? `<span class="pulse-h5-chat-context">
          <span data-h5-chat-title hidden></span>
          <span class="pulse-h5-context-label" data-h5-chat-scope-label>Pulse Agent</span>
        </span>` : `<span class="pulse-h5-context-label" data-h5-${title}-label>工作区</span>`}
      </button>
      <div class="pulse-h5-pill-group">
        ${create ? `<button type="button" class="pulse-h5-pill-icon-btn" data-h5-action="more" aria-label="更多">${H5_ICONS.more}</button>` : ''}
        ${chat && !opts.canEdit ? '' : `<button type="button" class="pulse-h5-pill-icon-btn" data-h5-action="${action}" aria-label="${label}">
          ${action === 'more' ? H5_ICONS.more : H5_ICONS.plus}
        </button>`}
      </div>
    </div>`;
}

/** Build the static outer DOM skeleton for the H5 mobile shell. */
export function renderMobileShellHtml(opts: ShellOptions): string {
  return `
    ${renderTabTopbar('chat', opts)}
    ${renderTabTopbar('canvas', opts)}
    ${opts.showDuty ? renderMobileTodaySheetHtml() : ''}
    <div class="pulse-h5-overlay" data-h5-view="cards">
      ${renderTabTopbar('cards', opts)}
      <div class="pulse-h5-search-bar">
        <input id="pulse-h5-search" type="search" placeholder="搜索节点标题或内容..." autocomplete="off" />
      </div>
      <div class="pulse-h5-filter-bar" data-h5-filters></div>
      <div class="pulse-h5-card-scroll">
        <div class="pulse-h5-masonry" data-h5-cards></div>
      </div>
      ${opts.canEdit ? `<button type="button" class="pulse-h5-fab" data-h5-action="quick-create" aria-label="新建卡片">${H5_ICONS.plus}</button>` : ''}
    </div>
    <div class="pulse-h5-overlay pulse-h5-reader-overlay" data-h5-view="reader" aria-hidden="true">
      <div class="pulse-h5-topbar">
        <button type="button" class="pulse-h5-back" data-h5-action="back" aria-label="返回">${H5_ICONS.back}<span>返回</span></button>
        <div class="pulse-h5-reader-actions">
          <button type="button" class="pulse-h5-ws-action" data-h5-action="locate-node">定位</button>
          ${opts.canEdit ? '<button type="button" class="pulse-h5-ws-action" data-h5-action="toggle-edit">编辑</button>' : ''}
          ${opts.showDuty ? '<button type="button" class="pulse-h5-ask-btn" data-h5-action="ask-node">问 Agent</button>' : ''}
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
