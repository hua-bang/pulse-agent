import type { CanvasSaveData } from '../../../../shared/canvas';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import {
  type CardFilter,
  bindRunningTasksPolling,
  cleanupMobileShellDom,
  filterContentNodes,
  loadMobileWorkspaces,
  renderCardHtml,
  renderCardsEmptyHtml,
  renderFilterChipsHtml,
  renderReaderEditorHtml,
  renderReaderHtml,
  resolveCardFilterClick,
  resolveMindmapZoomAction,
} from './mobileCardsRender';
import { bindMobileChatUx, syncMobileModeDataset, type MobileTab } from './mobileChatUx';
import {
  bindMobileViewport,
  countRunningMobileTasks,
  openCanvasNodeSheet,
  openMobileDrawer,
  renderMobileShellHtml,
  showH5Toast,
} from './mobileDrawer';
import {
  bindChatTopbarActions,
  bindReaderEdgeSwipe,
  deleteMobileNode,
  openConnectionMenuSheet,
  openCreateWorkspaceSheet,
  openQuickCreateSheet,
  prefillChatComposer,
  submitMobileEditForm,
} from './mobileQuickActions';
import { handlePrimaryHostDrawerAction, renderPrimaryHostDrawerHtml } from './primaryHost';
import { wasRecentCanvasGesture } from './touchBridge';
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

/**
 * Mounts a compact, native-feeling H5 mobile shell (`<= 768px` only) over the
 * shared Pulse Canvas renderer: unified 3-tab topbar, frosted-glass pill bar
 * (对话 / 卡片 / 画布), animated slide drawer & bottom sheets, swipe-back card
 * reader, quick create FAB, background task pill, and visualViewport keyboard sync.
 */
export function mountMobileWebShell(api: CanvasWorkspaceApi, session: WebHostAuthSession): () => void {
  const host = document.createElement('div');
  host.className = 'pulse-h5-shell';
  const canCreateWorkspace = session.role === 'admin' && !session.workspaceId;
  const usesGlobalChat = session.role !== 'viewer';
  const canEdit = session.role !== 'viewer';

  host.innerHTML = renderMobileShellHtml({ canCreateWorkspace, canEdit });
  document.body.appendChild(host);

  const chatTopbar = host.querySelector<HTMLElement>('[data-h5-chat-topbar]')!;
  const chatScopeLabelEl = host.querySelector<HTMLElement>('[data-h5-chat-scope-label]')!;
  const canvasTopbar = host.querySelector<HTMLElement>('[data-h5-canvas-topbar]')!;
  const canvasWsLabelEl = host.querySelector<HTMLElement>('[data-h5-canvas-ws-label]')!;
  const cardsWsLabelEl = host.querySelector<HTMLElement>('[data-h5-cards-ws-label]')!;
  const runningPillEl = host.querySelector<HTMLButtonElement>('[data-h5-running-pill]')!;
  const cardsOverlay = host.querySelector<HTMLElement>('[data-h5-view="cards"]')!;
  const readerOverlay = host.querySelector<HTMLElement>('[data-h5-view="reader"]')!;
  const readerBodyEl = host.querySelector<HTMLElement>('[data-h5-reader-body]')!;
  const editToggleBtn = host.querySelector<HTMLButtonElement>('[data-h5-action="toggle-edit"]');
  const searchInput = host.querySelector<HTMLInputElement>('#pulse-h5-search')!;
  const filtersEl = host.querySelector<HTMLElement>('[data-h5-filters]')!;
  const cardsEl = host.querySelector<HTMLElement>('[data-h5-cards]')!;
  const tabButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-h5-tab]'));

  let activeTab: MobileTab = usesGlobalChat ? 'chat' : 'cards';
  let chatScope: 'global' | 'workspace' = usesGlobalChat ? 'global' : 'workspace';
  let workspaces: Array<{ id: string; name: string; folderId?: string; icon?: unknown }> = [];
  let workspaceFolders: Array<{ id: string; name: string; icon?: unknown; parentId?: string }> = [];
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

  const getActiveWorkspaceName = () => workspaces.find((w) => w.id === activeWorkspaceId)?.name || '工作区';

  const syncModeDataset = () => syncMobileModeDataset(activeTab, chatScope);

  function renderWorkspaceOptions(): void {
    const activeName = getActiveWorkspaceName();
    canvasWsLabelEl.textContent = activeName;
    cardsWsLabelEl.textContent = activeName;
    chatScopeLabelEl.textContent = chatScope === 'global' ? '全局 Agent' : activeName;
  }

  function renderCardsGrid(rebuildFilters = true): void {
    const nodes = canvasData?.nodes ?? [];
    const frames = nodes.filter((n) => n.type === 'frame');
    const contentNodes = nodes.filter((n) => n.type !== 'frame');
    const hasNoCards = contentNodes.length === 0;
    cardsOverlay.classList.toggle('is-empty-workspace', hasNoCards);
    filtersEl.hidden = hasNoCards;
    if (rebuildFilters && !hasNoCards) {
      const prevScrollLeft = filtersEl.scrollLeft;
      filtersEl.innerHTML = renderFilterChipsHtml(contentNodes, frames, activeFilter);
      filtersEl.scrollLeft = prevScrollLeft;
    }

    const filtered = filterContentNodes(contentNodes, frames, activeFilter, searchQuery);

    if (filtered.length === 0) {
      cardsEl.className = 'pulse-h5-masonry is-empty';
      cardsEl.innerHTML = renderCardsEmptyHtml(Boolean(searchQuery.trim()), canEdit);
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

  function setReaderOpen(open: boolean): void {
    readerOverlay.classList.toggle('is-open', open);
    readerOverlay.setAttribute('aria-hidden', open ? 'false' : 'true');
  }

  function renderReader(): void {
    if (!selectedNodeId) {
      setReaderOpen(false);
      return;
    }
    const node = (canvasData?.nodes ?? []).find((n) => n.id === selectedNodeId);
    if (!node) {
      selectedNodeId = null;
      editingReader = false;
      setReaderOpen(false);
      return;
    }
    if (editToggleBtn) {
      editToggleBtn.textContent = editingReader ? '取消' : '编辑';
      editToggleBtn.hidden = node.type === 'terminal' || node.type === 'mindmap';
    }
    readerBodyEl.innerHTML = editingReader
      ? renderReaderEditorHtml(node)
      : renderReaderHtml(node, activeWorkspaceId, terminalOutput, mindmapZoom);
    setReaderOpen(activeTab === 'cards');
  }

  function syncTabVisibility(): void {
    for (const btn of tabButtons) {
      btn.classList.toggle('is-active', btn.dataset.h5Tab === activeTab);
    }
    chatTopbar.hidden = activeTab !== 'chat';
    canvasTopbar.hidden = activeTab !== 'canvas';
    runningPillEl.hidden = runningCount <= 0 || activeTab === 'chat';
    if (runningCount > 0) {
      runningPillEl.textContent = `● ${runningCount} 个后台任务运行中 · 查看 →`;
    }
    cardsOverlay.hidden = activeTab !== 'cards';
    setReaderOpen(activeTab === 'cards' && Boolean(selectedNodeId));
  }

  function switchTab(next: MobileTab): void {
    activeTab = next;
    syncTabVisibility();
    renderWorkspaceOptions();
    if (next === 'chat' && chatScope === 'global') {
      window.dispatchEvent(new CustomEvent(H5_OPEN_GLOBAL_CHAT_EVENT));
    } else if (next === 'chat') {
      window.dispatchEvent(new CustomEvent(H5_EXIT_GLOBAL_CHAT_EVENT, { detail: { keepDockOpen: true } }));
      const dock = document.querySelector<HTMLElement>('.right-dock');
      if (dock && dock.dataset.expanded !== 'true') document.querySelector<HTMLButtonElement>('.chat-floating-button')?.click();
      if (dock && !dock.querySelector('.right-dock__pane--chat.right-dock__pane--active')) {
        dock.querySelector<HTMLButtonElement>('.right-dock__tab--chat')?.click();
      }
    } else {
      window.dispatchEvent(new CustomEvent(H5_EXIT_GLOBAL_CHAT_EVENT));
    }
    if ((next === 'canvas' || (next === 'chat' && chatScope === 'workspace')) && activeWorkspaceId && !document.querySelector('.right-dock')) {
      window.dispatchEvent(new CustomEvent(H5_SELECT_WORKSPACE_EVENT, { detail: { id: activeWorkspaceId } }));
    }
    syncModeDataset();
  }

  async function refreshCanvas(): Promise<void> {
    if (!activeWorkspaceId) {
      renderCardsGrid();
      return;
    }
    const [loaded, presence] = await Promise.all([
      api.store.load(activeWorkspaceId),
      api.remoteVps.getPresence?.(activeWorkspaceId).catch(() => null),
    ]);
    if (loaded.ok) canvasData = loaded.data ?? null;
    if (presence?.ok) peerCount = Math.max(1, presence.peers.length);
    renderCardsGrid();
    if (selectedNodeId) renderReader();
  }

  async function refreshWorkspaces(): Promise<void> {
    const { workspaces: list, folders, activeId } = await loadMobileWorkspaces((id) => api.store.load(id));
    workspaceFolders = folders;
    if (list.length > 0) {
      workspaces = list;
      if (!activeWorkspaceId || !workspaces.some((w) => w.id === activeWorkspaceId)) activeWorkspaceId = activeId || workspaces[0].id;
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
    const next = resolveCardFilterClick(event.target as Element | null);
    if (!next) return;
    activeFilter = next;
    renderCardsGrid();
  });

  cardsEl.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    if (target?.closest('[data-h5-action="quick-create"]')) {
      triggerQuickCreate();
      return;
    }
    const btn = target?.closest<HTMLButtonElement>('[data-h5-node]');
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

  const closeReader = () => {
    selectedNodeId = null;
    editingReader = false;
    syncTabVisibility();
  };
  host.querySelector<HTMLButtonElement>('[data-h5-action="back"]')?.addEventListener('click', closeReader);
  bindReaderEdgeSwipe(readerOverlay, () => Boolean(selectedNodeId), closeReader);

  editToggleBtn?.addEventListener('click', () => {
    editingReader = !editingReader;
    renderReader();
  });

  readerBodyEl.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    const nextZoom = resolveMindmapZoomAction(target, mindmapZoom);
    if (nextZoom !== null) {
      mindmapZoom = nextZoom;
      renderReader();
      return;
    }
    if (target?.closest('[data-h5-action="refresh-term"]') && selectedNodeId) {
      void loadTerminalOutput(selectedNodeId);
      return;
    }
    const delBtn = target?.closest<HTMLButtonElement>('[data-h5-action="delete-node"]');
    if (delBtn && selectedNodeId && activeWorkspaceId) {
      const targetId = selectedNodeId;
      delBtn.disabled = true;
      delBtn.textContent = '删除中...';
      void deleteMobileNode(api, activeWorkspaceId, targetId).then(async (ok) => {
        if (!ok) {
          delBtn.disabled = false;
          delBtn.textContent = '删除卡片';
          return;
        }
        closeReader();
        await refreshCanvas();
        showH5Toast('已删除卡片');
      });
    }
  });

  readerBodyEl.addEventListener('submit', (event) => {
    const form = (event.target as Element | null)?.closest<HTMLFormElement>('#pulse-h5-edit-form');
    if (!form || !selectedNodeId || !activeWorkspaceId) return;
    event.preventDefault();
    void submitMobileEditForm(form, api, activeWorkspaceId, selectedNodeId, async () => {
      editingReader = false;
      await refreshCanvas();
      showH5Toast('已保存修改');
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
    chatScope = 'workspace';
    switchTab('chat');
    prefillChatComposer(`请帮我分析一下「${title}」这张卡片的内容：`);
  });

  const selectWorkspaceById = (id: string) => {
    activeWorkspaceId = id;
    chatScope = 'workspace';
    selectedNodeId = null;
    editingReader = false;
    activeFilter = { kind: 'all' };
    renderWorkspaceOptions();
    void api.store.save('__workspaces__', { activeId: activeWorkspaceId });
    window.dispatchEvent(new CustomEvent(H5_SELECT_WORKSPACE_EVENT, { detail: { id: activeWorkspaceId } }));
    void refreshCanvas();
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

  const openMenu = () =>
    openConnectionMenuSheet({
      api,
      session,
      workspaceId: activeWorkspaceId,
      workspaceName: getActiveWorkspaceName(),
    });

  host.querySelectorAll<HTMLButtonElement>('[data-h5-action="quick-create"]').forEach((btn) => {
    btn.addEventListener('click', triggerQuickCreate);
  });

  host.querySelectorAll<HTMLButtonElement>('[data-h5-action="open-drawer"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      openMobileDrawer({
        workspaces,
        folders: workspaceFolders,
        activeWorkspaceId,
        usesGlobalChat,
        isGlobalActive: chatScope === 'global',
        canCreateWorkspace,
        peerCount,
        primaryHostHtml: renderPrimaryHostDrawerHtml(session),
        onPrimaryHostAction: (action) => handlePrimaryHostDrawerAction(action, showH5Toast),
        onSelectGlobal: () => {
          chatScope = 'global';
          switchTab('chat');
        },
        onSelectWorkspace: (id) => {
          selectWorkspaceById(id);
          if (activeTab === 'chat') switchTab('chat');
        },
        onRemoveWorkspace: (id) => {
          void api.remoteVps?.removeConfig?.(id).then(() => {
            showH5Toast('已移除工作区');
            void refreshWorkspaces();
          });
        },
        onCreateWorkspace: () =>
          openCreateWorkspaceSheet({
            onCreate: (name) => window.dispatchEvent(new CustomEvent(H5_CREATE_WORKSPACE_EVENT, { detail: { name } })),
          }),
        onJoinShared: () => window.dispatchEvent(new CustomEvent(H5_JOIN_SHARED_EVENT)),
        onOpenMenu: openMenu,
      });
    });
  });

  host.querySelectorAll<HTMLButtonElement>('[data-h5-action="more"]').forEach((btn) => {
    btn.addEventListener('click', openMenu);
  });
  bindChatTopbarActions(host);
  runningPillEl.addEventListener('click', () => switchTab('chat'));

  const jumpToWorkspaceChat = () => {
    window.setTimeout(() => { chatScope = 'workspace'; switchTab('chat'); }, 60);
  };

  const onCanvasNodeClick = (event: MouseEvent) => {
    if (activeTab !== 'canvas' || window.innerWidth > 768 || wasRecentCanvasGesture()) return;
    const target = event.target as Element | null;
    if (!target) return;
    if (target.closest('.node-add-to-chat')) { jumpToWorkspaceChat(); return; }
    if (target.closest('button, a, input, textarea, [contenteditable="true"]')) return;
    const nodeId = target.closest('.node-header')?.closest<HTMLElement>('.canvas-node[data-node-id]')?.dataset.nodeId;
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
        chatScope = 'workspace';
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
  const onNodeAskSubmit = (event: Event) => {
    if (activeTab === 'canvas' && window.innerWidth <= 768 && (event.target as Element | null)?.matches('form.node-ask-bar')) {
      jumpToWorkspaceChat();
    }
  };
  document.addEventListener('click', onCanvasNodeClick);
  document.addEventListener('submit', onNodeAskSubmit);

  const refreshRunningTasks = async () => {
    runningCount = await countRunningMobileTasks(api.agent, usesGlobalChat, activeWorkspaceId);
    syncTabVisibility();
  };
  const unbindRunning = bindRunningTasksPolling(refreshRunningTasks);

  searchInput.addEventListener('input', () => { searchQuery = searchInput.value; renderCardsGrid(false); });

  const unbindViewport = bindMobileViewport();
  const unbindChatUx = bindMobileChatUx(host, () => activeTab);

  const onWorkspaceCreated = (event: Event) => {
    const id = (event as CustomEvent<{ id?: string }>).detail?.id;
    if (!id) return;
    activeWorkspaceId = id;
    chatScope = 'workspace';
    selectedNodeId = null;
    editingReader = false;
    activeFilter = { kind: 'all' };
    void refreshWorkspaces().then(() => switchTab('canvas'));
  };
  window.addEventListener(H5_WORKSPACE_CREATED_EVENT, onWorkspaceCreated);

  const unsubscribe = api.store.onExternalUpdate((event) => {
    if (event.workspaceId === activeWorkspaceId) void refreshCanvas();
  });

  syncTabVisibility();
  syncModeDataset();
  if (usesGlobalChat) window.dispatchEvent(new CustomEvent(H5_OPEN_GLOBAL_CHAT_EVENT));
  void refreshWorkspaces().then(() => refreshRunningTasks());

  return () => {
    unbindRunning();
    document.removeEventListener('click', onCanvasNodeClick);
    document.removeEventListener('submit', onNodeAskSubmit);
    unbindViewport();
    unbindChatUx();
    window.removeEventListener(H5_WORKSPACE_CREATED_EVENT, onWorkspaceCreated);
    unsubscribe();
    cleanupMobileShellDom(host);
  };
}
