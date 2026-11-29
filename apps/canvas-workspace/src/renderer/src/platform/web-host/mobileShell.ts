import type { CanvasNode, CanvasSaveData } from '../../../../shared/canvas';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import {
  escapeHtml,
  extractNodeText,
  findParentFrame,
  nodeTypeLabel,
  renderCardHtml,
  renderReaderEditorHtml,
  renderReaderHtml,
} from './mobileCardsRender';
import { openConnectionMenuSheet, openQuickCreateSheet } from './mobileQuickActions';
import {
  H5_CREATE_WORKSPACE_EVENT,
  H5_JOIN_SHARED_EVENT,
  H5_SELECT_WORKSPACE_EVENT,
  H5_WORKSPACE_CREATED_EVENT,
  type WebHostAuthSession,
} from './types';

type MobileTab = 'cards' | 'canvas' | 'chat';
type CardFilter = { kind: 'all' } | { kind: 'type'; type: string } | { kind: 'frame'; frameId: string };

/** Populate the shared contentEditable ChatInput (or textarea fallback) and focus it. */
function prefillChatComposer(text: string): void {
  const apply = () => {
    const editable =
      document.querySelector<HTMLElement>('.right-dock [contenteditable="true"][role="textbox"]') ??
      document.querySelector<HTMLElement>('.right-dock [contenteditable="true"]');
    if (editable) {
      if (!(editable.textContent ?? '').trim()) {
        editable.textContent = text;
        editable.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
      editable.focus();
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(editable);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return true;
    }
    const textarea = document.querySelector<HTMLTextAreaElement>('.right-dock textarea');
    if (textarea) {
      if (!textarea.value.trim()) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
        setter?.call(textarea, text);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      }
      textarea.focus();
      return true;
    }
    return false;
  };
  if (apply()) return;
  window.setTimeout(() => {
    if (!apply()) window.setTimeout(apply, 180);
  }, 80);
}

/**
 * Mounts a compact, native-feeling H5 mobile shell (`<= 768px` only) over the
 * shared Pulse Canvas renderer: 2-column masonry cards with type/frame filter
 * chips, quick create FAB, inline card editor & terminal viewer, connection
 * menu, IME-safe search, slim 42px bottom tab bar, and `visualViewport`
 * keyboard adaptation.
 */
export function mountMobileWebShell(api: CanvasWorkspaceApi, session: WebHostAuthSession): () => void {
  const host = document.createElement('div');
  host.className = 'pulse-h5-shell';
  const canCreateWorkspace = session.role === 'admin' && !session.workspaceId;
  const canEdit = session.role !== 'viewer';

  host.innerHTML = `
    <div class="pulse-h5-overlay" data-h5-view="cards">
      <div class="pulse-h5-topbar">
        <div class="pulse-h5-ws-wrap">
          <span class="pulse-h5-dot"></span>
          <select class="pulse-h5-ws-select" id="pulse-h5-ws-select" aria-label="Workspace"></select>
        </div>
        <div class="pulse-h5-ws-actions">
          ${canCreateWorkspace ? '<button type="button" class="pulse-h5-ws-action" data-h5-action="new-ws">新建</button>' : ''}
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
      ${canEdit ? '<button type="button" class="pulse-h5-fab" data-h5-action="quick-create" aria-label="新建卡片">+</button>' : ''}
    </div>
    <div class="pulse-h5-overlay pulse-h5-reader-overlay" data-h5-view="reader" hidden>
      <div class="pulse-h5-topbar">
        <button type="button" class="pulse-h5-back" data-h5-action="back">← 返回</button>
        <div class="pulse-h5-reader-actions">
          ${canEdit ? '<button type="button" class="pulse-h5-ws-action" data-h5-action="toggle-edit">编辑</button>' : ''}
          <button type="button" class="pulse-h5-ask-btn" data-h5-action="ask-node">问 Agent</button>
        </div>
      </div>
      <div class="pulse-h5-reader" data-h5-reader-body></div>
    </div>
    <nav class="pulse-h5-tabbar" aria-label="Mobile Navigation">
      <button type="button" class="pulse-h5-tab is-active" data-h5-tab="cards">
        <span class="pulse-h5-tab-icon">◫</span>
        <span>卡片</span>
      </button>
      <button type="button" class="pulse-h5-tab" data-h5-tab="canvas">
        <span class="pulse-h5-tab-icon">❖</span>
        <span>画布</span>
      </button>
      <button type="button" class="pulse-h5-tab" data-h5-tab="chat">
        <span class="pulse-h5-tab-icon">✦</span>
        <span>对话</span>
      </button>
    </nav>
  `;
  document.body.appendChild(host);

  const cardsOverlay = host.querySelector<HTMLElement>('[data-h5-view="cards"]')!;
  const readerOverlay = host.querySelector<HTMLElement>('[data-h5-view="reader"]')!;
  const readerBodyEl = host.querySelector<HTMLElement>('[data-h5-reader-body]')!;
  const editToggleBtn = host.querySelector<HTMLButtonElement>('[data-h5-action="toggle-edit"]');
  const wsSelect = host.querySelector<HTMLSelectElement>('#pulse-h5-ws-select')!;
  const onlineEl = host.querySelector<HTMLElement>('[data-h5-online]')!;
  const searchInput = host.querySelector<HTMLInputElement>('#pulse-h5-search')!;
  const filtersEl = host.querySelector<HTMLElement>('[data-h5-filters]')!;
  const cardsEl = host.querySelector<HTMLElement>('[data-h5-cards]')!;
  const tabButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-h5-tab]'));

  let activeTab: MobileTab = 'cards';
  let workspaces: Array<{ id: string; name: string }> = [];
  let activeWorkspaceId = session.workspaceId ?? '';
  let canvasData: CanvasSaveData | null = null;
  let searchQuery = '';
  let activeFilter: CardFilter = { kind: 'all' };
  let selectedNodeId: string | null = null;
  let editingReader = false;
  let terminalOutput = '';
  let peerCount = 1;

  const syncModeDataset = () => {
    document.documentElement.dataset.pulseH5Tab = activeTab;
    window.dispatchEvent(new CustomEvent('pulse-h5-tab-change', { detail: activeTab }));
  };

  function renderWorkspaceOptions(): void {
    wsSelect.innerHTML = workspaces
      .map(
        (w) =>
          `<option value="${escapeHtml(w.id)}" ${w.id === activeWorkspaceId ? 'selected' : ''}>${escapeHtml(w.name)}</option>`,
      )
      .join('');
    onlineEl.textContent = `${peerCount} 人在线`;
  }

  function renderFilters(contentNodes: CanvasNode[], frames: CanvasNode[]): void {
    const typeCounts = new Map<string, number>();
    for (const node of contentNodes) {
      typeCounts.set(node.type, (typeCounts.get(node.type) ?? 0) + 1);
    }
    const chips: string[] = [
      `<button type="button" class="pulse-h5-chip ${activeFilter.kind === 'all' ? 'is-active' : ''}" data-filter-kind="all">全部 <span class="pulse-h5-chip-count">${contentNodes.length}</span></button>`,
    ];
    for (const [type, count] of typeCounts.entries()) {
      const active = activeFilter.kind === 'type' && activeFilter.type === type;
      chips.push(
        `<button type="button" class="pulse-h5-chip ${active ? 'is-active' : ''}" data-filter-kind="type" data-filter-value="${escapeHtml(type)}">${escapeHtml(nodeTypeLabel(type))} <span class="pulse-h5-chip-count">${count}</span></button>`,
      );
    }
    for (const frame of frames) {
      const label = (frame.title || '分组').trim();
      const active = activeFilter.kind === 'frame' && activeFilter.frameId === frame.id;
      chips.push(
        `<button type="button" class="pulse-h5-chip pulse-h5-chip--frame ${active ? 'is-active' : ''}" data-filter-kind="frame" data-filter-value="${escapeHtml(frame.id)}"># ${escapeHtml(label)}</button>`,
      );
    }
    filtersEl.innerHTML = chips.join('');
  }

  function renderCardsGrid(): void {
    const nodes = canvasData?.nodes ?? [];
    const frames = nodes.filter((n) => n.type === 'frame');
    const contentNodes = nodes.filter((n) => n.type !== 'frame');
    renderFilters(contentNodes, frames);

    const q = searchQuery.trim().toLowerCase();
    const filtered = contentNodes.filter((n) => {
      if (activeFilter.kind === 'type' && n.type !== activeFilter.type) return false;
      if (activeFilter.kind === 'frame' && findParentFrame(n, frames)?.id !== activeFilter.frameId) return false;
      if (!q) return true;
      const title = (n.title ?? '').toLowerCase();
      const body = extractNodeText(n).toLowerCase();
      return title.includes(q) || body.includes(q);
    });

    if (filtered.length === 0) {
      cardsEl.className = 'pulse-h5-masonry is-empty';
      cardsEl.innerHTML = `<div class="pulse-h5-empty">${q ? '未找到匹配的节点' : '当前分类暂无节点'}</div>`;
      return;
    }
    cardsEl.className = 'pulse-h5-masonry';
    cardsEl.innerHTML = filtered.map((n) => renderCardHtml(n, frames)).join('');
  }

  async function loadTerminalOutput(nodeId: string): Promise<void> {
    const res = await api.pty.getScrollback?.(nodeId, 8000).catch(() => null);
    if (selectedNodeId !== nodeId) return;
    terminalOutput = res?.ok && typeof res.text === 'string' ? res.text : '';
    renderReader();
  }

  function renderReader(): void {
    if (!selectedNodeId) {
      readerOverlay.hidden = true;
      return;
    }
    const node = (canvasData?.nodes ?? []).find((n) => n.id === selectedNodeId);
    if (!node) {
      selectedNodeId = null;
      editingReader = false;
      readerOverlay.hidden = true;
      return;
    }
    if (editToggleBtn) {
      editToggleBtn.textContent = editingReader ? '取消' : '编辑';
      editToggleBtn.hidden = node.type === 'terminal';
    }
    readerBodyEl.innerHTML = editingReader
      ? renderReaderEditorHtml(node)
      : renderReaderHtml(node, activeWorkspaceId, terminalOutput);
    readerOverlay.hidden = activeTab !== 'cards';
  }

  function syncTabVisibility(): void {
    for (const btn of tabButtons) {
      btn.classList.toggle('is-active', btn.dataset.h5Tab === activeTab);
    }
    cardsOverlay.hidden = activeTab !== 'cards' || Boolean(selectedNodeId);
    readerOverlay.hidden = activeTab !== 'cards' || !selectedNodeId;
  }

  function switchTab(next: MobileTab): void {
    activeTab = next;
    syncTabVisibility();
    if ((next === 'chat' || next === 'canvas') && activeWorkspaceId && !document.querySelector('.right-dock')) {
      window.dispatchEvent(new CustomEvent(H5_SELECT_WORKSPACE_EVENT, { detail: { id: activeWorkspaceId } }));
    }
    syncModeDataset();
  }

  async function refreshCanvas(): Promise<void> {
    if (!activeWorkspaceId) return;
    const [loaded, presence] = await Promise.all([
      api.store.load(activeWorkspaceId),
      api.remoteVps.getPresence?.(activeWorkspaceId).catch(() => null),
    ]);
    if (loaded.ok) canvasData = loaded.data ?? null;
    if (presence?.ok) peerCount = Math.max(1, presence.peers.length);
    onlineEl.textContent = `${peerCount} 人在线`;
    renderCardsGrid();
    if (selectedNodeId) renderReader();
  }

  async function refreshWorkspaces(): Promise<void> {
    const manifest = await api.store.load('__workspaces__');
    const raw = manifest.data as unknown as {
      workspaces?: Array<{ id: string; name: string }>;
      activeId?: string;
    } | null;
    if (Array.isArray(raw?.workspaces) && raw.workspaces.length > 0) {
      workspaces = raw.workspaces;
      if (!activeWorkspaceId || !workspaces.some((w) => w.id === activeWorkspaceId)) {
        activeWorkspaceId = raw.activeId || workspaces[0].id;
      }
    }
    renderWorkspaceOptions();
    await refreshCanvas();
  }

  tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.h5Tab as MobileTab | undefined;
      if (next) switchTab(next);
    });
  });

  filtersEl.addEventListener('click', (event) => {
    const btn = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-filter-kind]');
    if (!btn) return;
    const kind = btn.dataset.filterKind;
    const val = btn.dataset.filterValue ?? '';
    if (kind === 'all') activeFilter = { kind: 'all' };
    else if (kind === 'type' && val) activeFilter = { kind: 'type', type: val };
    else if (kind === 'frame' && val) activeFilter = { kind: 'frame', frameId: val };
    renderCardsGrid();
  });

  cardsEl.addEventListener('click', (event) => {
    const btn = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-h5-node]');
    if (!btn?.dataset.h5Node) return;
    selectedNodeId = btn.dataset.h5Node;
    editingReader = false;
    terminalOutput = '';
    const node = (canvasData?.nodes ?? []).find((n) => n.id === selectedNodeId);
    renderReader();
    syncTabVisibility();
    if (node?.type === 'terminal') void loadTerminalOutput(node.id);
  });

  host.querySelector<HTMLButtonElement>('[data-h5-action="back"]')?.addEventListener('click', () => {
    selectedNodeId = null;
    editingReader = false;
    syncTabVisibility();
  });

  editToggleBtn?.addEventListener('click', () => {
    editingReader = !editingReader;
    renderReader();
  });

  readerBodyEl.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    if (target?.closest('[data-h5-action="refresh-term"]') && selectedNodeId) {
      void loadTerminalOutput(selectedNodeId);
      return;
    }
    if (target?.closest('[data-h5-action="delete-node"]') && selectedNodeId && activeWorkspaceId) {
      const targetId = selectedNodeId;
      void (async () => {
        const loaded = await api.store.load(activeWorkspaceId);
        const existing = loaded.data;
        if (!existing) return;
        const nodes = (existing.nodes ?? []).filter((n) => n.id !== targetId);
        const edges = (existing.edges ?? []).filter((e) => {
          const rec = e as unknown as { fromNode?: string; toNode?: string; source?: { nodeId?: string }; target?: { nodeId?: string } };
          return rec.fromNode !== targetId && rec.toNode !== targetId && rec.source?.nodeId !== targetId && rec.target?.nodeId !== targetId;
        });
        const saved = await api.store.save(activeWorkspaceId, { ...existing, nodes, edges });
        if (saved.ok) {
          selectedNodeId = null;
          editingReader = false;
          syncTabVisibility();
          await refreshCanvas();
        }
      })();
    }
  });

  readerBodyEl.addEventListener('submit', (event) => {
    const form = (event.target as Element | null)?.closest<HTMLFormElement>('#pulse-h5-edit-form');
    if (!form || !selectedNodeId || !activeWorkspaceId) return;
    event.preventDefault();
    const targetId = selectedNodeId;
    const titleVal = form.querySelector<HTMLInputElement>('#pulse-h5-edit-title')?.value.trim() ?? '';
    const bodyEl = form.querySelector<HTMLInputElement | HTMLTextAreaElement>('#pulse-h5-edit-body');
    const bodyVal = bodyEl?.value;
    const errorEl = form.querySelector<HTMLElement>('#pulse-h5-edit-error');
    void (async () => {
      const loaded = await api.store.load(activeWorkspaceId);
      const existing = loaded.data;
      if (!existing) return;
      const targetNode = (existing.nodes ?? []).find((n) => n.id === targetId);
      const filePath = targetNode?.type === 'file' ? ((targetNode.data as { filePath?: string } | undefined)?.filePath ?? '') : '';
      if (filePath && bodyVal !== undefined) {
        const written = await api.file.write(filePath, bodyVal);
        if (!written.ok) {
          if (errorEl) { errorEl.textContent = written.error || '写入笔记文件失败'; errorEl.hidden = false; }
          return;
        }
      }
      const nodes = (existing.nodes ?? []).map((n) => {
        if (n.id !== targetId) return n;
        const prevData = (n.data ?? {}) as Record<string, unknown>;
        const nextData =
          bodyVal === undefined
            ? prevData
            : n.type === 'iframe'
              ? { ...prevData, url: bodyVal.trim() }
              : { ...prevData, content: bodyVal, saved: true, modified: false };
        return { ...n, title: titleVal || n.title, data: nextData } as CanvasNode;
      });
      const saved = await api.store.save(activeWorkspaceId, { ...existing, nodes });
      if (saved.ok) {
        editingReader = false;
        await refreshCanvas();
      } else if (errorEl) {
        errorEl.textContent = saved.error || '保存失败';
        errorEl.hidden = false;
      }
    })();
  });

  host.querySelector<HTMLButtonElement>('[data-h5-action="ask-node"]')?.addEventListener('click', () => {
    const node = (canvasData?.nodes ?? []).find((n) => n.id === selectedNodeId);
    const title = node?.title?.trim() || '当前卡片';
    switchTab('chat');
    prefillChatComposer(`请帮我分析一下「${title}」这张卡片的内容：`);
  });

  host.querySelector<HTMLButtonElement>('[data-h5-action="quick-create"]')?.addEventListener('click', () => {
    if (!activeWorkspaceId) return;
    const frames = (canvasData?.nodes ?? []).filter((n) => n.type === 'frame');
    openQuickCreateSheet({
      api,
      workspaceId: activeWorkspaceId,
      frames,
      onCreated: () => void refreshCanvas(),
    });
  });

  host.querySelector<HTMLButtonElement>('[data-h5-action="more"]')?.addEventListener('click', () => {
    openConnectionMenuSheet({ api, session, workspaceId: activeWorkspaceId });
  });

  host.querySelector<HTMLButtonElement>('[data-h5-action="new-ws"]')?.addEventListener('click', () => {
    const name = window.prompt('新工作区名称', '')?.trim();
    if (name === undefined) return;
    window.dispatchEvent(new CustomEvent(H5_CREATE_WORKSPACE_EVENT, { detail: { name } }));
  });

  host.querySelector<HTMLButtonElement>('[data-h5-action="join-ws"]')?.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent(H5_JOIN_SHARED_EVENT));
  });

  wsSelect.addEventListener('change', () => {
    activeWorkspaceId = wsSelect.value;
    selectedNodeId = null;
    editingReader = false;
    activeFilter = { kind: 'all' };
    void api.store.save('__workspaces__', { activeId: activeWorkspaceId });
    window.dispatchEvent(new CustomEvent(H5_SELECT_WORKSPACE_EVENT, { detail: { id: activeWorkspaceId } }));
    void refreshCanvas();
  });

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    renderCardsGrid();
  });

  const vv = window.visualViewport;
  const syncViewport = () => {
    if (!vv || window.innerWidth > 768) {
      delete document.documentElement.dataset.pulseH5Keyboard;
      document.documentElement.style.removeProperty('--h5-vv-height');
      document.documentElement.style.removeProperty('--h5-vv-offset-top');
      return;
    }
    document.documentElement.style.setProperty('--h5-vv-height', `${Math.round(vv.height)}px`);
    document.documentElement.style.setProperty('--h5-vv-offset-top', `${Math.round(vv.offsetTop)}px`);
    if (window.innerHeight - vv.height > 120) {
      document.documentElement.dataset.pulseH5Keyboard = 'true';
    } else {
      delete document.documentElement.dataset.pulseH5Keyboard;
    }
  };
  vv?.addEventListener('resize', syncViewport);
  vv?.addEventListener('scroll', syncViewport);
  syncViewport();

  const onWorkspaceCreated = (event: Event) => {
    const id = (event as CustomEvent<{ id?: string }>).detail?.id;
    if (!id) return;
    activeWorkspaceId = id;
    selectedNodeId = null;
    editingReader = false;
    activeFilter = { kind: 'all' };
    void refreshWorkspaces().then(() => switchTab('canvas'));
  };
  window.addEventListener(H5_WORKSPACE_CREATED_EVENT, onWorkspaceCreated);

  const unsubscribe = api.store.onExternalUpdate((event) => {
    if (event.workspaceId === activeWorkspaceId) {
      void refreshCanvas();
    }
  });

  syncTabVisibility();
  syncModeDataset();
  void refreshWorkspaces();

  return () => {
    vv?.removeEventListener('resize', syncViewport);
    vv?.removeEventListener('scroll', syncViewport);
    window.removeEventListener(H5_WORKSPACE_CREATED_EVENT, onWorkspaceCreated);
    unsubscribe();
    document.getElementById('pulse-h5-sheet-backdrop')?.remove();
    host.remove();
    delete document.documentElement.dataset.pulseH5Tab;
    delete document.documentElement.dataset.pulseH5Keyboard;
  };
}
