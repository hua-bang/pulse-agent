import { useCallback, useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import type { CanvasNode } from '../../../../../../types';
import type { EdgeInteractionState } from '../../../../runtime/useEdgeInteraction';
import type { ResizeEdge } from '../../../../runtime/useNodeResize';
import { acquireInteractionShield } from '../../../../../../utils/interactionShield';

interface MarqueeApi {
  active: boolean;
  dragging: boolean;
  begin: (e: React.MouseEvent) => void;
}

interface Options {
  canvasId: string;
  activeTool: string;
  containerRef: RefObject<HTMLDivElement>;
  /** Marquee handler may stash the "we just finished a real drag" flag
   *  on this ref so that the trailing click event doesn't fall through
   *  and clear what we just selected. */
  suppressBlankClickRef: MutableRefObject<boolean>;
  setSelectedNodeIds: (ids: string[]) => void;
  setSelectedEdgeId: (id: string | null) => void;
  contextMenu: unknown;
  closeContextMenu: () => void;
  isBlankCanvasTarget: (target: EventTarget | null) => boolean;
  canvasMouseDown: (e: React.MouseEvent) => void;
  canvasMouseMove: (e: React.MouseEvent) => void;
  canvasMouseUp: () => void;
  moving: boolean;
  panning: boolean;
  onDragStart: (e: React.MouseEvent, node: CanvasNode) => boolean;
  onDragMove: (e: React.MouseEvent) => boolean;
  onDragEnd: () => void;
  /** Abort handlers for Escape-mid-gesture: restore start positions /
   *  dimensions without committing a history entry. */
  onDragCancel: () => void;
  onResizeCancel: () => void;
  resizingId: string | null;
  resizeEdge?: ResizeEdge | null;
  onResizeStart: (
    e: React.MouseEvent,
    nodeId: string,
    width: number,
    height: number,
    edge: ResizeEdge,
    minWidth?: number,
    minHeight?: number,
  ) => void;
  onResizeMove: (e: React.MouseEvent) => boolean;
  onResizeEnd: () => boolean;
  edgeInteractionState: EdgeInteractionState | null;
  marquee: MarqueeApi;
  shapeToolActive: boolean;
  shapeDraft: unknown;
  commitHistory: () => void;
  onNodesChange?: (canvasId: string, nodes: CanvasNode[]) => void;
}

const isEdgeDragging = (state: EdgeInteractionState | null) =>
  state?.kind === 'connect'
  || state?.kind === 'move-end'
  || state?.kind === 'move-bend'
  || state?.kind === 'move-edge';

const CANVAS_CHROME_SELECTOR = '.canvas-bottom-chrome, .canvas-fullscreen-chip, .canvas-minimap';
/** Canvas areas whose presses leave focus where the canvas put it. */
const CANVAS_FOCUS_KEEPERS = '.canvas-node, .node-ask-bar, .edge-label-input, .canvas-search-bar, .command-palette, .edge-style-panel';

const resizeCursorClassForEdge = (edge?: ResizeEdge | null): string => {
  if (edge === 'left' || edge === 'right') return ' canvas-container--resizing canvas-container--resizing-ew';
  if (edge === 'top' || edge === 'bottom') return ' canvas-container--resizing canvas-container--resizing-ns';
  if (edge === 'top-right' || edge === 'bottom-left') return ' canvas-container--resizing canvas-container--resizing-nesw';
  return ' canvas-container--resizing';
};

export const getCanvasInteractionShieldState = ({
  activeTool,
  directInteractionActive,
  moving,
}: {
  activeTool: string;
  directInteractionActive: boolean;
  moving: boolean;
}): {
  iframeShieldActive: boolean;
  interactionShieldActive: boolean;
  motionShieldOnly: boolean;
} => ({
  // A wheel gesture only needs the single full-canvas shield. Creating the
  // per-node pseudo shield for every iframe/webview at the first wheel tick
  // turns a cheap root transform into a large style/compositor transition.
  iframeShieldActive: activeTool === 'hand' || directInteractionActive,
  interactionShieldActive: moving || directInteractionActive,
  motionShieldOnly: moving && !directInteractionActive,
});

/**
 * Owns the root-level pointer plumbing for the canvas: which gesture
 * wins on mousedown (pan / marquee / fall-through), the window-level
 * mousemove+mouseup so drags survive the cursor leaving editable text
 * subtrees, the post-drag history commit, and the computed cursor /
 * iframe-shield class names handed to the container.
 *
 * The `pendingParentNodesRef` pattern keeps the parent's onNodesChange
 * callback from firing mid-drag (which would flood downstream consumers
 * with intermediate node states) while still ensuring the final state
 * lands once the gesture ends.
 */
export const useCanvasMouseHandlers = ({
  canvasId,
  activeTool,
  containerRef,
  suppressBlankClickRef,
  setSelectedNodeIds,
  setSelectedEdgeId,
  contextMenu,
  closeContextMenu,
  isBlankCanvasTarget,
  canvasMouseDown,
  canvasMouseMove,
  canvasMouseUp,
  moving,
  panning,
  onDragStart,
  onDragMove,
  onDragEnd,
  onDragCancel,
  onResizeCancel,
  resizingId,
  resizeEdge,
  onResizeStart,
  onResizeMove,
  onResizeEnd,
  edgeInteractionState,
  marquee,
  shapeToolActive,
  shapeDraft,
  commitHistory,
  onNodesChange,
}: Options) => {
  // Node drag / resize starts inside node subtrees, but mousemove bubbles
  // through whatever element is currently under the cursor. If that element
  // is an editable text layer (mindmap text, ProseMirror text, etc.), the
  // browser may select/focus text and React's canvas-level move can stop
  // seeing a consistent stream. Track the gesture at the window level too
  // so dragging remains uninterrupted when crossing text.
  const isDraggingRef = useRef(false);
  const [nodeGestureActive, setNodeGestureActive] = useState(false);
  // Guest (webview/iframe) pointer shield acquired synchronously on
  // drag/resize mousedown via direct DOM — NOT React state. React's commit
  // can lag a frame or two after the first drag motion, and in that window
  // a fast drag can reach a webview guest (a canvas iframe node OR a dock
  // link tab, which lives outside the canvas container) whose process then
  // swallows the mousemove stream and deadlocks the gesture. The shared
  // acquireInteractionShield helper closes that window by toggling
  // pointer-events directly on every guest element (not a full-viewport
  // overlay — that used to also intercept the trailing mouseup/click on an
  // unmoved gesture, breaking "double-click a node title to rename").
  const releaseDragShieldRef = useRef<(() => void) | null>(null);
  // True once the current node gesture has produced real motion. A moved
  // drag ends with mouseup on the interaction shield, so the trailing click
  // resolves on the canvas container — without suppression it would fall
  // into the blank-click handler and wipe the selection we just dragged.
  const nodeGestureMovedRef = useRef(false);
  const pendingParentNodesRef = useRef<CanvasNode[] | null>(null);

  const handleCanvasClick = useCallback(
    (e: React.MouseEvent) => {
      if (contextMenu) closeContextMenu();
      // A click that follows a real marquee drag would otherwise fall
      // through and clear the selection we just made. Consume the flag
      // (set in handleMarqueeSelect) and bail.
      if (suppressBlankClickRef.current) {
        suppressBlankClickRef.current = false;
        return;
      }
      const target = e.target as HTMLElement;
      if (target.closest('.canvas-node')) return;
      if (target.closest('.canvas-fullscreen-chip')) return;
      if (target.closest('.canvas-bottom-chrome')) return;
      if (target.closest('.canvas-minimap')) return;
      // Clicking inside the edges SVG (either a hit-proxy or a handle)
      // lands on a child of .canvas-edges. Those children stopPropagate
      // their own onMouseDown, but the click event can still arrive
      // here — ignore it so we don't wipe the selection we just set.
      if (target.closest('.canvas-edges')) return;
      // EdgeStylePanel clicks already stopPropagation in its own handlers,
      // but this belt-and-braces check covers any edge cases where an
      // internal button relies on default bubbling.
      if (target.closest('.edge-style-panel')) return;
      setSelectedNodeIds([]);
      setSelectedEdgeId(null);
    },
    [contextMenu, closeContextMenu, suppressBlankClickRef, setSelectedNodeIds, setSelectedEdgeId],
  );

  const handleRootMouseDown = useCallback(
    (e: React.MouseEvent) => {
      // Canvas chrome (toolbar, zoom, chat launcher, fullscreen chip) owns
      // its own clicks. A pan started here mounts the interaction shield,
      // so the mouseup lands on the shield and the button never gets its
      // click — the hand tool used to make every toolbar button dead.
      if (e.target instanceof Element && e.target.closest(CANVAS_CHROME_SELECTOR)) return;
      // Pan gestures (middle-click, alt-drag, hand tool) take priority
      // over marquee — useCanvas owns those flows and they should keep
      // working from anywhere on the canvas, blank or not.
      const isPanGesture =
        e.button === 1 ||
        (e.button === 0 && e.altKey) ||
        (e.button === 0 && activeTool === 'hand');
      if (isPanGesture) {
        canvasMouseDown(e);
        return;
      }
      // Left-click on truly blank canvas with the select tool → start
      // a marquee. The hook's hit-test runs on mouseup; tiny drags
      // (treated as clicks) report empty hits and fall through to the
      // canvas-click handler that clears selection.
      if (
        e.button === 0 &&
        activeTool === 'select' &&
        isBlankCanvasTarget(e.target)
      ) {
        marquee.begin(e);
        return;
      }
      canvasMouseDown(e);
    },
    [activeTool, canvasMouseDown, isBlankCanvasTarget, marquee],
  );

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      canvasMouseMove(e);
    },
    [canvasMouseMove],
  );

  const mountDragShield = () => {
    if (releaseDragShieldRef.current) return;
    releaseDragShieldRef.current = acquireInteractionShield();
  };

  const unmountDragShield = () => {
    releaseDragShieldRef.current?.();
    releaseDragShieldRef.current = null;
  };

  const handleSurfaceDragStart = useCallback(
    (e: React.MouseEvent, node: CanvasNode) => {
      const shouldTrackDrag = e.button === 0 && !e.altKey;
      const dragPrepared = onDragStart(e, node);
      isDraggingRef.current = shouldTrackDrag && dragPrepared;
      if (isDraggingRef.current) mountDragShield();
    },
    [onDragStart],
  );

  const handleSurfaceResizeStart = useCallback(
    (
      e: React.MouseEvent,
      nodeId: string,
      width: number,
      height: number,
      edge: ResizeEdge,
      minWidth?: number,
      minHeight?: number,
    ) => {
      if (e.button === 0) {
        isDraggingRef.current = true;
        mountDragShield();
      }
      onResizeStart(e, nodeId, width, height, edge, minWidth, minHeight);
    },
    [onResizeStart],
  );

  const handleWindowDragMove = useCallback(
    (e: MouseEvent) => {
      const nodeMoved = onDragMove(e as unknown as React.MouseEvent);
      const nodeResized = onResizeMove(e as unknown as React.MouseEvent);
      return nodeMoved || nodeResized;
    },
    [onDragMove, onResizeMove, resizingId],
  );

  const handleMouseUp = useCallback(() => {
    const wasNodeGesture = isDraggingRef.current;
    const resizeWasActive = resizingId !== null;
    canvasMouseUp();
    onDragEnd();
    const resizeCommitted = onResizeEnd();
    isDraggingRef.current = false;
    setNodeGestureActive(false);
    unmountDragShield();
    if (wasNodeGesture && nodeGestureMovedRef.current) {
      suppressBlankClickRef.current = true;
      if (!resizeWasActive || resizeCommitted) {
        commitHistory();
        const pendingParentNodes = pendingParentNodesRef.current;
        if (pendingParentNodes) onNodesChange?.(canvasId, pendingParentNodes);
      }
    }
    pendingParentNodesRef.current = null;
    nodeGestureMovedRef.current = false;
  }, [canvasId, canvasMouseUp, onDragEnd, onResizeEnd, commitHistory, onNodesChange, resizingId, suppressBlankClickRef]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (isDraggingRef.current) {
        const moved = handleWindowDragMove(e);
        nodeGestureMovedRef.current = nodeGestureMovedRef.current || moved;
        // Defer mounting the interaction shield until we actually see drag
        // motion. Mounting on mousedown swallows the trailing mouseup /
        // click / dblclick on top of the originating node (the shield is
        // the highest-z element when mouseup fires, so click and dblclick
        // resolve on its common ancestor instead of the node) — which
        // silently breaks "double-click a text node to edit" and similar
        // node interactions. Idempotent setState skips re-renders past the
        // first move.
        if (moved) setNodeGestureActive(true);
      }
    };
    const onUp = () => {
      if (isDraggingRef.current) handleMouseUp();
    };
    const onBlur = () => {
      if (isDraggingRef.current) handleMouseUp();
    };
    // Escape aborts an in-flight node drag/resize: nodes snap back to where
    // the gesture found them and no history entry is committed. Capture
    // phase + stopPropagation so the canvas-level Escape handler doesn't
    // also clear the selection on the same press.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !isDraggingRef.current) return;
      e.stopPropagation();
      onDragCancel();
      onResizeCancel();
      isDraggingRef.current = false;
      setNodeGestureActive(false);
      unmountDragShield();
      // The trailing mouseup must not commit, sync parents, or let its
      // click clear the selection that was just restored.
      if (nodeGestureMovedRef.current) suppressBlankClickRef.current = true;
      nodeGestureMovedRef.current = false;
      pendingParentNodesRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKeyDown, true);
      unmountDragShield();
    };
  }, [handleWindowDragMove, handleMouseUp, onDragCancel, onResizeCancel, suppressBlankClickRef]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    const onSelectStart = (e: Event) => {
      if (isDraggingRef.current || marquee.active || isEdgeDragging(edgeInteractionState)) {
        e.preventDefault();
      }
    };
    container.addEventListener('selectstart', onSelectStart);
    return () => container.removeEventListener('selectstart', onSelectStart);
  }, [edgeInteractionState, marquee.active, containerRef]);

  // A press on the canvas takes keyboard focus back from panels beside it.
  // Most canvas gestures call preventDefault on mousedown, which also stops
  // the browser from moving focus, so a focused Dock terminal kept every
  // typed key and shortcut. Blurring the helper textarea updates xterm too.
  // A press on empty canvas also takes focus from a field inside a node (a
  // web node's URL box), which otherwise kept Cmd/Ctrl+Z and zoom. Presses
  // on cards and on controls laid over the canvas (the node Ask bar) keep
  // focus inside the canvas, since those controls manage it themselves.
  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      const container = containerRef.current;
      const active = document.activeElement;
      const target = event.target;
      if (!container || !(target instanceof Element) || !container.contains(target)) return;
      if (!(active instanceof HTMLElement) || active === document.body) return;
      if (container.contains(active) && target.closest(CANVAS_FOCUS_KEEPERS)) return;
      active.blur();
      const selection = document.getSelection();
      if (selection && selection.rangeCount > 0 && active.contains(selection.anchorNode)) {
        selection.removeAllRanges();
      }
    };
    document.addEventListener('mousedown', onMouseDown, true);
    return () => document.removeEventListener('mousedown', onMouseDown, true);
  }, [containerRef]);

  const cursorClass = activeTool === 'hand'
    ? ' canvas-container--hand'
    : shapeToolActive ? ' canvas-container--shape'
      : resizingId ? resizeCursorClassForEdge(resizeEdge)
        : (marquee.active || isDraggingRef.current || isEdgeDragging(edgeInteractionState)) ? ' canvas-container--selecting'
          : '';

  const edgeDragging = isEdgeDragging(edgeInteractionState);
  const directInteractionActive =
    panning ||
    marquee.dragging ||
    shapeDraft !== null ||
    nodeGestureActive ||
    resizingId !== null ||
    edgeDragging;

  const {
    iframeShieldActive,
    interactionShieldActive,
    motionShieldOnly,
  } = getCanvasInteractionShieldState({
    activeTool,
    directInteractionActive,
    moving,
  });

  useEffect(() => {
    const root = document.documentElement;
    const active = directInteractionActive;
    root.classList.toggle('canvas-workspace-interaction-active', active);

    return () => {
      if (active) {
        root.classList.remove('canvas-workspace-interaction-active');
      }
    };
  }, [directInteractionActive]);

  const iframeShieldClass = iframeShieldActive
    ? ' canvas-container--iframe-shielding'
    : '';

  return {
    isDraggingRef,
    pendingParentNodesRef,
    handleCanvasClick,
    handleRootMouseDown,
    handleMouseMove,
    handleMouseUp,
    handleSurfaceDragStart,
    handleSurfaceResizeStart,
    cursorClass,
    iframeShieldClass,
    interactionShieldActive,
    motionShieldOnly,
    isEdgeDragging: () => isEdgeDragging(edgeInteractionState),
  };
};
