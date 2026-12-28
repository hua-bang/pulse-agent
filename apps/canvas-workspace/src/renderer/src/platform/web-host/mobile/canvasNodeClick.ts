import type { CanvasNode } from '../../../../../shared/canvas';
import { isMobileH5Viewport } from '../../../shared/workerTerminalEvents';
import { openCanvasNodeSheet } from '../mobileDrawer';

export interface CanvasNodeClickOptions {
  isCanvasTab: () => boolean;
  getActiveWorkspaceId: () => string;
  findNode: (nodeId: string) => CanvasNode | undefined;
  canEdit: boolean;
  onOpenReader: (node: CanvasNode) => void;
  onOpenTerminal?: (node: CanvasNode) => boolean;
  onFullscreen?: (node: CanvasNode) => void;
  onAskAgent?: (nodeId: string) => void;
  onDelete: (node: CanvasNode) => void;
}

const DIRECT_FULLSCREEN_TYPES = new Set<CanvasNode['type']>([
  'file',
  'reference',
  'iframe',
  'image',
  'mindmap',
  'plugin',
  'text',
]);

// Match the movement threshold used by touchBridge before a pan or drag starts.
const TAP_SLOP_PX = 6;
const NODE = '.canvas-node[data-node-id]';
const INTERACTIVE = [
  'button, a, input, textarea, select, label, summary, audio, video, iframe',
  '[contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="link"]',
  '[role="button"]:not(.node-title), [role="slider"], [role="checkbox"], [role="menuitem"]',
  '.file-preview--editable, [data-action], .node-add-to-chat',
  '.text-node-body--editing, .resize-handle, .canvas-connect-handle, .node-ask-bar',
  '.canvas-node--fullscreen, .xterm, .cm-editor, .monaco-editor',
].join(', ');

function nodeAt(target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest(INTERACTIVE)) return;
  return target.closest<HTMLElement>(NODE)?.dataset.nodeId;
}

export function bindCanvasNodeClick(options: CanvasNodeClickOptions): () => void {
  const active = () => options.isCanvasTab() && isMobileH5Viewport();
  const openNode = (nodeId: string) => {
    const workspaceId = options.getActiveWorkspaceId();
    if (!workspaceId) return false;
    const node = options.findNode(nodeId);
    if (!node) return false;
    const current = () =>
      active() && workspaceId === options.getActiveWorkspaceId() && options.findNode(nodeId);

    // Direct 1-tap launch for terminal / Coding Agent nodes (no intermediate sheet).
    if (node.type === 'agent' || node.type === 'terminal') {
      if (options.onOpenTerminal?.(node)) return true;
      // Unstarted Coding Agent (setup/restart) stays selectable on Canvas for launch UI.
      if (node.type === 'agent' && options.canEdit) return false;
    }

    // Direct 1-tap fullscreen for content nodes (no intermediate sheet).
    if (options.onFullscreen && DIRECT_FULLSCREEN_TYPES.has(node.type)) {
      options.onFullscreen(node);
      return true;
    }

    openCanvasNodeSheet({
      node,
      canEdit: options.canEdit,
      onOpenReader: () => {
        const latest = current();
        if (latest) options.onOpenReader(latest);
      },
      onAskAgent:
        options.onAskAgent &&
        (() => {
          if (current()) options.onAskAgent?.(node.id);
        }),
      onDelete: () => {
        if (current()) options.onDelete(node);
      },
    });
    return true;
  };

  // Track one contact through release. The bridge clears its hold marker at window bubble.
  let start: Touch | undefined;
  let suppressClick = false;
  const onStart = (event: TouchEvent) => {
    start = undefined;
    suppressClick = event.touches.length > 1;
    if (suppressClick) return;
    if (!active() || !(event.target instanceof Element)) return;
    if (!event.target.closest('.canvas-container, .canvas-root, .canvas-node')) return;
    start = event.touches[0];
  };
  const moved = (point: Touch | undefined) =>
    !start ||
    !point ||
    point.identifier !== start.identifier ||
    Math.hypot(point.clientX - start.clientX, point.clientY - start.clientY) >= TAP_SLOP_PX;
  const cancel = () => {
    if (!start) return;
    start = undefined;
    suppressClick = true;
  };
  const onMove = (event: TouchEvent) => {
    if (start && (event.touches.length !== 1 || moved(event.touches[0]))) cancel();
  };
  const onEnd = (event: TouchEvent) => {
    if (!start) return;
    const target = event.target;
    if (
      event.touches.length ||
      moved(event.changedTouches[0]) ||
      (target instanceof Element && target.closest('.pulse-h5-node-dragging'))
    ) {
      cancel();
      return;
    }
    start = undefined;
    const id = nodeAt(target);
    if (id && active() && event.cancelable && !event.defaultPrevented && openNode(id)) {
      // Avoid compatibility mousedown selecting the node and replacing its preview.
      event.preventDefault();
      suppressClick = true;
    }
  };
  const onPointerDown = () => {
    suppressClick = false;
  };
  const onClick = (event: MouseEvent) => {
    if (!active() || !(event.target instanceof Element) || !event.target.closest(NODE)) return;
    const id = nodeAt(event.target);
    if (suppressClick && (id || event.target.closest('.node-add-to-chat'))) {
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (id && !event.defaultPrevented && openNode(id)) event.stopPropagation();
  };
  const onOpenNodeSheet = (event: Event) => {
    if (!active()) return;
    const detail = (event as CustomEvent<{ workspaceId?: string; nodeId?: string }>).detail;
    if (!detail?.nodeId) return;
    const workspaceId = options.getActiveWorkspaceId();
    if (!workspaceId || (detail.workspaceId && detail.workspaceId !== workspaceId)) return;
    const node = options.findNode(detail.nodeId);
    if (!node) return;
    const current = () =>
      active() &&
      workspaceId === options.getActiveWorkspaceId() &&
      options.findNode(detail.nodeId!);
    const exitFullscreen = () => {
      window.dispatchEvent(
        new CustomEvent('pulse-h5-fullscreen-node', {
          detail: { workspaceId, nodeId: null },
        }),
      );
    };
    openCanvasNodeSheet({
      node,
      canEdit: options.canEdit,
      onOpenReader: () => {
        exitFullscreen();
        const latest = current();
        if (latest) options.onOpenReader(latest);
      },
      onAskAgent:
        options.onAskAgent &&
        (() => {
          exitFullscreen();
          if (current()) options.onAskAgent?.(node.id);
        }),
      onDelete: () => {
        exitFullscreen();
        if (current()) options.onDelete(node);
      },
    });
  };

  // Run before the drawer's document capture handler for add-to-chat buttons.
  const controller = new AbortController();
  const capture = { capture: true, signal: controller.signal };
  window.addEventListener('pointerdown', onPointerDown, capture);
  window.addEventListener('touchstart', onStart, capture);
  window.addEventListener('touchmove', onMove, capture);
  window.addEventListener('touchcancel', cancel, capture);
  window.addEventListener('touchend', onEnd, { ...capture, passive: false });
  window.addEventListener('click', onClick, capture);
  window.addEventListener('pulse-h5-open-node-sheet', onOpenNodeSheet, {
    signal: controller.signal,
  });
  return () => controller.abort();
}
