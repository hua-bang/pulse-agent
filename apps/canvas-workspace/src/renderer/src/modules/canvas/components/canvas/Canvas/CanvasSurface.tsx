import type React from 'react';
import { lazy, Suspense, useMemo } from 'react';
import type { CanvasNode } from '../../../../../types';
import { collectNestedFrameDepths } from '../../../../../utils/frameHierarchy';
import { markOnce } from '../../../../../perf/monitor';
import { OVERVIEW_SCALE_THRESHOLD } from '../../../runtime/useCanvas';
import { isMobileWebViewport } from '../../../../../shared/canvasMotion';
import {
  applyNodeResizePreview,
  applyResizePreviewToNodes,
} from '../../../runtime/useNodeResize';
import { CanvasAlignmentGuides } from '../CanvasAlignmentGuides';
import { CanvasConnectHandles } from '../CanvasConnectHandles';
import { CanvasEdgesLayer } from '../CanvasEdgesLayer';
import { CanvasErrorBoundary, NodeErrorFallback } from '../CanvasErrorBoundary';
import { CanvasNodeView } from '../CanvasNodeView';
import type { CanvasNodeRenderMode } from '../CanvasNodeView/types';
import { CanvasGestureHud, MarqueePreview, ShapeDraftPreview } from './CanvasGestureOverlays';
import type { CanvasSurfaceProps } from './CanvasSurface.types';

const CanvasPeerHalos = lazy(() =>
  import('./CanvasPresenceOverlay').then((module) => ({ default: module.CanvasPeerHalos })),
);

const FIT_TRANSITION =
  'transform 0.32s cubic-bezier(0.25, 0.46, 0.45, 0.94), --canvas-scale 0.32s cubic-bezier(0.25, 0.46, 0.45, 0.94)';
const SETTLE_TRANSITION = '--canvas-scale 140ms ease-out';

/**
 * The `.canvas-transform` CSS `transition` for the current
 * animating/moving combination. Extracted as a pure function (rather than
 * inlined in the JSX style object) so the timing-sensitive regimes below
 * have a direct unit-test surface:
 *  1. `animating && !moving` — a fit/focus call (useCanvasFit) is easing
 *     transform+scale toward a target. The `!moving` guard matters:
 *     without it, starting a wheel gesture within the 380ms fit-animation
 *     window kept this transition active, so every subsequent wheel tick
 *     re-eased from wherever the CSS interpolation currently sat instead
 *     of jumping straight to the new value — a rubber-band lag chasing
 *     the pointer. Gesturing cuts the transition immediately; the canvas
 *     snaps to the fit's current value and the gesture takes over clean.
 *  2. `moving` (mid-gesture, not animating) — no transition: transform
 *     must track the pointer/wheel with zero lag.
 *  3. otherwise (a gesture just settled, or fully idle) — glide
 *     `--canvas-scale` only (never `transform`, which isn't changing
 *     here) instead of snapping. Scale-compensated content (terminal
 *     glyphs via the ResizeObserver in TerminalNodeBody/
 *     useAgentNodeController, frame headers, node chrome) eases back to
 *     true size instead of popping the instant the gesture ends.
 */
export const getCanvasTransformTransition = (animating: boolean, moving: boolean): string | undefined => {
  if (animating && !moving) return FIT_TRANSITION;
  if (moving) return undefined;
  return SETTLE_TRANSITION;
};
/**
 * The class list for the current gesture/scale state. The overview class is
 * settledScale-driven, so it flips once per gesture at settle — see the
 * OVERVIEW_SCALE_THRESHOLD doc in useCanvas for why mid-gesture flipping
 * measured worse.
 */
export const getCanvasTransformClassName = (
  moving: boolean,
  animating: boolean,
  settledScale: number,
): string =>
  `canvas-transform${moving || animating ? ' canvas-transform--moving' : ''}` +
  `${settledScale < 0.6 ? ' canvas-transform--small' : ''}` +
  `${settledScale < OVERVIEW_SCALE_THRESHOLD ? ' canvas-transform--overview' : ''}`;

/**
 * While a node is in immersive focus / fullscreen, lock the rendered surface
 * transform directly to `(-node.x, -node.y, 1)` on every render frame.
 * That makes `-node.x + node.x === 0` an invariant even if the node moves
 * (AI layout, mindmap auto-resize, sync) or anything touches the canvas camera.
 */
export const resolveSurfaceTransform = (
  transform: { x: number; y: number; scale: number },
  nodes: readonly CanvasNode[],
  fullscreenNodeId: string | null | undefined,
): { transform: { x: number; y: number; scale: number }; pinned: boolean } => {
  if (!fullscreenNodeId) return { transform, pinned: false };
  const node = nodes.find((item) => item.id === fullscreenNodeId);
  if (!node) return { transform, pinned: false };
  return { transform: { x: -node.x, y: -node.y, scale: 1 }, pinned: true };
};

interface CanvasViewportBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export const shouldRenderMobileLiteNode = (
  node: Pick<CanvasNode, 'type' | 'x' | 'y' | 'width' | 'height'>,
  opts: {
    mobileWeb: boolean;
    renderMode: CanvasNodeRenderMode;
    isFullscreen: boolean;
    isSelected: boolean;
    isDragging: boolean;
    isResizing: boolean;
    mobileOverview: boolean;
    mobileViewportBounds: CanvasViewportBounds | null;
  },
): boolean =>
  opts.mobileWeb &&
  opts.renderMode === 'full' &&
  node.type !== 'frame' &&
  node.type !== 'group' &&
  !opts.isFullscreen &&
  !opts.isSelected &&
  !opts.isDragging &&
  !opts.isResizing &&
  (opts.mobileOverview ||
    (opts.mobileViewportBounds !== null && !intersectsBounds(node, opts.mobileViewportBounds)));

export const getPaddedCanvasViewport = (
  transform: { x: number; y: number; scale: number },
  viewport?: { width: number; height: number },
): CanvasViewportBounds | null => {
  if (transform.scale <= 0) return null;
  const vw = viewport?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 0) ?? 390;
  const vh = viewport?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 0) ?? 844;
  if (vw <= 0 || vh <= 0) return null;
  // Tight 0.25x viewport padding on mobile keeps offscreen images/iframes unmounted to avoid iOS Jetsam OOM.
  const padX = vw * 0.25;
  const padY = vh * 0.25;
  const invScale = 1 / transform.scale;
  return {
    minX: (-transform.x - padX) * invScale,
    minY: (-transform.y - padY) * invScale,
    maxX: (-transform.x + vw + padX) * invScale,
    maxY: (-transform.y + vh + padY) * invScale,
  };
};

const intersectsBounds = (
  node: Pick<CanvasNode, 'x' | 'y' | 'width' | 'height'>,
  bounds: CanvasViewportBounds,
): boolean =>
  node.x + node.width >= bounds.minX &&
  node.x <= bounds.maxX &&
  node.y + node.height >= bounds.minY &&
  node.y <= bounds.maxY;

const MOBILE_MAX_LIVE_IFRAMES = 2;

const mobileNodeTypeLabel = (type: CanvasNode['type']): string => {
  switch (type) {
    case 'text': return '笔记';
    case 'file': return '文件';
    case 'image': return '图片';
    case 'mindmap': return '导图';
    case 'iframe': return '网页';
    case 'terminal': return '终端';
    case 'agent': return 'Agent';
    default: return type;
  }
};

const mobileNodeSnippet = (node: CanvasNode): string => {
  const data = (node.data ?? {}) as Record<string, unknown>;
  if (node.type === 'mindmap') {
    const root = data.root as { text?: string; children?: Array<{ text?: string }> } | undefined;
    const parts: string[] = [];
    if (typeof root?.text === 'string' && root.text.trim()) parts.push(root.text.trim());
    if (Array.isArray(root?.children)) {
      for (const child of root.children.slice(0, 4)) {
        if (typeof child?.text === 'string' && child.text.trim()) parts.push(`· ${child.text.trim()}`);
      }
    }
    return parts.join(' ').slice(0, 140);
  }
  const raw = typeof data.content === 'string'
    ? data.content
    : typeof data.text === 'string'
      ? data.text
      : typeof data.url === 'string'
        ? data.url
        : '';
  return raw.replace(/^#+\s*/gm, '').replace(/[*`]/g, '').trim().slice(0, 160);
};

const mobileNodeBackground = (node: CanvasNode): string | undefined => {
  const data = (node.data ?? {}) as Record<string, unknown>;
  if (typeof data.backgroundColor === 'string' && data.backgroundColor) return data.backgroundColor;
  if (typeof data.fillColor === 'string' && data.fillColor && data.fillColor !== 'transparent') return data.fillColor;
  return undefined;
};

export const CanvasSurface = ({
  transform,
  transformLayerRef,
  settledScale,
  animating,
  moving,
  renderGroups,
  nodes,
  edges,
  rootFolder,
  canvasId,
  canvasName,
  draggingId,
  draggingIds,
  dragPreview,
  dragOffset,
  resizingId,
  resizePreview,
  selectedNodeIdSet,
  selectedEdgeId,
  selectedEdgeIds,
  highlightedId,
  renameSignal,
  externallyEditedIds,
  remotelyEditedIds,
  edgeInteractionState,
  edgePreview,
  connectHandleNodeId = null,
  onConnectHandleMouseDown,
  shapeDraft,
  marqueeRect,
  marqueeHits,
  snapLines,
  readOnly = false,
  onDragStart,
  onResizeStart,
  onUpdate,
  onAutoResize,
  onRemove,
  onRemoveNodes,
  onExportMindmapImage,
  onMergeMindmapTopic,
  onSplitMindmapTopic,
  onSelect,
  onFocus,
  onReference,
  onAddToChat,
  onAddToCanvas,
  onAddDomSelectionToChat,
  onSubmitDomReviewComments,
  resolveReferenceNode,
  onOpenReferenceSource,
  onUpdateReferenceSource,
  onUngroupSelectedGroups,
  fullscreenNodeId = null,
  onToggleFullscreen,
  onExitFullscreen,
  onSelectEdge,
  onEdgeHandleMouseDown,
  onEdgeBodyMouseDown,
  onEdgeBodyDoubleClick,
  onEdgeBodyContextMenu,
  getAllNodes,
}: CanvasSurfaceProps) => {
  // Startup metric: first canvas render (idempotent, Map lookup after that).
  markOnce('canvas:first-render');
  const { transform: effectiveTransform, pinned: fullscreenPinned } = resolveSurfaceTransform(
    transform,
    nodes,
    fullscreenNodeId,
  );
  const isWebHost = typeof __PULSE_WEB_HOST__ === 'undefined' || __PULSE_WEB_HOST__;
  const mobileWeb = isWebHost && isMobileWebViewport();
  const mobileOverview = mobileWeb && !fullscreenPinned && settledScale < OVERVIEW_SCALE_THRESHOLD;
  const mobileViewportBounds = mobileWeb && !fullscreenPinned && !mobileOverview
    ? getPaddedCanvasViewport(effectiveTransform)
    : null;
  // Cap simultaneously mounted live iframes on mobile H5 to prevent iOS WebKit Jetsam OOM kills.
  let mobileLiveIframeCount = 0;

  const edgeNodes = useMemo(() => {
    const resized = applyResizePreviewToNodes(nodes, resizePreview);
    if (!dragOffset || (dragOffset.dx === 0 && dragOffset.dy === 0)) return resized;
    if (draggingIds.size === 0 && !draggingId) return resized;
    return resized.map((node) => (
      draggingIds.has(node.id) || draggingId === node.id
        ? { ...node, x: node.x + dragOffset.dx, y: node.y + dragOffset.dy }
        : node
    ));
  }, [nodes, resizePreview, dragOffset, draggingIds, draggingId]);
  const connectHandleNode = !readOnly && !fullscreenNodeId && connectHandleNodeId && onConnectHandleMouseDown
    ? edgeNodes.find((node) => node.id === connectHandleNodeId) ?? null
    : null;
  const nestedFrameDepths = useMemo(() => collectNestedFrameDepths(edgeNodes), [edgeNodes]);
  const renderNode = (node: CanvasNode, renderMode: CanvasNodeRenderMode = 'full') => {
    const nodeIsDragging = draggingIds.has(node.id) || draggingId === node.id;
    const nodeIsSelected = selectedNodeIdSet.has(node.id);
    const nodeIsResizing = resizingId === node.id;
    const nodeIsFullscreen = fullscreenNodeId === node.id;
    const renderedNode = applyNodeResizePreview(node, resizePreview);

    const isIframeLike = node.type === 'iframe' || node.type === 'dynamic-app';
    let forceLite = shouldRenderMobileLiteNode(renderedNode, {
      mobileWeb,
      renderMode,
      isFullscreen: nodeIsFullscreen,
      isSelected: nodeIsSelected,
      isDragging: nodeIsDragging,
      isResizing: nodeIsResizing,
      mobileOverview,
      mobileViewportBounds,
    });
    if (mobileWeb && !forceLite && isIframeLike && !nodeIsFullscreen && !nodeIsSelected) {
      if (mobileLiveIframeCount >= MOBILE_MAX_LIVE_IFRAMES) {
        forceLite = true;
      } else {
        mobileLiveIframeCount += 1;
      }
    }

    // On mobile H5, degrade regular nodes to rich lightweight shells during overview zoom,
    // outside the tight viewport, or beyond the live-iframe cap so iOS Safari never OOM-crashes.
    if (forceLite) {
      const snippet = mobileNodeSnippet(renderedNode);
      const bg = mobileNodeBackground(renderedNode);
      return (
        <div
          key={`${node.id}:${renderMode}`}
          className={`canvas-node canvas-node--${node.type} canvas-node--mobile-lite`}
          data-node-id={node.id}
          style={{
            transform: `translate(${renderedNode.x}px, ${renderedNode.y}px)`,
            width: renderedNode.width,
            height: renderedNode.height,
            ...(bg ? { backgroundColor: bg } : {}),
          }}
        >
          <div className="node-header canvas-node-mobile-lite__header">
            <span className="canvas-node-mobile-lite__badge">{mobileNodeTypeLabel(node.type)}</span>
            <span className="canvas-node-mobile-lite__title">{node.title || mobileNodeTypeLabel(node.type)}</span>
            {snippet && <span className="canvas-node-mobile-lite__snippet">{snippet}</span>}
          </div>
        </div>
      );
    }

    return (
      // One node that throws must not unmount every other node on the canvas.
      <CanvasErrorBoundary
        key={`${node.id}:${renderMode}`}
        scope={`node:${node.id}`}
        // A frame renders twice (body and title layers); one placeholder is enough.
        fallback={(retry) => (renderMode === 'frame-title' ? null : (
          <NodeErrorFallback
            title={node.title || node.type}
            // Plain geometry: the node's own style helpers may be what threw.
            style={{
              width: renderedNode.width,
              height: renderedNode.height,
              transform: `translate(${renderedNode.x}px, ${renderedNode.y}px)`,
            }}
            onRetry={retry}
            onRemove={readOnly ? undefined : () => onRemove(node.id)}
          />
        ))}
      >
        <CanvasNodeView
          node={renderedNode}
          frameDepth={nestedFrameDepths.get(node.id)}
          getAllNodes={getAllNodes}
          rootFolder={rootFolder}
          workspaceId={canvasId}
          workspaceName={canvasName}
          isDragging={nodeIsDragging}
          dragOffset={nodeIsDragging ? dragOffset : null}
          isResizing={nodeIsResizing}
          isSelected={nodeIsSelected}
          inMultiSelection={selectedNodeIdSet.size > 1 && nodeIsSelected}
          isHighlighted={highlightedId === node.id}
          renameToken={renameSignal?.nodeId === node.id ? renameSignal.token : 0}
          isAgentEdited={externallyEditedIds.has(node.id) && !remotelyEditedIds?.has(node.id)}
          isRemoteEdited={remotelyEditedIds?.has(node.id) ?? false}
          onDragStart={onDragStart}
          onResizeStart={onResizeStart}
          onUpdate={onUpdate}
          onAutoResize={onAutoResize}
          onRemove={onRemove}
          onRemoveNodes={onRemoveNodes}
          onExportMindmapImage={onExportMindmapImage}
          onMergeMindmapTopic={onMergeMindmapTopic}
          onSplitMindmapTopic={onSplitMindmapTopic}
          onSelect={onSelect}
          onFocus={onFocus}
          onReference={onReference}
          onAddToChat={onAddToChat}
          onAddToCanvas={onAddToCanvas}
          onAddDomSelectionToChat={onAddDomSelectionToChat}
          onSubmitDomReviewComments={onSubmitDomReviewComments}
          resolveReferenceNode={resolveReferenceNode}
          onOpenReferenceSource={onOpenReferenceSource}
          onUpdateReferenceSource={onUpdateReferenceSource}
          onUngroupSelectedGroups={onUngroupSelectedGroups}
          isFullscreen={nodeIsFullscreen}
          onToggleFullscreen={onToggleFullscreen}
          readOnly={readOnly}
          renderMode={renderMode}
        />
      </CanvasErrorBoundary>
    );
  };

  return (
    <div
      ref={transformLayerRef}
      className={getCanvasTransformClassName(moving, animating, fullscreenPinned ? 1 : settledScale)}
      style={{
        transform: `translate(${effectiveTransform.x}px, ${effectiveTransform.y}px) scale(${effectiveTransform.scale})`,
        '--canvas-scale': fullscreenPinned ? 1 : settledScale,
        transition: fullscreenPinned ? 'none' : getCanvasTransformTransition(animating, moving),
      } as React.CSSProperties}
    >
      {/* Fullscreen backdrop. Sits between the other nodes and the
          fullscreen node, dimming and blurring everything behind. Click
          anywhere on the backdrop to exit. */}
      {fullscreenNodeId && (
        <div
          className="canvas-fullscreen-backdrop"
          onMouseDown={(e) => {
            e.stopPropagation();
            onExitFullscreen?.();
          }}
        />
      )}
      {/* Containers render first as the canvas background/grouping layer. Edges
          render after containers so frame fills can no longer cover connection
          lines, while regular nodes still paint above edges. */}
      {renderGroups.containers.map((node) => (
        renderNode(node, node.type === 'frame' ? 'frame-body' : 'full')
      ))}
      <CanvasEdgesLayer
        edges={edges}
        nodes={edgeNodes}
        selectedEdgeId={selectedEdgeId}
        selectedEdgeIds={selectedEdgeIds}
        onSelectEdge={onSelectEdge}
        interactionState={edgeInteractionState}
        previewEdge={edgePreview}
        onHandleMouseDown={onEdgeHandleMouseDown}
        onBodyMouseDown={onEdgeBodyMouseDown}
        onBodyDoubleClick={onEdgeBodyDoubleClick}
        onBodyContextMenu={onEdgeBodyContextMenu}
      />
      {renderGroups.regular.map((node) => renderNode(node))}
      {!fullscreenNodeId && renderGroups.containers
        .filter((node) => node.type === 'frame')
        .map((node) => renderNode(node, 'frame-title'))}
      {connectHandleNode && onConnectHandleMouseDown && (
        <CanvasConnectHandles node={connectHandleNode} onHandleMouseDown={onConnectHandleMouseDown} />
      )}
      {shapeDraft && <ShapeDraftPreview draft={shapeDraft} scale={transform.scale} />}
      {marqueeRect && <MarqueePreview rect={marqueeRect} scale={transform.scale} hits={marqueeHits} />}
      {snapLines && snapLines.length > 0 && (
        <CanvasAlignmentGuides lines={snapLines} scale={transform.scale} />
      )}
      {(dragPreview || resizePreview) && (
        <CanvasGestureHud
          dragPreview={dragPreview}
          resizePreview={resizePreview}
          scale={transform.scale}
        />
      )}
      <Suspense fallback={null}>
        <CanvasPeerHalos workspaceId={canvasId} nodes={nodes} />
      </Suspense>
    </div>
  );
};
