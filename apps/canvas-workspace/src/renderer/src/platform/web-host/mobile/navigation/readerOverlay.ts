import type { CanvasNode, CanvasSaveData } from '../../../../../../shared/canvas';
import { renderReaderEditorHtml, renderReaderHtml } from '../../mobileCardsRender';
import { bindReaderEdgeSwipe } from '../../mobileQuickActions';
import { H5_FOCUS_NODE_EVENT, type WebHostAuthSession } from '../../types';
import { createMobileArtifactCache, resolveArtifactPreviewForNode } from '../artifactPreview';
import { h5Copy } from '../h5Copy';
import { bindMobileReaderBodyActions } from '../readerActions';
import { createReaderDrafts } from '../readerDrafts';
import type { MobileApi } from '../workspaceSwitch';
import { replaceChildrenFromHtml } from './domHtml';

export interface ReaderOverlayDeps {
  host: HTMLElement;
  api: MobileApi;
  session: WebHostAuthSession;
  canEdit: boolean;
  isCardsTab: () => boolean;
  getWorkspaceId: () => string;
  getWorkspaceName: () => string;
  getCanvasData: () => CanvasSaveData | null;
  isBusy: () => boolean;
  forWrite: () => MobileApi;
  onSyncVisibility: () => void;
  onRefreshCanvas: () => Promise<void>;
  onRecordHistory: () => void;
  onConsumeHistory: () => void;
  onLocateCanvas: () => void;
  onAskNode: (nodeId: string | null) => void;
  onOpenTerminal?: (node: CanvasNode) => boolean;
}

function resolveNodePtySessionId(node: CanvasNode): string {
  const data = (node.data ?? {}) as Record<string, unknown>;
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  if (sessionId) return sessionId;
  return node.type === 'terminal' ? node.id : '';
}

export function createReaderOverlay(deps: ReaderOverlayDeps) {
  const readerOverlay = deps.host.querySelector<HTMLElement>('[data-h5-view="reader"]')!;
  const readerBodyEl = deps.host.querySelector<HTMLElement>('[data-h5-reader-body]')!;
  const editToggleBtn = deps.host.querySelector<HTMLButtonElement>(
    '[data-h5-action="toggle-edit"]',
  );
  const artifactCache = createMobileArtifactCache(deps.api);
  const drafts = createReaderDrafts(deps.session);

  let selectedNodeId: string | null = null;
  let editingReader = false;
  let terminalOutput = '';
  let mindmapZoom = 1;

  const setOpen = (open: boolean) => {
    readerOverlay.classList.toggle('is-open', open);
    readerOverlay.setAttribute('aria-hidden', open ? 'false' : 'true');
  };

  async function loadTerminalOutput(nodeId: string): Promise<void> {
    const node = (deps.getCanvasData()?.nodes ?? []).find((n) => n.id === nodeId);
    const ptyId = node ? resolveNodePtySessionId(node) : nodeId;
    if (!ptyId) return;
    const res = await deps.api.pty.getScrollback?.(ptyId, 8000).catch(() => null);
    if (selectedNodeId !== nodeId) return;
    terminalOutput = res?.ok && typeof res.text === 'string' ? res.text : '';
    render();
  }

  function render(): void {
    if (!selectedNodeId) {
      setOpen(false);
      return;
    }
    const node = (deps.getCanvasData()?.nodes ?? []).find((n) => n.id === selectedNodeId);
    if (!node) {
      selectedNodeId = null;
      editingReader = false;
      setOpen(false);
      return;
    }
    if (editToggleBtn) {
      const copy = h5Copy();
      editToggleBtn.dataset.h5Editing = editingReader ? 'true' : 'false';
      editToggleBtn.textContent = editingReader ? copy.cancel : copy.edit;
      editToggleBtn.hidden = node.type === 'terminal' || node.type === 'agent' || node.type === 'mindmap';
    }
    const wsId = deps.getWorkspaceId();
    const artifactState = editingReader
      ? undefined
      : resolveArtifactPreviewForNode(artifactCache, wsId, node, render);
    const canOpenTerminal = Boolean(
      deps.canEdit && deps.onOpenTerminal && (node.type === 'terminal' || node.type === 'agent') && resolveNodePtySessionId(node),
    );
    replaceChildrenFromHtml(
      readerBodyEl,
      editingReader
        ? renderReaderEditorHtml(node, deps.getWorkspaceName())
        : renderReaderHtml(node, deps.getWorkspaceName(), terminalOutput, mindmapZoom, artifactState, canOpenTerminal),
    );
    if (editingReader) drafts.bind(readerBodyEl, wsId, node.id);
    setOpen(deps.isCardsTab());
  }

  function select(node: CanvasNode | null): void {
    selectedNodeId = node?.id ?? null;
    editingReader = Boolean(
      deps.canEdit
        && node
        && node.type !== 'agent'
        && node.type !== 'terminal'
        && node.type !== 'mindmap'
        && drafts.read(deps.getWorkspaceId(), node.id),
    );
    terminalOutput = '';
    mindmapZoom = 1;
    render();
    deps.onSyncVisibility();
    if (node?.type === 'terminal' || node?.type === 'agent') void loadTerminalOutput(node.id);
  }

  const close = () => {
    select(null);
    deps.onConsumeHistory();
  };

  deps.host
    .querySelector<HTMLButtonElement>('[data-h5-action="back"]')
    ?.addEventListener('click', close);
  bindReaderEdgeSwipe(readerOverlay, () => deps.isCardsTab() && Boolean(selectedNodeId), close);

  bindMobileReaderBodyActions({
    drafts,
    editToggleBtn,
    readerBodyEl,
    forWrite: deps.forWrite,
    getSelectedNodeId: () => (deps.isBusy() ? null : selectedNodeId),
    getActiveWorkspaceId: deps.getWorkspaceId,
    getMindmapZoom: () => mindmapZoom,
    setMindmapZoom: (next) => {
      mindmapZoom = next;
    },
    setEditingReader: (editing) => {
      editingReader = editing;
    },
    renderReader: render,
    loadTerminalOutput,
    onOpenTerminal: () => {
      if (!selectedNodeId) return;
      const node = (deps.getCanvasData()?.nodes ?? []).find((n) => n.id === selectedNodeId);
      if (node) deps.onOpenTerminal?.(node);
    },
    refreshCanvas: deps.onRefreshCanvas,
    closeReader: close,
  });

  deps.host
    .querySelector<HTMLButtonElement>('[data-h5-action="locate-node"]')
    ?.addEventListener('click', () => {
      const wsId = deps.getWorkspaceId();
      if (!selectedNodeId || !wsId) return;
      const nodeId = selectedNodeId;
      select(null);
      deps.onLocateCanvas();
      window.dispatchEvent(
        new CustomEvent(H5_FOCUS_NODE_EVENT, { detail: { workspaceId: wsId, nodeId } }),
      );
    });

  deps.host
    .querySelector('[data-h5-action="ask-node"]')
    ?.addEventListener('click', () => deps.onAskNode(selectedNodeId));

  return {
    select,
    renderIfIdle() {
      if (selectedNodeId && !editingReader) render();
    },
    syncOpen() {
      setOpen(deps.isCardsTab() && Boolean(selectedNodeId));
    },
    reset() {
      selectedNodeId = null;
      editingReader = false;
      readerBodyEl.replaceChildren();
    },
    selectedId: () => selectedNodeId,
  };
}
