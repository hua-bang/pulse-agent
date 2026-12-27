import type { CanvasNode, CanvasSaveData } from '../../../../shared/canvas';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import type { WebHostAuthSession } from './types';

export function openQuickCreateSheet(opts: {
  api: CanvasWorkspaceApi;
  workspaceId: string;
  frames: CanvasNode[];
  onCreated: () => void;
}): void {
  void import('./mobile/views/H5QuickCreateSheet').then(({ mountQuickCreateSheet }) => {
    mountQuickCreateSheet(opts);
  });
}

/** Attaches a left-edge swipe-right gesture on the Reader overlay to return smoothly to Cards. */
export function bindReaderEdgeSwipe(
  readerOverlay: HTMLElement,
  isOpen: () => boolean,
  onClose: () => void,
): void {
  let start: { x: number; y: number } | null = null;
  let swipeDx = 0;
  const reset = () => {
    if (!start) return;
    readerOverlay.style.transition = '';
    readerOverlay.style.transform = '';
    start = null;
    swipeDx = 0;
  };
  readerOverlay.addEventListener(
    'touchstart',
    (e) => {
      reset();
      if (e.touches.length !== 1 || !isOpen()) return;
      let node = e.target instanceof Element ? e.target : null;
      while (node && node !== readerOverlay) {
        if (node.scrollLeft > 0 && node.scrollWidth > node.clientWidth + 2) return;
        node = node.parentElement;
      }
      const x = e.touches[0].clientX;
      start = x < 36 ? { x, y: e.touches[0].clientY } : null;
    },
    { passive: true },
  );
  readerOverlay.addEventListener(
    'touchmove',
    (e) => {
      if (!start || e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - start.x;
      const dy = Math.abs(e.touches[0].clientY - start.y);
      swipeDx = dx > 10 && dx > dy * 1.2 ? dx : 0;
      if (swipeDx) {
        readerOverlay.style.transition = 'none';
        readerOverlay.style.transform = `translate3d(${dx}px, 0, 0)`;
      } else {
        readerOverlay.style.transform = '';
      }
    },
    { passive: true },
  );
  const finish = (event: TouchEvent) => {
    const close = !event.touches.length && swipeDx > 80 && isOpen();
    reset();
    if (close) onClose();
  };
  readerOverlay.addEventListener('touchend', finish, { passive: true });
  readerOverlay.addEventListener('touchcancel', reset, { passive: true });
}

export function openCreateWorkspaceSheet(opts: { onCreate: (name: string) => void }): void {
  void import('./mobile/views/H5QuickCreateSheet').then(({ mountCreateWorkspaceSheet }) => {
    mountCreateWorkspaceSheet(opts);
  });
}

export function openConnectionMenuSheet(opts: {
  api: CanvasWorkspaceApi;
  session: WebHostAuthSession;
  workspaceId: string;
  workspaceName?: string;
  showCanvasZoom?: boolean;
}): void {
  void import('./mobile/views/H5ConnectionMenuSheet').then(({ mountConnectionMenuSheet }) => {
    mountConnectionMenuSheet(opts);
  });
}

export { requestNodeMention } from './mobile/nodeMention';

/** Delete a node and its incident edges from a workspace. */
export async function deleteMobileNode(
  api: CanvasWorkspaceApi,
  workspaceId: string,
  nodeId: string,
  existing: CanvasSaveData,
): Promise<boolean> {
  const nodes = (existing.nodes ?? []).filter((n) => n.id !== nodeId);
  const edges = (existing.edges ?? []).filter((e) => {
    const rec = e as unknown as {
      fromNode?: string;
      toNode?: string;
      source?: { nodeId?: string };
      target?: { nodeId?: string };
    };
    return (
      rec.fromNode !== nodeId &&
      rec.toNode !== nodeId &&
      rec.source?.nodeId !== nodeId &&
      rec.target?.nodeId !== nodeId
    );
  });
  const saved = await api.store.save(workspaceId, { ...existing, nodes, edges });
  return Boolean(saved.ok);
}

/** Persist title/body edits for a node, writing backing markdown files when applicable. */
export async function saveMobileNodeEdit(
  api: CanvasWorkspaceApi,
  workspaceId: string,
  nodeId: string,
  titleVal: string,
  bodyVal: string | undefined,
): Promise<{ ok: boolean; error?: string }> {
  const en = typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en');
  const loaded = await api.store.load(workspaceId);
  const existing = loaded.data;
  if (!loaded.ok || !existing) {
    return { ok: false, error: en ? 'Could not load workspace' : '无法加载工作区' };
  }
  const targetNode = (existing.nodes ?? []).find((n) => n.id === nodeId);
  if (!targetNode) {
    return { ok: false, error: en ? 'Card no longer exists; please refresh' : '卡片已不存在，请刷新' };
  }
  const filePath =
    targetNode?.type === 'file' ? ((targetNode.data as { filePath?: string } | undefined)?.filePath ?? '') : '';
  if (filePath && bodyVal !== undefined) {
    const written = await api.file.write(filePath, bodyVal);
    if (!written.ok) {
      return {
        ok: false,
        error: written.error || (en ? 'Failed to write note file' : '写入笔记文件失败'),
      };
    }
  }
  const nodes = (existing.nodes ?? []).map((n) => {
    if (n.id !== nodeId) return n;
    const prevData = (n.data ?? {}) as Record<string, unknown>;
    const nextData =
      bodyVal === undefined
        ? prevData
        : n.type === 'iframe'
          ? { ...prevData, url: bodyVal.trim() }
          : { ...prevData, content: bodyVal, saved: true, modified: false };
    return { ...n, title: titleVal || n.title, data: nextData } as CanvasNode;
  });
  const saved = await api.store.save(workspaceId, { ...existing, nodes });
  return saved.ok
    ? { ok: true }
    : { ok: false, error: saved.error || (en ? 'Save failed' : '保存失败') };
}

/** Handles inline reader edit form submission with button loading state and inline error feedback. */
export async function submitMobileEditForm(
  form: HTMLFormElement,
  api: CanvasWorkspaceApi,
  workspaceId: string,
  nodeId: string,
  onSaved: () => Promise<void>,
): Promise<void> {
  const en = typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en');
  const titleVal = form.querySelector<HTMLInputElement>('#pulse-h5-edit-title')?.value.trim() ?? '';
  const bodyVal = form.querySelector<HTMLInputElement | HTMLTextAreaElement>('#pulse-h5-edit-body')?.value;
  const errorEl = form.querySelector<HTMLElement>('#pulse-h5-edit-error');
  const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = en ? 'Saving…' : '保存中...';
  }
  const res = await saveMobileNodeEdit(api, workspaceId, nodeId, titleVal, bodyVal).catch(() => ({
    ok: false,
    error: en ? 'Save failed; check connection and try again' : '保存失败，请检查连接后重试',
  }));
  if (res.ok) await onSaved();
  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.textContent = en ? 'Save changes' : '保存修改';
  }
  if (errorEl && !res.ok) {
    errorEl.textContent = res.error || (en ? 'Save failed' : '保存失败');
    errorEl.hidden = false;
  }
}
