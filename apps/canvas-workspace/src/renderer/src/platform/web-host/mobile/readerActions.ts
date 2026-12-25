import type { CanvasWorkspaceApi } from '../../../../../shared/api/workspace-api';
import { resolveMindmapZoomAction } from '../mobileCardsRender';
import { showH5Toast } from '../mobileDrawer';
import { submitMobileEditForm } from '../mobileQuickActions';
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
    if (editing && drafts.read(getActiveWorkspaceId(), nodeId) && !window.confirm('放弃未保存的修改？返回卡片列表可以保留草稿。')) return;
    if (editing) drafts.clear(getActiveWorkspaceId(), nodeId);
    setEditingReader(!editing);
    renderReader();
  });

  readerBodyEl.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    const nextZoom = resolveMindmapZoomAction(target, getMindmapZoom());
    if (nextZoom !== null) {
      setMindmapZoom(nextZoom);
      renderReader();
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
    if (!form) return;
    event.preventDefault();
    if (!selectedNodeId || !activeWorkspaceId) return;
    if (saving.has(activeWorkspaceId)) {
      showH5Toast('当前项目正在保存，请稍后再试');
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
        showH5Toast('已保存上次修改，新输入仍为草稿');
        return;
      }
      setEditingReader(false);
      renderReader();
      showH5Toast('已保存修改');
    }).finally(() => saving.delete(activeWorkspaceId));
  });
}
