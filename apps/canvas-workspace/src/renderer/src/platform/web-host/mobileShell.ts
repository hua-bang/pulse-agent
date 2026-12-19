import { bindH5History, type Visit } from './mobile/navigation/history';
import { bindCardGrid } from './mobile/navigation/cards';
import type { CanvasNode, CanvasSaveData } from '../../../../shared/canvas';
import { createWorkspaceSwitch, type MobileApi } from './mobile/workspaceSwitch';
import { isMobileH5Viewport, nodeTerminalTarget, requestOpenWorkerTerminal } from '../../shared/workerTerminalEvents';
import { createWebPtyClient } from './webPtyClient';
import {
  cleanupMobileShellDom,
  loadMobileWorkspaces,
  renderReaderEditorHtml,
  renderReaderHtml,
} from './mobileCardsRender';
import { createMobileArtifactCache, resolveArtifactPreviewForNode } from './mobile/artifactPreview';
import { createCanvasChatDrawer } from './mobile/canvasChatDrawer';
import { bindCanvasNodeClick } from './mobile/canvasNodeClick';
import { installTabShortcuts } from './mobile/tabShortcuts';
import { mountAttention } from './mobile/attention';
import { createTaskReturn, type PageSession } from './mobile/taskReturn';
import { projectH5Route, resolveInitialH5NavState } from './mobile/h5UrlState';
import { bindMobileReaderBodyActions } from './mobile/readerActions';
import { createReaderDrafts } from './mobile/readerDrafts';
import {
  bindChatTopbarActions,
  bindMobileChatUx,
  syncMobileModeDataset,
  type MobileTab,
} from './mobileChatUx';
import {
  bindMobileViewport,
  renderMobileShellHtml,
  showH5Toast,
} from './mobileDrawer';
import { deleteMobileNodeWithUndo, showH5ActionToast } from './mobile/h5SafeDelete';
import {
  bindReaderEdgeSwipe,
  openConnectionMenuSheet,
  openQuickCreateSheet,
  requestNodeMention,
} from './mobileQuickActions';
import { bindSessionDrawer } from './mobile/sessionDrawer';
import { consumePendingWebNav } from './webWorkspaceList';
import {
  H5_FOCUS_NODE_EVENT,
  H5_OPEN_GLOBAL_CHAT_EVENT,
  H5_WORKSPACE_CREATED_EVENT,
  type WebHostAuthSession,
} from './types';

/**
 * Mounts a compact, native-feeling H5 mobile shell (`<= 768px` only) over the
 * shared Pulse Canvas renderer.
 */
export function mountMobileWebShell(api: MobileApi, session: WebHostAuthSession): () => void {
  const host = document.createElement('div');
  host.className = 'pulse-h5-shell';
  const canCreateWorkspace = session.role === 'admin' && !session.workspaceId;
  const usesGlobalChat = session.role !== 'viewer';
  const canEdit = session.role !== 'viewer';
  const canUseRuntime = session.role === 'admin' || session.role === 'collaborator';

  host.innerHTML = renderMobileShellHtml({ canCreateWorkspace, canEdit, showDuty: canUseRuntime });
  document.body.appendChild(host);
  if (canUseRuntime) document.documentElement.dataset.pulseH5Runtime = 'true';

  const chatTopbar = host.querySelector<HTMLElement>('[data-h5-chat-topbar]')!;
  const canvasTopbar = host.querySelector<HTMLElement>('[data-h5-canvas-topbar]')!;
  const canvasWsLabelEl = host.querySelector<HTMLElement>('[data-h5-canvas-ws-label]')!;
  const cardsWsLabelEl = host.querySelector<HTMLElement>('[data-h5-cards-ws-label]')!;
  const cardsOverlay = host.querySelector<HTMLElement>('[data-h5-view="cards"]')!;
  const readerOverlay = host.querySelector<HTMLElement>('[data-h5-view="reader"]')!;
  const readerBodyEl = host.querySelector<HTMLElement>('[data-h5-reader-body]')!;
  const editToggleBtn = host.querySelector<HTMLButtonElement>('[data-h5-action="toggle-edit"]');

  const initialNav = resolveInitialH5NavState(consumePendingWebNav(), usesGlobalChat, session.workspaceId);
  let activeTab: MobileTab = initialNav.tab;
  let chatScope: 'global' | 'workspace' = usesGlobalChat ? initialNav.chatScope : 'workspace';
  let workspaces: Array<{ id: string; name: string; folderId?: string; icon?: unknown }> = [];
  let workspaceFolders: Array<{ id: string; name: string; icon?: unknown; parentId?: string }> = [];
  let activeWorkspaceId = initialNav.workspaceId;
  let canvasData: CanvasSaveData | null = null;
  let selectedNodeId: string | null = null;
  let editingReader = false;
  let terminalOutput = '';
  let mindmapZoom = 1;
  let peerCount = 1;

  const workspaceName = (id = activeWorkspaceId) => workspaces.find((item) => item.id === id)?.name || '工作区';
  const syncModeDataset = () => syncMobileModeDataset(activeTab, chatScope, activeWorkspaceId || undefined);

  function renderWorkspaceOptions(): void {
    const activeName = workspaceName();
    canvasWsLabelEl.textContent = activeName;
    cardsWsLabelEl.textContent = activeName;
    chatHeader.refresh();
  }

  const grid = bindCardGrid(host, canEdit, () => canvasData);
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
  const drafts = createReaderDrafts(session);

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
      ? renderReaderEditorHtml(node, workspaceName())
      : renderReaderHtml(node, workspaceName(), terminalOutput, mindmapZoom, artifactState);
    if (editingReader) drafts.bind(readerBodyEl, activeWorkspaceId, node.id);
    setReaderOpen(activeTab === 'cards');
  }

  const journey = createTaskReturn(host, () => ({ tab: activeTab, scope: chatScope, project: workspaceName() }), (origin, page) => {
    chatScope = origin.scope;
    browser.consume();
    switchTab(origin.tab, true, page);
    void dutyCenter.refresh();
  }, (mode) => canvasChatDrawer.open(mode));
  let manifestKnown = false;
  const localProjects = () => manifestKnown ? workspaces.filter((entry) => !api.requiresSignIn?.(entry.id)) : null;
  const dutyCenter = mountAttention({
    api, host, session, toast: showH5ActionToast, workspaces: localProjects,
    retryManifest: refreshWorkspaces,
    current: journey.target,
    activeTab: () => activeTab,
    returnToTab: journey.returnToTab,
    open: (target) => {
      if (navigation.busy()) return;
      journey.begin(target);
      chatScope = 'global';
      switchTab('chat', true, target);
    },
  });

  function syncTabVisibility(): void {
    dutyCenter.syncActions();
    chatTopbar.hidden = activeTab !== 'chat';
    canvasTopbar.hidden = activeTab !== 'canvas';
    cardsOverlay.hidden = activeTab !== 'cards';
    setReaderOpen(activeTab === 'cards' && Boolean(selectedNodeId));
  }

  let cancelMention: (() => void) | undefined;
  const canvasChatDrawer = createCanvasChatDrawer(
    () => activeWorkspaceId,
    () => activeTab === 'canvas',
    { onClose: () => cancelMention?.(), workspaceName, askNode },
  );

  function switchTab(next: MobileTab, preserveScope = false, page?: PageSession): void {
    cancelMention?.();
    if (!page) journey.clear();
    if (dutyCenter.isOpen()) dutyCenter.setVisible(false);
    const wasCanvasDrawerOpen = canvasChatDrawer.isOpen();
    if (wasCanvasDrawerOpen) {
      canvasChatDrawer.close();
      if (next === 'chat' && !preserveScope) chatScope = 'workspace';
    }
    activeTab = next;
    browser.record(page);
    syncTabVisibility();
    renderWorkspaceOptions();
    projectH5Route(next, chatScope, activeWorkspaceId, canvasChatDrawer.ensureDockChatOpen, page);
    syncModeDataset();
  }

  let canvasLoadSeq = 0;
  async function refreshCanvas(): Promise<void> {
    const targetWs = activeWorkspaceId;
    if (!targetWs) { grid.renderCardsGrid(); return; }
    const seq = ++canvasLoadSeq;
    void api.remoteVps.getPresence?.(targetWs).then((presence) => {
      if (presence.ok && seq === canvasLoadSeq) peerCount = Math.max(1, presence.peers.length);
    }).catch(() => {});
    const loaded = await api.store.load(targetWs).catch(() => null);
    if (seq !== canvasLoadSeq || activeWorkspaceId !== targetWs) return;
    if (!loaded?.ok) {
      if (!canvasData && !navigation.busy() && window.innerWidth <= 768) void navigation.select(targetWs);
      return;
    }
    canvasData = loaded.data ?? null;
    grid.renderCardsGrid();
    if (selectedNodeId && !editingReader) renderReader();
  }

  let manifestSeq = 0;
  let initialSelection = true;
  async function refreshWorkspaces(): Promise<void> {
    const ticket = ++manifestSeq;
    const manifest = await loadMobileWorkspaces((id) => api.store.load(id)).catch(() => null);
    if (!host.isConnected || ticket !== manifestSeq) return;
    manifestKnown = Boolean(manifest);
    if (!manifest) return dutyCenter.refresh();
    const { workspaces: list, folders, activeId } = manifest;
    workspaceFolders = folders;
    workspaces = list;
    void dutyCenter.refresh();
    const fallback = list.find((item) => item.id === activeId)?.id || list[0]?.id || '';
    if (initialSelection && !navigation.busy()) {
      initialSelection = false;
      const requested = activeWorkspaceId;
      activeWorkspaceId = fallback;
      browser.record(activeTab === 'chat' && chatScope === 'global' ? chatHeader.page() : undefined, true);
      syncModeDataset();
      if (requested && requested !== fallback && list.some((item) => item.id === requested)
        && !api.requiresSignIn?.(requested)) {
        renderWorkspaceOptions();
        void refreshCanvas();
        return navigation.select(requested, true);
      }
    }
    if (activeWorkspaceId && canvasData && fallback && !list.some((item) => item.id === activeWorkspaceId)) {
      return navigation.select(fallback);
    }
    if (!list.some((item) => item.id === activeWorkspaceId)) {
      activeWorkspaceId = fallback;
      syncModeDataset();
    }
    renderWorkspaceOptions();
    await refreshCanvas();
  }

  function setReader(node: CanvasNode | null): void {
    selectedNodeId = node?.id ?? null;
    editingReader = Boolean(canEdit && node && drafts.read(activeWorkspaceId, node.id));
    terminalOutput = '';
    mindmapZoom = 1;
    renderReader();
    syncTabVisibility();
    if (node?.type === 'terminal') void loadTerminalOutput(node.id);
  }

  const { subscribe } = createWebPtyClient(session, () => activeWorkspaceId);
  grid.cardsEl.addEventListener('click', (event) => {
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
    else {
      setReader(node);
      browser.record();
    }
  });

  const closeReader = () => {
    setReader(null);
    browser.consume();
  };
  host.querySelector<HTMLButtonElement>('[data-h5-action="back"]')?.addEventListener('click', closeReader);
  bindReaderEdgeSwipe(readerOverlay, () => activeTab === 'cards' && Boolean(selectedNodeId), closeReader);

  bindMobileReaderBodyActions({
    drafts,
    editToggleBtn,
    readerBodyEl,
    forWrite: () => navigation.forWrite(),
    getSelectedNodeId: () => navigation.busy() ? null : selectedNodeId,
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
    setReader(null);
    switchTab('canvas');
    window.dispatchEvent(new CustomEvent(H5_FOCUS_NODE_EVENT, { detail: { workspaceId: activeWorkspaceId, nodeId } }));
  });

  function askNode(nodeId: string | null) {
    if (navigation.busy() || !nodeId || !activeWorkspaceId || !isMobileH5Viewport()) return;
    if (!canUseRuntime) return showH5Toast('当前权限无法使用工作区 Agent');
    cancelMention?.();
    if (activeTab === 'canvas') canvasChatDrawer.open('half');
    else {
      chatScope = 'workspace';
      switchTab('chat');
    }
    cancelMention = requestNodeMention(activeWorkspaceId, nodeId, () => showH5Toast('未能引用卡片，请返回重试'));
  }
  host.querySelector('[data-h5-action="ask-node"]')?.addEventListener('click', () => askNode(selectedNodeId));

  const navigation = createWorkspaceSwitch(api, host, workspaceName, () => activeWorkspaceId, (id, data, restoring) => {
    drawer.close();
    manifestSeq++;
    canvasLoadSeq++;
    canvasData = data;
    peerCount = 1;
    activeWorkspaceId = id;
    if (!restoring) chatScope = 'workspace';
    selectedNodeId = null;
    editingReader = false;
    readerBodyEl.replaceChildren();
    grid.restore();
    if (browser.commit(id)) return;
    if (restoring) browser.record(undefined, true);
    switchTab(activeTab);
  });

  const triggerQuickCreate = () => {
    if (!activeWorkspaceId || navigation.busy()) return;
    const frames = (canvasData?.nodes ?? []).filter((n) => n.type === 'frame');
    openQuickCreateSheet({
      api: navigation.forWrite(),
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
      workspaceName: workspaceName(),
      showCanvasZoom: activeTab === 'canvas',
    });

  host.querySelectorAll<HTMLButtonElement>('[data-h5-action="quick-create"]').forEach((btn) => {
    btn.addEventListener('click', triggerQuickCreate);
  });

  const drawer = bindSessionDrawer(host, api, session, {
    manifest: () => manifestKnown ? { workspaces, folders: workspaceFolders } : null,
    refreshWorkspaces,
    current: () => ({
      activeWorkspaceId,
      peerCount,
      storeId: activeTab === 'chat' ? chatHeader.storeId() : undefined,
      page: activeTab === 'chat' && chatScope === 'global' ? chatHeader.page() : undefined,
    }),
    onSelectWorkspace: navigation.select,
    onToday: canUseRuntime ? dutyCenter.openToday : undefined,
    onOpenMenu: openMenu,
    cancelMention: () => cancelMention?.(),
    openChat(page) {
      journey.clear();
      chatScope = 'global';
      switchTab('chat', true, page);
    },
    sessionState: (workspaceId, sessionId) => dutyCenter.sessionState(workspaceId, sessionId),
  });

  host.querySelectorAll<HTMLButtonElement>('[data-h5-action="more"]').forEach((btn) => {
    btn.addEventListener('click', openMenu);
  });
  const chatHeader = bindChatTopbarActions(host, () => activeWorkspaceId, workspaceName, () => cancelMention?.());

  const browser = bindH5History({
    host,
    read: () => ({
      tab: activeTab, chatScope, workspaceId: activeWorkspaceId,
      reader: activeTab === 'cards' ? selectedNodeId ?? undefined : undefined,
      task: journey.target(), ...grid.state(),
      page: activeTab === 'chat' && chatScope === 'global' ? chatHeader.page() : undefined,
    }),
    restore: restoreVisit,
    openToday: dutyCenter.openToday,
    closeCanvasChat: canvasChatDrawer.close,
    openCanvasChat: canvasChatDrawer.open,
    cancelSwitch: navigation.close,
  });

  function restoreVisit(visit: Visit) {
    if (visit.workspaceId && activeWorkspaceId !== visit.workspaceId) {
      if (localProjects()?.some(item => item.id === visit.workspaceId)) {
        browser.defer(visit);
        void navigation.select(visit.workspaceId, true);
        return;
      }
      showH5Toast('项目已不可用');
      syncModeDataset();
      return;
    }
    if (journey.target() && !visit.task) return journey.resumeSource();
    if (visit.task) journey.begin(visit.task);
    chatScope = visit.chatScope;
    if (visit.tab === 'cards') {
      grid.restore(visit);
      const node = canvasData?.nodes.find(item => item.id === visit.reader);
      if (visit.reader && !node) showH5Toast('卡片已不可用');
      setReader(node ?? null);
    }
    if (visit.page && visit.threadTop !== undefined) journey.restorePagePosition(visit.page, visit.threadTop);
    switchTab(visit.tab, true, visit.page);
  }

  const unbindCanvasNodeClick = bindCanvasNodeClick({
    isCanvasTab: () => activeTab === 'canvas',
    getActiveWorkspaceId: () => activeWorkspaceId,
    findNode: (id) => (canvasData?.nodes ?? []).find((n) => n.id === id),
    canEdit,
    onOpenReader: (node) => {
      setReader(null);
      switchTab('cards');
      setReader(node);
      browser.record();
    },
    onAskAgent: canUseRuntime ? askNode : undefined,
    onDelete: (node) => {
      void deleteMobileNodeWithUndo(navigation.forWrite(), activeWorkspaceId, node.id, '已删除节点', refreshCanvas);
    },
  });

  const unbindViewport = bindMobileViewport();
  const unbindTabShortcuts = installTabShortcuts(host);
  const unbindChatUx = bindMobileChatUx(host, () => activeTab, tab => {
    const page = tab === 'chat' && chatScope === 'global' && !canvasChatDrawer.isOpen() ? journey.lastPage() : undefined;
    switchTab(tab, false, page);
  });

  const onWorkspaceCreated = (event: Event) => {
    const id = (event as CustomEvent<{ id?: string }>).detail?.id;
    if (!id) return;
    void navigation.select(id).then(() => {
      if (activeWorkspaceId === id) {
        switchTab('canvas');
        void refreshWorkspaces();
      }
    });
  };
  window.addEventListener(H5_WORKSPACE_CREATED_EVENT, onWorkspaceCreated);

  const unsubscribe = api.store.onExternalUpdate((event) => {
    if (event.workspaceId === activeWorkspaceId) void refreshCanvas();
  });

  syncTabVisibility();
  syncModeDataset();
  if (activeTab === 'chat' && chatScope === 'global') window.dispatchEvent(new CustomEvent(H5_OPEN_GLOBAL_CHAT_EVENT));
  else if (activeTab === 'chat') canvasChatDrawer.ensureDockChatOpen();
  void refreshWorkspaces();

  return () => {
    browser.destroy();
    dutyCenter.destroy();
    journey.destroy();
    drawer.destroy();
    navigation.close();
    canvasLoadSeq++;
    unbindCanvasNodeClick();
    canvasChatDrawer.destroy();
    unbindViewport();
    chatHeader.destroy();
    unbindTabShortcuts();
    unbindChatUx();
    window.removeEventListener(H5_WORKSPACE_CREATED_EVENT, onWorkspaceCreated);
    unsubscribe();
    delete document.documentElement.dataset.pulseH5Runtime;
    cleanupMobileShellDom(host);
  };
}
