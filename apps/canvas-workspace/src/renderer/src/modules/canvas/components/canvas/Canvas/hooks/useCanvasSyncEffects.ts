import { useEffect, useLayoutEffect, type MutableRefObject } from 'react';
import type { CanvasEdge, CanvasNode, CanvasTransform } from '../../../../../../types';
import type { CanvasNodePatchRequest, CanvasNodeRenameRequest } from '../../../../../../types/ui-interaction';
import {
  SELECT_CANVAS_NODES_EVENT,
  type SelectCanvasNodesDetail,
} from '../../../../../../shared/canvasSelection';

interface Options {
  canvasId: string;
  loaded: boolean;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  /** Nodes to use for viewport auto-fit. Defaults to `nodes`; callers can
   *  pass visible-only nodes while still syncing full canvas data upward. */
  autoFitNodes?: CanvasNode[];
  transform: CanvasTransform;
  /** True while pan/zoom is active. Viewport persistence should wait until
   *  the gesture settles so wheel ticks only move the compositor transform. */
  moving?: boolean;
  /** False for embedded editors whose viewport is local to their pane. */
  persistViewport?: boolean;
  selectedNodeIds: string[];
  /** Applies selection requests from outside the canvas (Layers Shift+click). */
  setSelectedNodeIds?: (ids: string[]) => void;
  nodesRef: MutableRefObject<CanvasNode[]>;
  /** True while a node drag/resize is in flight. Used to defer the
   *  parent's `onNodesChange` callback so downstream consumers don't
   *  receive a stream of intermediate states; the final value is
   *  delivered when the gesture commits. */
  isDraggingRef: MutableRefObject<boolean>;
  pendingParentNodesRef: MutableRefObject<CanvasNode[] | null>;
  /** Shared with the `useCanvasDocument` saved-transform callback so loading a
   *  workspace with a persisted viewport skips the one-shot auto-fit. */
  hasAutoFittedRef: MutableRefObject<boolean>;
  setTransformForSave: (transform: CanvasTransform) => void;
  flushSave: () => void;
  fitAllNodes: (nodes: CanvasNode[], animate?: boolean) => void;
  handleNodeViewportFocus: (node: CanvasNode) => void;
  updateNode: (id: string, patch: Partial<CanvasNode>) => void;
  handleExternalDelete: (deleteNodeId: string) => void;
  onNodesChange?: (canvasId: string, nodes: CanvasNode[]) => void;
  onEdgesChange?: (canvasId: string, edges: CanvasEdge[]) => void;
  onSelectionChange?: (canvasId: string, selectedNodeIds: string[]) => void;
  focusNodeId?: string;
  onFocusComplete?: () => void;
  /** The requested node is not on this canvas (removed or undone). */
  onFocusMissing?: () => void;
  deleteNodeId?: string;
  onDeleteComplete?: () => void;
  renameRequest?: CanvasNodeRenameRequest;
  onRenameComplete?: () => void;
  nodePatchRequest?: CanvasNodePatchRequest;
  onNodePatchComplete?: (requestId: number) => void;
}

export const shouldPersistViewportTransform = (
  loaded: boolean,
  moving: boolean,
  persistViewport = true,
): boolean => loaded && !moving && persistViewport;

/**
 * Collects the canvas's lifecycle / parent-sync effects in one place:
 * flushing pending saves on unmount, persisting the viewport transform,
 * auto-fitting on first load, propagating nodes/edges/selection to the parent
 * (with drag-pause), and consuming external focus / delete / rename
 * requests from the sidebar layers panel.
 */
export const useCanvasSyncEffects = ({
  canvasId,
  loaded,
  nodes,
  edges,
  autoFitNodes = nodes,
  transform,
  moving = false,
  persistViewport = true,
  selectedNodeIds,
  setSelectedNodeIds,
  nodesRef,
  isDraggingRef,
  pendingParentNodesRef,
  hasAutoFittedRef,
  setTransformForSave,
  flushSave,
  fitAllNodes,
  handleNodeViewportFocus,
  updateNode,
  handleExternalDelete,
  onNodesChange,
  onEdgesChange,
  onSelectionChange,
  focusNodeId,
  onFocusComplete,
  onFocusMissing,
  deleteNodeId,
  onDeleteComplete,
  renameRequest,
  onRenameComplete,
  nodePatchRequest,
  onNodePatchComplete,
}: Options) => {
  // Flush pending saves on window close or component unmount
  useEffect(() => {
    const handler = () => { flushSave(); };
    window.addEventListener('beforeunload', handler);
    return () => {
      window.removeEventListener('beforeunload', handler);
      flushSave();
    };
  }, [flushSave]);

  // Only persist transform after data has loaded to avoid saving empty nodes
  useEffect(() => {
    if (!shouldPersistViewportTransform(loaded, moving, persistViewport)) return;
    setTransformForSave(transform);
  }, [loaded, moving, persistViewport, transform, setTransformForSave]);

  // Set the initial framing before painting the loaded nodes.
  useLayoutEffect(() => {
    if (loaded && !hasAutoFittedRef.current) {
      hasAutoFittedRef.current = true;
      if (autoFitNodes.length > 0) fitAllNodes(autoFitNodes, persistViewport);
    }
  }, [autoFitNodes, loaded, fitAllNodes, hasAutoFittedRef, persistViewport]);

  // Report nodes to parent only after loaded. While dragging, stash the
  // latest snapshot so the mouse-handlers hook can flush it once the
  // gesture ends.
  useEffect(() => {
    if (!loaded) return;
    if (isDraggingRef.current) {
      pendingParentNodesRef.current = nodes;
      return;
    }
    onNodesChange?.(canvasId, nodes);
  }, [canvasId, nodes, loaded, onNodesChange, isDraggingRef, pendingParentNodesRef]);

  // Edge gestures keep their geometry render-only until commit, so every
  // canonical edge-array replacement is already an appropriate parent sync
  // boundary. Report the full array (not the visibility-filtered subset).
  useEffect(() => {
    if (!loaded) return;
    onEdgesChange?.(canvasId, edges);
  }, [canvasId, edges, loaded, onEdgesChange]);

  // Report selection so adjacent UI, such as the Agent panel, can scope work
  // to the same nodes the user has visually selected.
  useEffect(() => {
    if (!loaded) return;
    onSelectionChange?.(canvasId, selectedNodeIds);
  }, [canvasId, loaded, onSelectionChange, selectedNodeIds]);

  useEffect(() => {
    if (!setSelectedNodeIds) return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<SelectCanvasNodesDetail>).detail;
      if (detail?.workspaceId !== canvasId) return;
      const known = new Set(nodesRef.current.map((node) => node.id));
      setSelectedNodeIds(detail.nodeIds.filter((id) => known.has(id)));
    };
    window.addEventListener(SELECT_CANVAS_NODES_EVENT, handler);
    return () => window.removeEventListener(SELECT_CANVAS_NODES_EVENT, handler);
  }, [canvasId, nodesRef, setSelectedNodeIds]);

  // Handle external focus request (e.g. from sidebar layers panel)
  useEffect(() => {
    if (!loaded) return;
    if (!focusNodeId) return;
    const node = nodesRef.current.find((n) => n.id === focusNodeId);
    if (node) handleNodeViewportFocus(node);
    else onFocusMissing?.();
    onFocusComplete?.();
  }, [focusNodeId, loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  // Handle external delete request (e.g. from sidebar layers context menu)
  useEffect(() => {
    if (!loaded) return;
    if (!deleteNodeId) return;
    handleExternalDelete(deleteNodeId);
    onDeleteComplete?.();
  }, [deleteNodeId, loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!loaded) return;
    if (!renameRequest) return;
    if (renameRequest.workspaceId !== canvasId) return;

    const node = nodesRef.current.find((item) => item.id === renameRequest.nodeId);
    if (node && node.title !== renameRequest.title) {
      updateNode(node.id, { title: renameRequest.title });
    }
    onRenameComplete?.();
  }, [renameRequest, loaded, canvasId, updateNode, onRenameComplete, nodesRef]);

  useEffect(() => {
    if (!loaded) return;
    if (!nodePatchRequest) return;
    if (nodePatchRequest.workspaceId !== canvasId) return;

    const node = nodesRef.current.find((item) => item.id === nodePatchRequest.nodeId);
    if (node) updateNode(node.id, nodePatchRequest.patch);
    onNodePatchComplete?.(nodePatchRequest.requestId);
  }, [nodePatchRequest, loaded, canvasId, updateNode, onNodePatchComplete, nodesRef]);
};
