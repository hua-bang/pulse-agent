import type { CanvasNode, CanvasSaveData } from '../../../../shared/canvas';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import {
  type CardFilter,
  escapeHtml,
  extractNodeText,
  findParentFrame,
  renderCardHtml,
  renderFilterChipsHtml,
  renderReaderEditorHtml,
  renderReaderHtml,
} from './mobileCardsRender';
import {
  bindMobileViewport,
  countRunningMobileTasks,
  openCanvasNodeSheet,
  openMobileDrawer,
  renderMobileShellHtml,
  showH5Toast,
} from './mobileDrawer';
import {
  deleteMobileNode,
  openConnectionMenuSheet,
  openQuickCreateSheet,
  prefillChatComposer,
  saveMobileNodeEdit,
} from './mobileQuickActions';
import {
  H5_CREATE_WORKSPACE_EVENT,
  H5_EXIT_GLOBAL_CHAT_EVENT,
  H5_FOCUS_NODE_EVENT,
  H5_JOIN_SHARED_EVENT,
  H5_OPEN_GLOBAL_CHAT_EVENT,
  H5_SELECT_WORKSPACE_EVENT,
  H5_WORKSPACE_CREATED_EVENT,
  type WebHostAuthSession,
} from './types';

type MobileTab = 'chat' | 'cards' | 'canvas';

/**
 * Mounts a compact, native-feeling H5 mobile shell (`<= 768px` only) over the
 * shared Pulse Canvas renderer: unified floating chrome, 3-tab frosted-glass
 * pill bar (对话 / 卡片 / 画布) defaulting to Global Agent chat when not
 * workspace-locked, 2-column masonry cards with SVG mindmap previews & filters,
 * quick create FAB, inline card editor, canvas node bottom sheet, background
 * task indicator, and `visualViewport` keyboard adaptation.
 */
export function mountMobileWebShell(api: CanvasWorkspaceApi, session: WebHostAuthSession): () => void {
  const host = document.createElement('div');
  host.className = 'pulse-h5-shell';
  const canCreateWorkspace = session.role === 'admin' && !session.workspaceId;
  const usesGlobalChat = session.role !== 'viewer';
  const canEdit = session.role !== 'viewer';

  host.innerHTML = renderMobileShellHtml({ canCreateWorkspace, canEdit });
  document.body.appendChild(host);

  const canvasTopbar = host.querySelector<HTMLElement>('[data-h5-canvas-topbar]')!;
  const canvasWsLabelEl = host.querySelector<HTMLElement>('[data-h5-canvas-ws-label]')!;
  const runningPillEl = host.querySelector<HTMLButtonElement>('[data-h5-running-pill]')!;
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

  let activeTab: MobileTab = usesGlobalChat ? 'chat' : 'cards';
  let workspaces: Array<{ id: string; name: string }> = [];
  let activeWorkspaceId = session.workspaceId ?? '';
  let canvasData: CanvasSaveData | null = null;
  let searchQuery = '';
  let activeFilter: CardFilter = { kind: 'all' };
  let selectedNodeId: string | null = null;
  let editingReader = false;
  let terminalOutput = '';
  let mindmapZoom = 1;
  let runningCount = 0;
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
    const activeName = workspaces.find((w) => w.id === activeWorkspaceId)?.name || '工作区';
    canvasWsLabelEl.textContent = activeName;
    onlineEl.textContent = `${peerCount} 人在线`;
  }

  function renderCardsGrid(): void {
    const nodes = canvasData?.nodes ?? [];
    const frames = nodes.filter((n) => n.type === 'frame');
    const contentNodes = nodes.filter((n) => n.type !== 'frame');
    filtersEl.innerHTML = renderFilterChipsHtml(contentNodes, frames, activeFilter);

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
      editToggleBtn.hidden = node.type === 'terminal' || node.type === 'mindmap';
    }
    readerBodyEl.innerHTML = editingReader
      ? renderReaderEditorHtml(node)
      : renderReaderHtml(node, activeWorkspaceId, terminalOutput, mindmapZoom);
    readerOverlay.hidden = activeTab !== 'cards';
  }

  function syncTabVisibility(): void {
    for (const btn of tabButtons) {
      btn.classList.toggle('is-active', btn.dataset.h5Tab === activeTab);
    }
    canvasTopbar.hidden = activeTab !== 'canvas';
    runningPillEl.hidden = runningCount <= 0 || activeTab === 'chat';
    if (runningCount > 0) {
      runningPillEl.textContent = `● ${runningCount} 个后台任务运行中 · 查看 →`;
    }
    cardsOverlay.hidden = activeTab !== 'cards' || Boolean(selectedNodeId);
    readerOverlay.hidden = activeTab !== 'cards' || !selectedNodeId;
  }

  function switchTab(next: MobileTab): void {
    activeTab = next;
    syncTabVisibility();
    if (usesGlobalChat) {
      if (next === 'chat') {
        window.dispatchEvent(new CustomEvent(H5_OPEN_GLOBAL_CHAT_EVENT));
      } else {
        window.dispatchEvent(new CustomEvent(H5_EXIT_GLOBAL_CHAT_EVENT));
      }
    } else if (next !== 'chat') {
      window.dispatchEvent(new CustomEvent(H5_EXIT_GLOBAL_CHAT_EVENT));
    }
    if ((next === 'canvas' || (next === 'chat' && !usesGlobalChat)) && activeWorkspaceId && !document.querySelector('.right-dock')) {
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
    mindmapZoom = 1;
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
    if (target?.closest('[data-h5-action="mm-zoom-in"]')) {
      mindmapZoom = Math.min(2, Math.round((mindmapZoom + 0.25) * 100) / 100);
      renderReader();
      return;
    }
    if (target?.closest('[data-h5-action="mm-zoom-out"]')) {
      mindmapZoom = Math.max(0.5, Math.round((mindmapZoom - 0.25) * 100) / 100);
      renderReader();
      return;
    }
    if (target?.closest('[data-h5-action="mm-zoom-reset"]')) {
      mindmapZoom = 1;
      renderReader();
      return;
    }
    if (target?.closest('[data-h5-action="refresh-term"]') && selectedNodeId) {
      void loadTerminalOutput(selectedNodeId);
      return;
    }
    if (target?.closest('[data-h5-action="delete-node"]') && selectedNodeId && activeWorkspaceId) {
      const targetId = selectedNodeId;
      void deleteMobileNode(api, activeWorkspaceId, targetId).then(async (ok) => {
        if (!ok) return;
        selectedNodeId = null;
        editingReader = false;
        syncTabVisibility();
        await refreshCanvas();
        showH5Toast('已删除卡片');
      });
    }
  });

  readerBodyEl.addEventListener('submit', (event) => {
    const form = (event.target as Element | null)?.closest<HTMLFormElement>('#pulse-h5-edit-form');
    if (!form || !selectedNodeId || !activeWorkspaceId) return;
    event.preventDefault();
    const titleVal = form.querySelector<HTMLInputElement>('#pulse-h5-edit-title')?.value.trim() ?? '';
    const bodyVal = form.querySelector<HTMLInputElement | HTMLTextAreaElement>('#pulse-h5-edit-body')?.value;
    const errorEl = form.querySelector<HTMLElement>('#pulse-h5-edit-error');
    void saveMobileNodeEdit(api, activeWorkspaceId, selectedNodeId, titleVal, bodyVal).then(async (res) => {
      if (res.ok) {
        editingReader = false;
        await refreshCanvas();
        showH5Toast('已保存修改');
      } else if (errorEl) {
        errorEl.textContent = res.error || '保存失败';
        errorEl.hidden = false;
      }
    });
  });

  host.querySelector<HTMLButtonElement>('[data-h5-action="locate-node"]')?.addEventListener('click', () => {
    if (!selectedNodeId || !activeWorkspaceId) return;
    const nodeId = selectedNodeId;
    selectedNodeId = null;
    editingReader = false;
    switchTab('canvas');
    window.dispatchEvent(new CustomEvent(H5_FOCUS_NODE_EVENT, { detail: { workspaceId: activeWorkspaceId, nodeId } }));
  });

  host.querySelector<HTMLButtonElement>('[data-h5-action="ask-node"]')?.addEventListener('click', () => {
    const node = (canvasData?.nodes ?? []).find((n) => n.id === selectedNodeId);
    const title = node?.title?.trim() || '当前卡片';
    switchTab('chat');
    prefillChatComposer(`请帮我分析一下「${title}」这张卡片的内容：`);
  });

  const selectWorkspaceById = (id: string) => {
    activeWorkspaceId = id;
    selectedNodeId = null;
    editingReader = false;
    activeFilter = { kind: 'all' };
    renderWorkspaceOptions();
    void api.store.save('__workspaces__', { activeId: activeWorkspaceId });
    window.dispatchEvent(new CustomEvent(H5_SELECT_WORKSPACE_EVENT, { detail: { id: activeWorkspaceId } }));
    void refreshCanvas();
  };

  const triggerCreateWorkspace = () => {
    const name = window.prompt('新工作区名称', '')?.trim();
    if (name === undefined) return;
    window.dispatchEvent(new CustomEvent(H5_CREATE_WORKSPACE_EVENT, { detail: { name } }));
  };

  const triggerQuickCreate = () => {
    if (!activeWorkspaceId) return;
    const frames = (canvasData?.nodes ?? []).filter((n) => n.type === 'frame');
    openQuickCreateSheet({
      api,
      workspaceId: activeWorkspaceId,
      frames,
      onCreated: () => {
        void refreshCanvas();
        showH5Toast('已创建新卡片');
      },
    });
  };

  host.querySelectorAll<HTMLButtonElement>('[data-h5-action="quick-create"]').forEach((btn) => {
    btn.addEventListener('click', triggerQuickCreate);
  });

  host.querySelectorAll<HTMLButtonElement>('[data-h5-action="open-drawer"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openMobileDrawer({
        workspaces,
        activeWorkspaceId,
        usesGlobalChat,
        canCreateWorkspace,
        peerCount,
        onSelectGlobal: () => switchTab('chat'),
        onSelectWorkspace: (id) => {
          selectWorkspaceById(id);
          if (activeTab === 'chat') switchTab('cards');
        },
        onRemoveWorkspace: (id) => {
          void api.remoteVps?.removeConfig?.(id).then(() => {
            void refreshWorkspaces();
          });
        },
        onCreateWorkspace: triggerCreateWorkspace,
        onJoinShared: () => window.dispatchEvent(new CustomEvent(H5_JOIN_SHARED_EVENT)),
        onOpenMenu: () => openConnectionMenuSheet({ api, session, workspaceId: activeWorkspaceId }),
      });
    });
  });

  host.querySelectorAll<HTMLButtonElement>('[data-h5-action="more"]').forEach((btn) => {
    btn.addEventListener('click', () => openConnectionMenuSheet({ api, session, workspaceId: activeWorkspaceId }));
  });

  host.querySelector<HTMLButtonElement>('[data-h5-action="new-ws"]')?.addEventListener('click', triggerCreateWorkspace);
  host.querySelector<HTMLButtonElement>('[data-h5-action="join-ws"]')?.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent(H5_JOIN_SHARED_EVENT));
  });
  runningPillEl.addEventListener('click', () => switchTab('chat'));

  wsSelect.addEventListener('change', () => selectWorkspaceById(wsSelect.value));

  const onCanvasNodeClick = (event: MouseEvent) => {
    if (activeTab !== 'canvas' || window.innerWidth > 768) return;
    const target = event.target as Element | null;
    if (!target || target.closest('button, a, input, textarea, [contenteditable="true"]')) return;
    const header = target.closest('.node-header');
    const nodeEl = header?.closest<HTMLElement>('.canvas-node[data-node-id]');
    const nodeId = nodeEl?.dataset.nodeId;
    if (!nodeId || !activeWorkspaceId) return;
    const node = (canvasData?.nodes ?? []).find((n) => n.id === nodeId);
    if (!node) return;
    openCanvasNodeSheet({
      node,
      canEdit,
      onOpenReader: () => {
        selectedNodeId = node.id;
        editingReader = false;
        mindmapZoom = 1;
        switchTab('cards');
        renderReader();
        syncTabVisibility();
        if (node.type === 'terminal') void loadTerminalOutput(node.id);
      },
      onAskAgent: () => {
        switchTab('chat');
        prefillChatComposer(`请帮我分析一下「${node.title || '当前节点'}」：`);
      },
      onDelete: () => {
        void deleteMobileNode(api, activeWorkspaceId, node.id).then(async (ok) => {
          if (ok) {
            await refreshCanvas();
            showH5Toast('已删除节点');
          }
        });
      },
    });
  };
  document.addEventListener('click', onCanvasNodeClick);

  const refreshRunningTasks = async () => {
    runningCount = await countRunningMobileTasks(api.agent, usesGlobalChat, activeWorkspaceId);
    syncTabVisibility();
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') void refreshRunningTasks();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  const runningTimer = window.setInterval(() => void refreshRunningTasks(), 20_000);

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    renderCardsGrid();
  });

  const unbindViewport = bindMobileViewport();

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

  if (usesGlobalChat) {
    document.documentElement.dataset.pulseH5Global = 'true';
  }
  syncTabVisibility();
  syncModeDataset();
  if (usesGlobalChat) {
    window.dispatchEvent(new CustomEvent(H5_OPEN_GLOBAL_CHAT_EVENT));
  }
  void refreshWorkspaces().then(() => refreshRunningTasks());

  return () => {
    window.clearInterval(runningTimer);
    document.removeEventListener('click', onCanvasNodeClick);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    unbindViewport();
    window.removeEventListener(H5_WORKSPACE_CREATED_EVENT, onWorkspaceCreated);
    unsubscribe();
    document.getElementById('pulse-h5-sheet-backdrop')?.remove();
    document.getElementById('pulse-h5-drawer-backdrop')?.remove();
    document.getElementById('pulse-h5-node-sheet-backdrop')?.remove();
    document.getElementById('pulse-h5-toast')?.remove();
    host.remove();
    delete document.documentElement.dataset.pulseH5Tab;
    delete document.documentElement.dataset.pulseH5Global;
  };
}
