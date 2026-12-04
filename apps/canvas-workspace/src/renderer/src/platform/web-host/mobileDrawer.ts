import type { CanvasNode } from '../../../../shared/canvas';
import { escapeHtml, nodeTypeLabel } from './mobileCardsRender';

const DRAWER_ID = 'pulse-h5-drawer-backdrop';
const NODE_SHEET_ID = 'pulse-h5-node-sheet-backdrop';
const TOAST_ID = 'pulse-h5-toast';

let toastTimer: number | null = null;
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
): () => void {
  document.body.appendChild(backdrop);
  openModalCount += 1;
  syncModalScrollLock();
  window.requestAnimationFrame(() => {
    backdrop.classList.add('is-open');
  });

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    openModalCount = Math.max(0, openModalCount - 1);
    syncModalScrollLock();
    backdrop.classList.remove('is-open');
    window.setTimeout(() => backdrop.remove(), 230);
  };

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  if (panel) {
    let startX = 0;
    let startY = 0;
    let delta = 0;
    let dragging = false;

    panel.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length !== 1) return;
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        delta = 0;
        dragging = false;
      },
      { passive: true },
    );

    panel.addEventListener(
      'touchmove',
      (e) => {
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
        if (axis === 'x') {
          delta = Math.min(0, dx);
          panel.style.transform = `translate3d(${delta}px, 0, 0)`;
        } else {
          delta = Math.max(0, dy);
          panel.style.transform = `translate3d(0, ${delta}px, 0)`;
        }
      },
      { passive: true },
    );

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      panel.style.transition = '';
      if (Math.abs(delta) > 72) {
        panel.style.transform = '';
        close();
      } else {
        panel.style.transform = '';
      }
      delta = 0;
    };
    panel.addEventListener('touchend', endDrag, { passive: true });
    panel.addEventListener('touchcancel', endDrag, { passive: true });
  }

  return close;
}

/** Show a lightweight floating toast at the top of the mobile screen. */
export function showH5Toast(message: string): void {
  let el = document.getElementById(TOAST_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = TOAST_ID;
    el.className = 'pulse-h5-toast';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add('is-visible');
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastTimer = null;
    el?.classList.remove('is-visible');
  }, 2200);
}

export interface MobileDrawerOptions {
  workspaces: Array<{ id: string; name: string }>;
  activeWorkspaceId: string;
  usesGlobalChat: boolean;
  isGlobalActive?: boolean;
  canCreateWorkspace: boolean;
  peerCount: number;
  onSelectGlobal: () => void;
  onSelectWorkspace: (id: string) => void;
  onRemoveWorkspace?: (id: string) => void;
  onCreateWorkspace: () => void;
  onJoinShared: () => void;
  onOpenMenu: () => void;
}

/** Open the left slide-out drawer for switching Global Agent / workspaces / connection menu. */
export function openMobileDrawer(opts: MobileDrawerOptions): void {
  document.getElementById(DRAWER_ID)?.remove();
  const backdrop = document.createElement('div');
  backdrop.id = DRAWER_ID;
  backdrop.className = 'pulse-h5-drawer-backdrop';

  const wsRows =
    opts.workspaces.length > 0
      ? opts.workspaces
          .map(
            (w) => `
      <div class="pulse-h5-drawer-row">
        <button type="button" class="pulse-h5-drawer-item${!opts.isGlobalActive && w.id === opts.activeWorkspaceId ? ' is-active' : ''}" data-drawer-ws="${escapeHtml(w.id)}">
          <span>❖ ${escapeHtml(w.name)}</span>
        </button>
        ${
          opts.onRemoveWorkspace
            ? `<button type="button" class="pulse-h5-drawer-remove" data-drawer-remove-ws="${escapeHtml(w.id)}" title="移除工作区" aria-label="移除工作区">✕</button>`
            : ''
        }
      </div>`,
          )
          .join('')
      : '<div class="pulse-h5-drawer-empty">暂无已绑定工作区，可在下方新建或加入分享</div>';

  backdrop.innerHTML = `
    <div class="pulse-h5-drawer" role="dialog" aria-label="工作区与导航">
      <div class="pulse-h5-drawer-head">
        <span class="pulse-h5-sheet-title">Pulse Canvas</span>
        <button type="button" class="pulse-h5-sheet-close" data-drawer-close aria-label="关闭">✕</button>
      </div>
      <div class="pulse-h5-drawer-section">
        ${
          opts.usesGlobalChat
            ? `<button type="button" class="pulse-h5-drawer-item pulse-h5-drawer-item--global${opts.isGlobalActive ? ' is-active' : ''}" data-drawer-action="global"><span>◎ 全局 Agent · 全部工作区</span></button>`
            : ''
        }
        <div class="pulse-h5-drawer-label">工作区</div>
        <div class="pulse-h5-drawer-list">${wsRows}</div>
      </div>
      <div class="pulse-h5-drawer-foot">
        <div class="pulse-h5-drawer-actions">
          ${opts.canCreateWorkspace ? '<button type="button" class="pulse-h5-menu-btn" data-drawer-action="new-ws">+ 新建工作区</button>' : ''}
          <button type="button" class="pulse-h5-menu-btn" data-drawer-action="join-ws">加入分享</button>
        </div>
        <div class="pulse-h5-drawer-meta">
          <span>${opts.peerCount} 人在线</span>
          <button type="button" class="pulse-h5-ws-action" data-drawer-action="more">连接与设置 ⋯</button>
        </div>
      </div>
    </div>
  `;

  const close = mountAnimatedBackdrop(backdrop, backdrop.querySelector<HTMLElement>('.pulse-h5-drawer'), 'x');
  backdrop.querySelector('[data-drawer-close]')?.addEventListener('click', close);
  backdrop.querySelector('[data-drawer-action="global"]')?.addEventListener('click', () => {
    close();
    opts.onSelectGlobal();
  });
  backdrop.querySelectorAll<HTMLButtonElement>('[data-drawer-ws]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.drawerWs;
      close();
      if (id) opts.onSelectWorkspace(id);
    });
  });
  backdrop.querySelectorAll<HTMLButtonElement>('[data-drawer-remove-ws]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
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
}

export interface CanvasNodeSheetOptions {
  node: CanvasNode;
  canEdit: boolean;
  onOpenReader: () => void;
  onAskAgent: () => void;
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
        <button type="button" class="pulse-h5-sheet-close" data-ns-close aria-label="关闭">✕</button>
      </div>
      <div class="pulse-h5-node-sheet-actions">
        <button type="button" class="pulse-h5-menu-btn" data-ns-action="read">阅读 / 编辑</button>
        <button type="button" class="pulse-h5-menu-btn" data-ns-action="ask">✦ 问 Agent</button>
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
    opts.onAskAgent();
  });
  backdrop.querySelector('[data-ns-action="delete"]')?.addEventListener('click', () => {
    close();
    opts.onDelete();
  });
}

const DRAWER_ICON_SVG =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><line x1="4" y1="8" x2="20" y2="8"/><line x1="4" y1="15" x2="14" y2="15"/></svg>';
const PLUS_ICON_SVG =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';
const HISTORY_ICON_SVG =
  '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>';

/** Build the static outer DOM skeleton for the H5 mobile shell. */
export function renderMobileShellHtml(opts: { canCreateWorkspace: boolean; canEdit: boolean }): string {
  return `
    <div class="pulse-h5-float-topbar" data-h5-chat-topbar hidden>
      <button type="button" class="pulse-h5-circle-btn" data-h5-action="open-drawer" aria-label="打开工作区抽屉">${DRAWER_ICON_SVG}</button>
      <button type="button" class="pulse-h5-context-pill" data-h5-action="open-drawer">
        <span class="pulse-h5-dot" data-h5-chat-dot></span>
        <span data-h5-chat-scope-label>全局 Agent</span>
        <span class="pulse-h5-chevron" aria-hidden="true">⌄</span>
      </button>
      <div class="pulse-h5-pill-group">
        <button type="button" class="pulse-h5-pill-icon-btn" data-h5-action="chat-history" aria-label="会话列表">${HISTORY_ICON_SVG}</button>
        <button type="button" class="pulse-h5-pill-icon-btn" data-h5-action="chat-new" aria-label="新建对话">${PLUS_ICON_SVG}</button>
      </div>
    </div>
    <div class="pulse-h5-float-topbar" data-h5-canvas-topbar hidden>
      <button type="button" class="pulse-h5-circle-btn" data-h5-action="open-drawer" aria-label="打开工作区抽屉">${DRAWER_ICON_SVG}</button>
      <button type="button" class="pulse-h5-context-pill" data-h5-action="open-drawer">
        <span class="pulse-h5-dot"></span>
        <span data-h5-canvas-ws-label>工作区</span>
      </button>
      ${
        opts.canEdit
          ? `<button type="button" class="pulse-h5-circle-btn" data-h5-action="quick-create" aria-label="新建卡片">${PLUS_ICON_SVG}</button>`
          : '<button type="button" class="pulse-h5-circle-btn" data-h5-action="more" aria-label="更多">⋯</button>'
      }
    </div>
    <button type="button" class="pulse-h5-running-pill" data-h5-running-pill hidden></button>
    <div class="pulse-h5-overlay" data-h5-view="cards">
      <div class="pulse-h5-topbar pulse-h5-topbar--floating">
        <button type="button" class="pulse-h5-circle-btn" data-h5-action="open-drawer" aria-label="打开工作区抽屉">${DRAWER_ICON_SVG}</button>
        <button type="button" class="pulse-h5-context-pill" data-h5-action="open-drawer">
          <span class="pulse-h5-dot"></span>
          <span data-h5-cards-ws-label>工作区</span>
          <span class="pulse-h5-chevron" aria-hidden="true">⌄</span>
        </button>
        <button type="button" class="pulse-h5-circle-btn" data-h5-action="more" aria-label="连接与更多">⋯</button>
      </div>
      <div class="pulse-h5-search-bar">
        <input id="pulse-h5-search" type="search" placeholder="搜索节点标题或内容..." autocomplete="off" />
      </div>
      <div class="pulse-h5-filter-bar" data-h5-filters></div>
      <div class="pulse-h5-card-scroll">
        <div class="pulse-h5-masonry" data-h5-cards></div>
      </div>
      ${opts.canEdit ? '<button type="button" class="pulse-h5-fab" data-h5-action="quick-create" aria-label="新建卡片">+</button>' : ''}
    </div>
    <div class="pulse-h5-overlay pulse-h5-reader-overlay" data-h5-view="reader" aria-hidden="true">
      <div class="pulse-h5-topbar">
        <button type="button" class="pulse-h5-back" data-h5-action="back">← 返回</button>
        <div class="pulse-h5-reader-actions">
          <button type="button" class="pulse-h5-ws-action" data-h5-action="locate-node">定位</button>
          ${opts.canEdit ? '<button type="button" class="pulse-h5-ws-action" data-h5-action="toggle-edit">编辑</button>' : ''}
          <button type="button" class="pulse-h5-ask-btn" data-h5-action="ask-node">问 Agent</button>
        </div>
      </div>
      <div class="pulse-h5-reader" data-h5-reader-body></div>
    </div>
    <nav class="pulse-h5-tabbar" aria-label="Mobile Navigation">
      <button type="button" class="pulse-h5-tab" data-h5-tab="chat">
        <svg class="pulse-h5-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
        <span>对话</span>
      </button>
      <button type="button" class="pulse-h5-tab" data-h5-tab="cards">
        <svg class="pulse-h5-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="7" height="7" rx="1.5"/><rect x="14" y="4" width="7" height="10" rx="1.5"/><rect x="3" y="14" width="7" height="6" rx="1.5"/><rect x="14" y="17" width="7" height="3" rx="1.5"/></svg>
        <span>卡片</span>
      </button>
      <button type="button" class="pulse-h5-tab" data-h5-tab="canvas">
        <svg class="pulse-h5-tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="10" r="2"/><path d="M11 10h4a2 2 0 0 1 2 2v2"/><circle cx="17" cy="16" r="2"/></svg>
        <span>画布</span>
      </button>
    </nav>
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

/** Count currently running Agent sessions across global and active workspace scopes. */
export async function countRunningMobileTasks(
  agent: {
    getScopeRunningSessions?: (ref: {
      scope: { kind: 'global' } | { kind: 'workspace'; workspaceId: string };
    }) => Promise<{ ok: boolean; conversationSessionIds: string[] }>;
  } | undefined,
  usesGlobalChat: boolean,
  activeWorkspaceId: string,
): Promise<number> {
  if (!agent?.getScopeRunningSessions) return 0;
  const scopes: Array<{ scope: { kind: 'global' } | { kind: 'workspace'; workspaceId: string } }> = [];
  if (usesGlobalChat) scopes.push({ scope: { kind: 'global' } });
  if (activeWorkspaceId) scopes.push({ scope: { kind: 'workspace', workspaceId: activeWorkspaceId } });
  const results = await Promise.all(
    scopes.map((ref) => agent.getScopeRunningSessions?.(ref).catch(() => null)),
  );
  return results.reduce((sum, r) => sum + (r?.ok ? r.conversationSessionIds.length : 0), 0);
}
