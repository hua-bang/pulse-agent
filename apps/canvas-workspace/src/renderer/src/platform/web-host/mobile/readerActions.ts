import type { CanvasWorkspaceApi } from '../../../../../shared/api/workspace-api';
import { resolveMindmapZoomAction } from '../mobileCardsRender';
import { showH5Toast } from '../mobileDrawer';
import { submitMobileEditForm } from '../mobileQuickActions';
import { deleteMobileNodeWithUndo } from './h5SafeDelete';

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
  readerBodyEl: HTMLElement;
  forWrite: () => CanvasWorkspaceApi;
  getSelectedNodeId: () => string | null;
  getActiveWorkspaceId: () => string;
  getMindmapZoom: () => number;
  setMindmapZoom: (next: number) => void;
  setEditingReader: (editing: boolean) => void;
  renderReader: () => void;
  loadTerminalOutput: (nodeId: string) => Promise<void>;
  refreshCanvas: () => Promise<void>;
  closeReader: () => void;
}): void {
  const {
    readerBodyEl,
    forWrite,
    getSelectedNodeId,
    getActiveWorkspaceId,
    getMindmapZoom,
    setMindmapZoom,
    setEditingReader,
    renderReader,
    loadTerminalOutput,
    refreshCanvas,
    closeReader,
  } = options;

  readerBodyEl.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    const nextZoom = resolveMindmapZoomAction(target, getMindmapZoom());
    if (nextZoom !== null) {
      setMindmapZoom(nextZoom);
      renderReader();
      return;
    }
    const selectedNodeId = getSelectedNodeId();
    if (target?.closest('[data-h5-action="refresh-term"]') && selectedNodeId) {
      void loadTerminalOutput(selectedNodeId);
      return;
    }
    const delBtn = target?.closest<HTMLButtonElement>('[data-h5-action="delete-node"]');
    const activeWorkspaceId = getActiveWorkspaceId();
    if (delBtn && selectedNodeId && activeWorkspaceId) {
      delBtn.disabled = true;
      delBtn.textContent = '删除中...';
      void deleteMobileNodeWithUndo(
        forWrite(),
        activeWorkspaceId,
        selectedNodeId,
        '已删除卡片',
        refreshCanvas,
      ).then((ok) => {
        if (!ok) {
          delBtn.disabled = false;
          delBtn.textContent = '删除卡片';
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
    if (!form || !selectedNodeId || !activeWorkspaceId) return;
    event.preventDefault();
    void submitMobileEditForm(form, forWrite(), activeWorkspaceId, selectedNodeId, async () => {
      if (!form.isConnected || getActiveWorkspaceId() !== activeWorkspaceId || getSelectedNodeId() !== selectedNodeId) return;
      setEditingReader(false);
      await refreshCanvas();
      showH5Toast('已保存修改');
    });
  });
}
