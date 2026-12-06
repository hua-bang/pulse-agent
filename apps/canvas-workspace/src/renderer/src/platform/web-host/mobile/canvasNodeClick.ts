import type { CanvasNode } from '../../../../../shared/canvas';
import { openCanvasNodeSheet } from '../mobileDrawer';
import { wasRecentCanvasGesture } from '../touchBridge';

export interface CanvasNodeClickOptions {
  isCanvasTab: () => boolean;
  getActiveWorkspaceId: () => string;
  findNode: (nodeId: string) => CanvasNode | undefined;
  canEdit: boolean;
  onOpenReader: (node: CanvasNode) => void;
  onAskAgent: (node: CanvasNode) => void;
  onDelete: (node: CanvasNode) => void;
}

/**
 * Binds tap-on-node-header -> bottom action sheet in the Mobile H5 canvas view.
 */
export function bindCanvasNodeClick(options: CanvasNodeClickOptions): () => void {
  const onCanvasNodeClick = (event: MouseEvent) => {
    if (!options.isCanvasTab() || window.innerWidth > 768 || wasRecentCanvasGesture()) return;
    const target = event.target as Element | null;
    if (!target || target.closest('button, a, input, textarea, [contenteditable="true"]')) return;
    const nodeId = target
      .closest('.node-header')
      ?.closest<HTMLElement>('.canvas-node[data-node-id]')?.dataset.nodeId;
    if (!nodeId || !options.getActiveWorkspaceId()) return;
    const node = options.findNode(nodeId);
    if (!node) return;
    openCanvasNodeSheet({
      node,
      canEdit: options.canEdit,
      onOpenReader: () => options.onOpenReader(node),
      onAskAgent: () => options.onAskAgent(node),
      onDelete: () => options.onDelete(node),
    });
  };
  document.addEventListener('click', onCanvasNodeClick);
  return () => document.removeEventListener('click', onCanvasNodeClick);
}
