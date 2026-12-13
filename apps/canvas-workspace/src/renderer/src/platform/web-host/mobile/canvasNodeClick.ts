import type { CanvasNode } from '../../../../../shared/canvas';
import { openCanvasNodeSheet } from '../mobileDrawer';
import { wasRecentCanvasGesture } from '../touchBridge';

export interface CanvasNodeClickOptions {
  isCanvasTab: () => boolean;
  getActiveWorkspaceId: () => string;
  findNode: (nodeId: string) => CanvasNode | undefined;
  canEdit: boolean;
  onOpenReader: (node: CanvasNode) => void;
  onAskAgent?: (nodeId: string) => void;
  onDelete: (node: CanvasNode) => void;
}

/**
 * Binds tap-on-node-header -> bottom action sheet in the Mobile H5 canvas view.
 */
export function bindCanvasNodeClick(options: CanvasNodeClickOptions): () => void {
  const onCanvasNodeClick = (event: MouseEvent) => {
    if (!options.isCanvasTab() || window.innerWidth > 768) return;
    const target = event.target as Element | null;
    if (!target || target.closest('button, a, input, textarea, [contenteditable="true"]')) return;
    if (wasRecentCanvasGesture()) {
      if (target.closest('.canvas-node--mobile-lite')) event.stopPropagation();
      return;
    }
    const nodeId = target
      .closest('.node-header, .canvas-node-mobile-lite__title')
      ?.closest<HTMLElement>('.canvas-node[data-node-id]')?.dataset.nodeId;
    const workspaceId = options.getActiveWorkspaceId();
    if (!nodeId || !workspaceId) return;
    const node = options.findNode(nodeId);
    if (!node) return;
    const current = () => options.isCanvasTab() && workspaceId === options.getActiveWorkspaceId()
      && window.innerWidth <= 768 && options.findNode(nodeId);
    openCanvasNodeSheet({
      node,
      canEdit: options.canEdit,
      onOpenReader: () => {
        const latest = current();
        if (latest) options.onOpenReader(latest);
      },
      onAskAgent: options.onAskAgent && (() => {
        if (current()) options.onAskAgent?.(node.id);
      }),
      onDelete: () => {
        if (current()) options.onDelete(node);
      },
    });
  };
  document.addEventListener('click', onCanvasNodeClick, true);
  return () => document.removeEventListener('click', onCanvasNodeClick, true);
}
