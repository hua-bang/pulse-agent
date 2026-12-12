import type { CanvasNode, CanvasSaveData } from '../../../../shared/canvas';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import { isMobileH5Viewport, nodeTerminalTarget, requestOpenWorkerTerminal } from '../../shared/workerTerminalEvents';
import { createWebPtyClient } from './webPtyClient';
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
} from './mobileCardsRender';
import { createMobileArtifactCache, resolveArtifactPreviewForNode } from './mobile/artifactPreview';
import { createCanvasChatDrawer } from './mobile/canvasChatDrawer';
import { bindCanvasNodeClick } from './mobile/canvasNodeClick';
import { createMobileDutyCenter } from './mobile/dutyCenter';
import { resolveInitialH5NavState } from './mobile/h5UrlState';
import { bindMobileReaderBodyActions } from './mobile/readerActions';
import {
  bindChatTopbarActions,
  bindMobileChatUx,
  syncMobileModeDataset,
  type MobileTab,
} from './mobileChatUx';
import {
  bindMobileViewport,
  countRunningMobileTasks,
  openMobileDrawer,
  renderMobileShellHtml,
  showH5Toast,
} from './mobileDrawer';
import { deleteMobileNodeWithUndo } from './mobile/h5SafeDelete';
import {
  bindReaderEdgeSwipe,
  openConnectionMenuSheet,
  openCreateWorkspaceSheet,
  openQuickCreateSheet,
  prefillChatComposer,
} from './mobileQuickActions';
import { handlePrimaryHostDrawerAction, renderPrimaryHostDrawerHtml } from './primaryHost';
import { consumePendingWebNav, readSavedWebWorkspaces } from './webWorkspaceList';
import {
  H5_CREATE_WORKSPACE_EVENT,
  H5_EXIT_GLOBAL_CHAT_EVENT,
  H5_FOCUS_NODE_EVENT,
  H5_JOIN_SHARED_EVENT,
  H5_OPEN_GLOBAL_CHAT_EVENT,
  H5_OPEN_SESSION_EVENT,
  H5_SELECT_WORKSPACE_EVENT,
  H5_WORKSPACE_CREATED_EVENT,
  type WebHostAuthSession,
} from './types';

/**
 * Mounts a compact, native-feeling H5 mobile shell (`<= 768px` only) over the
 * shared Pulse Canvas renderer.
 */
export function mountMobileWebShell(api: CanvasWorkspaceApi, session: WebHostAuthSession): () => void {
  const host = document.createElement('div');
  host.className = 'pulse-h5-shell';
  const canCreateWorkspace = session.role === 'admin' && !session.workspaceId;
  const usesGlobalChat = session.role !== 'viewer';
  const canEdit = session.role !== 'viewer';
  const showDuty = session.role === 'admin';

  host.innerHTML = renderMobileShellHtml({ canCreateWorkspace, canEdit, showDuty });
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

  const initialNav = resolveInitialH5NavState(consumePendingWebNav(), usesGlobalChat, session.workspaceId);
  let activeTab: MobileTab = initialNav.tab;
  let chatScope: 'global' | 'workspace' = initialNav.chatScope;
  let workspaces: Array<{ id: string; name: string; folderId?: string; icon?: unknown }> = [];
  let workspaceFolders: Array<{ id: string; name: string; icon?: unknown; parentId?: string }> = [];
  let activeWorkspaceId = initialNav.workspaceId;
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
  const syncModeDataset = () => syncMobileModeDataset(activeTab, chatScope, activeWorkspaceId || undefined);

  function renderWorkspaceOptions(): void {
    const activeName = getActiveWorkspaceName();
    canvasWsLabelEl.textContent = activeName;
    cardsWsLabelEl.textContent = activeName;
    chatScopeLabelEl.textContent = chatScope === 'global' ? 'Pulse Agent' : activeName;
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

  const artifactCache = createMobileArtifactCache(api);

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
    const artifactState = editingReader
      ? undefined
      : resolveArtifactPreviewForNode(artifactCache, activeWorkspaceId, node, renderReader);
    readerBodyEl.innerHTML = editingReader
      ? renderReaderEditorHtml(node)
      : renderReaderHtml(node, activeWorkspaceId, terminalOutput, mindmapZoom, artifactState);
    setReaderOpen(activeTab === 'cards');
  }

  const dutyCenter = createMobileDutyCenter({
    overlayEl: host.querySelector<HTMLElement>('[data-h5-view="duty"]'),
    badgeEl: host.querySelector<HTMLElement>('[data-h5-duty-badge]'),
    session,
    onToast: showH5Toast,
    onOpenChat: (target) => {
      chatScope = target.workspaceId && target.workspaceId !== '__global__' && target.workspaceId !== '__global_chat__' ? 'workspace' : 'global';
      if (chatScope === 'workspace' && target.workspaceId) activeWorkspaceId = target.workspaceId;
      switchTab('chat', true);
      if (target.sessionId) {
        const scopeWs = chatScope === 'global' ? '__global_chat__' : target.workspaceId;
        window.dispatchEvent(new CustomEvent(H5_OPEN_SESSION_EVENT, { detail: { workspaceId: scopeWs, sessionId: target.sessionId } }));
      } else {
        prefillChatComposer(`继续跟进「${target.title}」：`);
      }
    },
  });

  host.querySelector<HTMLButtonElement>('[data-h5-action="open-today"]')?.addEventListener('click', () => {
    dutyCenter.setVisible(!dutyCenter.isOpen());
  });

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

  const canvasChatDrawer = createCanvasChatDrawer(
    () => activeWorkspaceId,
    () => activeTab === 'canvas',
  );

  function switchTab(next: MobileTab, preserveScope = false): void {
    if (dutyCenter.isOpen()) dutyCenter.setVisible(false);
    const wasCanvasDrawerOpen = canvasChatDrawer.isOpen();
    if (wasCanvasDrawerOpen) {
      canvasChatDrawer.close();
      if (next === 'chat' && !preserveScope) chatScope = 'workspace';
    }
    activeTab = next;
    syncTabVisibility();
    renderWorkspaceOptions();
    if (next === 'chat' && chatScope === 'global') {
      window.dispatchEvent(new CustomEvent(H5_OPEN_GLOBAL_CHAT_EVENT));
    } else if (next === 'chat') {
      canvasChatDrawer.ensureDockChatOpen();
    } else {
      window.dispatchEvent(new CustomEvent(H5_EXIT_GLOBAL_CHAT_EVENT));
    }
    if ((next === 'canvas' || (next === 'chat' && chatScope === 'workspace')) && activeWorkspaceId && !document.querySelector('.right-dock')) {
      window.dispatchEvent(new CustomEvent(H5_SELECT_WORKSPACE_EVENT, { detail: { id: activeWorkspaceId } }));
    }
    syncModeDataset();
  }

  let canvasLoadSeq = 0;
  async function refreshCanvas(): Promise<void> {
    const targetWs = activeWorkspaceId;
    if (!targetWs) { renderCardsGrid(); return; }
    const seq = ++canvasLoadSeq;
    const [loaded, presence] = await Promise.all([api.store.load(targetWs), api.remoteVps.getPresence?.(targetWs).catch(() => null)]);
    if (seq !== canvasLoadSeq || activeWorkspaceId !== targetWs) return;
    if (loaded.ok) canvasData = loaded.data ?? null;
    if (presence?.ok) peerCount = Math.max(1, presence.peers.length);
    renderCardsGrid();
    if (selectedNodeId && !editingReader) renderReader();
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

  function openReader(node: CanvasNode): void {
    selectedNodeId = node.id;
    editingReader = false;
    terminalOutput = '';
    mindmapZoom = 1;
    renderReader();
    syncTabVisibility();
    if (node.type === 'terminal') void loadTerminalOutput(node.id);
  }

  const { subscribe } = createWebPtyClient(session, () => activeWorkspaceId);
  cardsEl.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    if (target?.closest('[data-h5-action="quick-create"]')) {
      triggerQuickCreate();
      return;
    }
    const btn = target?.closest<HTMLButtonElement>('[data-h5-node]');
    if (!btn?.dataset.h5Node) return;
    const node = canvasData?.nodes.find((item) => item.id === btn.dataset.h5Node);
    if (!node) return;
    const terminal = node.type === 'agent' && canEdit && isMobileH5Viewport() && nodeTerminalTarget(node, activeWorkspaceId);
    if (terminal) requestOpenWorkerTerminal({ ...terminal, subscribe });
    else openReader(node);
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

  bindMobileReaderBodyActions({
    readerBodyEl,
    api,
    getSelectedNodeId: () => selectedNodeId,
    getActiveWorkspaceId: () => activeWorkspaceId,
    getMindmapZoom: () => mindmapZoom,
    setMindmapZoom: (next) => { mindmapZoom = next; },
    setEditingReader: (editing) => { editingReader = editing; },
    renderReader,
    loadTerminalOutput,
    refreshCanvas,
    closeReader,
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
        currentEndpoint: session.endpoint,
        savedWorkspaces: readSavedWebWorkspaces(),
        primaryHostHtml: renderPrimaryHostDrawerHtml(session),
        onPrimaryHostAction: (action) => handlePrimaryHostDrawerAction(action, showH5Toast, session),
        onSelectGlobal: () => {
          chatScope = 'global';
          switchTab('chat', true);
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

  const unbindCanvasNodeClick = bindCanvasNodeClick({
    isCanvasTab: () => activeTab === 'canvas',
    getActiveWorkspaceId: () => activeWorkspaceId,
    findNode: (id) => (canvasData?.nodes ?? []).find((n) => n.id === id),
    canEdit,
    onOpenReader: (node) => {
      switchTab('cards');
      openReader(node);
    },
    onAskAgent: (node) => {
      canvasChatDrawer.open('half');
      prefillChatComposer(`请帮我分析一下「${node.title || '当前节点'}」：`);
    },
    onDelete: (node) => {
      void deleteMobileNodeWithUndo(api, activeWorkspaceId, node.id, '已删除节点', refreshCanvas);
    },
  });

  const refreshRunningTasks = async () => {
    runningCount = await countRunningMobileTasks(api.agent, usesGlobalChat, activeWorkspaceId);
    syncTabVisibility();
  };
  const unbindRunning = bindRunningTasksPolling(refreshRunningTasks);

  searchInput.addEventListener('input', (event) => {
    if ((event as InputEvent).isComposing) return;
    if (searchInput.value === searchQuery) return;
    searchQuery = searchInput.value;
    renderCardsGrid(false);
  });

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
  if (activeTab === 'chat' && chatScope === 'global') window.dispatchEvent(new CustomEvent(H5_OPEN_GLOBAL_CHAT_EVENT));
  else if (activeTab === 'chat') canvasChatDrawer.ensureDockChatOpen();
  void refreshWorkspaces().then(() => refreshRunningTasks());

  return () => {
    dutyCenter.destroy();
    unbindRunning();
    unbindCanvasNodeClick();
    canvasChatDrawer.destroy();
    unbindViewport();
    unbindChatUx();
    window.removeEventListener(H5_WORKSPACE_CREATED_EVENT, onWorkspaceCreated);
    unsubscribe();
    cleanupMobileShellDom(host);
  };
}
