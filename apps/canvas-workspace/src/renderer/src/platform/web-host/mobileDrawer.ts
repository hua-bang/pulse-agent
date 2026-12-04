import type { CanvasNode } from '../../../../shared/canvas';
import { escapeHtml, nodeTypeLabel } from './mobileCardsRender';

const DRAWER_ID = 'pulse-h5-drawer-backdrop';
const NODE_SHEET_ID = 'pulse-h5-node-sheet-backdrop';
const TOAST_ID = 'pulse-h5-toast';

let toastTimer: number | null = null;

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
  el.hidden = false;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastTimer = null;
    if (el) el.hidden = true;
  }, 2000);
}

export interface MobileDrawerOptions {
  workspaces: Array<{ id: string; name: string }>;
  activeWorkspaceId: string;
  usesGlobalChat: boolean;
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
  const close = () => backdrop.remove();

  const wsRows = opts.workspaces
    .map(
      (w) => `
      <div class="pulse-h5-drawer-row" style="display:flex;align-items:center;gap:4px">
        <button type="button" class="pulse-h5-drawer-item${w.id === opts.activeWorkspaceId ? ' is-active' : ''}" style="flex:1;min-width:0" data-drawer-ws="${escapeHtml(w.id)}">
          <span>❖ ${escapeHtml(w.name)}</span>
        </button>
        ${
          opts.onRemoveWorkspace
            ? `<button type="button" class="pulse-h5-sheet-close" style="flex-shrink:0;width:28px;height:28px;font-size:12px" data-drawer-remove-ws="${escapeHtml(w.id)}" title="移除工作区" aria-label="移除工作区">✕</button>`
            : ''
        }
      </div>`,
    )
    .join('');

  backdrop.innerHTML = `
    <div class="pulse-h5-drawer" role="dialog" aria-label="工作区与导航">
      <div class="pulse-h5-drawer-head">
        <span class="pulse-h5-sheet-title">Pulse Canvas</span>
        <button type="button" class="pulse-h5-sheet-close" data-drawer-close aria-label="关闭">✕</button>
      </div>
      <div class="pulse-h5-drawer-section">
        ${
          opts.usesGlobalChat
            ? '<button type="button" class="pulse-h5-drawer-item pulse-h5-drawer-item--global" data-drawer-action="global"><span>◎ 全局 Agent · 全部工作区</span></button>'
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

  document.body.appendChild(backdrop);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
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
  const close = () => backdrop.remove();

  backdrop.innerHTML = `
    <div class="pulse-h5-sheet" role="dialog" aria-label="节点操作">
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

  document.body.appendChild(backdrop);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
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

/** Build the static outer DOM skeleton for the H5 mobile shell. */
export function renderMobileShellHtml(opts: { canCreateWorkspace: boolean; canEdit: boolean }): string {
  return `
    <div class="pulse-h5-float-topbar" data-h5-canvas-topbar hidden>
      <button type="button" class="pulse-h5-circle-btn" data-h5-action="open-drawer" aria-label="打开工作区抽屉">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="8" x2="20" y2="8"/><line x1="4" y1="15" x2="14" y2="15"/></svg>
      </button>
      <button type="button" class="pulse-h5-context-pill" data-h5-action="open-drawer">
        <span class="pulse-h5-dot"></span>
        <span data-h5-canvas-ws-label>工作区</span>
      </button>
      ${
        opts.canEdit
          ? '<button type="button" class="pulse-h5-circle-btn" data-h5-action="quick-create" aria-label="新建卡片"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg></button>'
          : '<button type="button" class="pulse-h5-circle-btn" data-h5-action="more" aria-label="更多">⋯</button>'
      }
    </div>
    <button type="button" class="pulse-h5-running-pill" data-h5-running-pill hidden></button>
    <div class="pulse-h5-overlay" data-h5-view="cards">
      <div class="pulse-h5-topbar">
        <div class="pulse-h5-ws-wrap">
          <button type="button" class="pulse-h5-ws-action" data-h5-action="open-drawer" aria-label="抽屉">≡</button>
          <span class="pulse-h5-dot"></span>
          <select class="pulse-h5-ws-select" id="pulse-h5-ws-select" aria-label="Workspace"></select>
        </div>
        <div class="pulse-h5-ws-actions">
          ${opts.canCreateWorkspace ? '<button type="button" class="pulse-h5-ws-action" data-h5-action="new-ws">新建</button>' : ''}
          <button type="button" class="pulse-h5-ws-action" data-h5-action="join-ws">加入</button>
          <span class="pulse-h5-online" data-h5-online>1 人在线</span>
          <button type="button" class="pulse-h5-ws-action pulse-h5-more-btn" data-h5-action="more" aria-label="更多">⋯</button>
        </div>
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
    <div class="pulse-h5-overlay pulse-h5-reader-overlay" data-h5-view="reader" hidden>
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
  let focusCheckTimer: number | null = null;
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

  const onFocusIn = (event: FocusEvent) => {
    if (window.innerWidth > 768) return;
    if (blurTimer !== null) {
      window.clearTimeout(blurTimer);
      blurTimer = null;
    }
    const target = event.target instanceof Element ? event.target : document.activeElement;
    if (isTextEditableElement(target)) {
      setKeyboard(true);
      if (vv) {
        if (focusCheckTimer !== null) window.clearTimeout(focusCheckTimer);
        focusCheckTimer = window.setTimeout(() => {
          focusCheckTimer = null;
          if (!isViewportShrunk()) setKeyboard(false);
        }, 450);
      }
    }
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
    if (focusCheckTimer !== null) window.clearTimeout(focusCheckTimer);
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
