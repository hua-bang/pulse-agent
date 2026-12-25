import type { CanvasWorkspaceApi } from '../../../../../shared/api/workspace-api';
import { resolveMindmapZoomAction } from '../mobileCardsRender';
import { showH5Toast } from '../mobileDrawer';
import { submitMobileEditForm } from '../mobileQuickActions';
import { h5Copy } from './h5Copy';
import { deleteMobileNodeWithUndo } from './h5SafeDelete';
import type { createReaderDrafts } from './readerDrafts';

export function bindMobileCardSearch(input: HTMLInputElement, grid: HTMLElement, render: () => void) {
  input.enterKeyHint = 'search';
  input.addEventListener('input', event => {
    if (!(event as InputEvent).isComposing) render();
  });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    input.blur();
    render();
    const results = grid.querySelectorAll<HTMLButtonElement>('[data-h5-node]');
    if (!input.value.trim() || results.length !== 1) return;
    if (results[0].dataset.type === 'agent' || results[0].dataset.type === 'terminal') return;
    results[0].click();
  });
}

export function bindMobileReaderBodyActions(options: {
  drafts: ReturnType<typeof createReaderDrafts>;
  editToggleBtn: HTMLButtonElement | null;
  readerBodyEl: HTMLElement;
  forWrite: () => CanvasWorkspaceApi;
  getSelectedNodeId: () => string | null;
  getActiveWorkspaceId: () => string;
  getMindmapZoom: () => number;
  setMindmapZoom: (next: number) => void;
  setEditingReader: (editing: boolean) => void;
  renderReader: () => void;
  loadTerminalOutput: (nodeId: string) => Promise<void>;
  onOpenTerminal?: () => void;
  refreshCanvas: () => Promise<void>;
  closeReader: () => void;
}): void {
  const {
    drafts,
    editToggleBtn,
    readerBodyEl,
    forWrite,
    getSelectedNodeId,
    getActiveWorkspaceId,
    getMindmapZoom,
    setMindmapZoom,
    setEditingReader,
    renderReader,
    loadTerminalOutput,
    onOpenTerminal,
    refreshCanvas,
    closeReader,
  } = options;
  const saving = new Set<string>();

  editToggleBtn?.addEventListener('click', () => {
    const nodeId = getSelectedNodeId();
    if (!nodeId) return;
    const editing = Boolean(readerBodyEl.querySelector('#pulse-h5-edit-form'));
    if (editing && drafts.read(getActiveWorkspaceId(), nodeId) && !window.confirm(h5Copy().discardDraftConfirm)) return;
    if (editing) drafts.clear(getActiveWorkspaceId(), nodeId);
    setEditingReader(!editing);
    renderReader();
  });

  readerBodyEl.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    const nextZoom = resolveMindmapZoomAction(target, getMindmapZoom());
    if (nextZoom !== null) {
      const stageBefore = readerBodyEl.querySelector<HTMLElement>('.pulse-h5-mindmap-stage');
      const prevLeft = stageBefore?.scrollLeft ?? 0;
      const prevTop = stageBefore?.scrollTop ?? 0;
      setMindmapZoom(nextZoom);
      renderReader();
      const stageAfter = readerBodyEl.querySelector<HTMLElement>('.pulse-h5-mindmap-stage');
      if (stageAfter) {
        stageAfter.scrollLeft = prevLeft;
        stageAfter.scrollTop = prevTop;
      }
      return;
    }
    const selectedNodeId = getSelectedNodeId();
    if (target?.closest('[data-h5-action="open-term"]')) {
      onOpenTerminal?.();
      return;
    }
    if (target?.closest('[data-h5-action="refresh-term"]') && selectedNodeId) {
      void loadTerminalOutput(selectedNodeId);
      return;
    }
    const delBtn = target?.closest<HTMLButtonElement>('[data-h5-action="delete-node"]');
    const activeWorkspaceId = getActiveWorkspaceId();
    if (delBtn && selectedNodeId && activeWorkspaceId) {
      const copy = h5Copy();
      delBtn.disabled = true;
      delBtn.textContent = copy.deleting;
      void deleteMobileNodeWithUndo(
        forWrite(),
        activeWorkspaceId,
        selectedNodeId,
        copy.deletedCard,
        refreshCanvas,
      ).then((ok) => {
        if (!ok) {
          delBtn.disabled = false;
          delBtn.textContent = copy.deleteCard;
          return;
        }
        if (getActiveWorkspaceId() === activeWorkspaceId && getSelectedNodeId() === selectedNodeId) closeReader();
      });
    }
  });

  readerBodyEl.addEventListener('submit', (event) => {
    const form = (event.target as Element | null)?.closest<HTMLFormElement>('#pulse-h5-edit-form');
    const selectedNodeId = getSelectedNodeId();
    const activeWorkspaceId = getActiveWorkspaceId();
    if (!form) return;
    event.preventDefault();
    if (!selectedNodeId || !activeWorkspaceId) return;
    const copy = h5Copy();
    if (saving.has(activeWorkspaceId)) {
      showH5Toast(copy.savingBusy);
      return;
    }
    const submitted = drafts.read(activeWorkspaceId, selectedNodeId);
    saving.add(activeWorkspaceId);
    void submitMobileEditForm(form, forWrite(), activeWorkspaceId, selectedNodeId, async () => {
      if (submitted) drafts.clear(activeWorkspaceId, selectedNodeId, submitted);
      if (getActiveWorkspaceId() !== activeWorkspaceId) return;
      await refreshCanvas();
      if (!form.isConnected || getActiveWorkspaceId() !== activeWorkspaceId || getSelectedNodeId() !== selectedNodeId) return;
      if (drafts.read(activeWorkspaceId, selectedNodeId)) {
        showH5Toast(copy.savedWithDraft);
        return;
      }
      setEditingReader(false);
      renderReader();
      showH5Toast(copy.savedChanges);
    }).finally(() => saving.delete(activeWorkspaceId));
  });
}
