import { lazy, Suspense, useCallback, useState } from 'react';
import { CanvasSurface } from './CanvasSurface';
import { CanvasOverlays } from './CanvasOverlays';
import { findNodeAtPoint } from '../NodeActionsMenu/findNodeAtPoint';
import { useChatDeliveryNotifier } from '../../../../chat/delivery';
import { AppLogoIcon, SpinnerIcon } from '../../../../../components/icons';
import { Button } from '../../../../../components/ui';
import { useI18n } from '../../../../../i18n';
import { useWorkspaceViewerReadOnly } from '../../../../../shared/remotePresence';
import type { CanvasRootViewProps } from './CanvasRootView.types';

const CanvasFullscreenChip = lazy(() =>
  import('./CanvasFullscreenChip').then((module) => ({ default: module.CanvasFullscreenChip })),
);
const CanvasPresenceOverlay = lazy(() =>
  import('./CanvasPresenceOverlay').then((module) => ({ default: module.CanvasPresenceOverlay })),
);

/** Loading spinner, or a read failure with a reload that calls load again. */
export const CanvasLoadState = ({
  failed,
  onRetry,
}: {
  failed: boolean;
  onRetry: () => void;
}) => {
  const { t } = useI18n();
  return (
    <div
      className={`canvas-loading${failed ? ' canvas-loading--error' : ''}`}
      role={failed ? 'alert' : 'status'}
      aria-live="polite"
    >
      <span className="canvas-loading__logo">
        <AppLogoIcon size={56} />
      </span>
      <span className="canvas-loading__status">
        {!failed && (
          <span className="canvas-loading__spinner" aria-hidden="true">
            <SpinnerIcon size={12} strokeWidth={1.75} />
          </span>
        )}
        <span className="canvas-loading__label">
          {t(failed ? 'canvas.loadFailed' : 'canvas.loading')}
        </span>
      </span>
      {failed && (
        <Button variant="primary" size="sm" onClick={onRetry}>
          {t('iframe.loadError.reload')}
        </Button>
      )}
    </div>
  );
};

// Loaded on the first single selection, so it stays out of the startup bundle.
const NodeAskBar = lazy(() => import('../NodeAskBar')
  .then((module) => ({ default: module.NodeAskBar })));
// Right-click menus, same as the create menu: not part of the first paint.
const EdgeContextMenu = lazy(() => import('../EdgeContextMenu')
  .then((module) => ({ default: module.EdgeContextMenu })));
const NodeActionsMenu = lazy(() => import('../NodeActionsMenu')
  .then((module) => ({ default: module.NodeActionsMenu })));

export const CanvasRootView = ({
  actions,
  activeTool,
  animating,
  canvasId,
  canvasName,
  chatPanelOpen,
  onChatOpen,
  containerRef,
  ctxMenu,
  nodeGestures,
  drawingGestures,
  edges,
  editingEdgeLabelId,
  externallyEditedIds,
  remotelyEditedIds,
  findNodesById,
  focus,
  getAllNodes,
  handleNodeViewportFocus,
  handleCreateAgentTeam,
  handleCreateDemoCanvas,
  canvasReferenceWorkspaces,
  handleCreateCanvasReference,
  handleSearchMatchActivate,
  handleSelectNode,
  handleWheel,
  highlightedId,
  renameSignal,
  loaded,
  loadFailed,
  onRetryLoad,
  mouse,
  moving,
  nodes,
  nodesById,
  onChatToggle,
  onFitAll,
  onOpenReferenceSource,
  onPinReferenceNode,
  onAddToChat,
  onAddDomSelectionToChat,
  onSubmitDomReviewComments,
  onAskAboutNodes,
  onReferenceToggle,
  onUpdateReferenceSource,
  onSetRootFolder,
  onRemoveNodesLocally,
  openShortcuts,
  paletteCommands,
  referenceDrawerOpen,
  resetTransform,
  resizeNode,
  resolveReferenceNode,
  rootFolder,
  settledScale,
  search,
  searchOpen,
  selectedEdgeId,
  selectedEdgeIdSet,
  selectedNodeIdSet,
  selectedNodeIds,
  setActiveTool,
  setSearchOpen,
  setSelectedEdgeId,
  setSelectedNodeIds,
  transform,
  transformLayerRef,
  updateEdge,
  updateNode,
  zoom,
  onMergeMindmapTopic,
  onSplitMindmapTopic,
}: CanvasRootViewProps) => {
  const { t } = useI18n();
  const viewerReadOnly = useWorkspaceViewerReadOnly(canvasId);

  // Right-click menu on a connection. Selecting the edge first keeps the
  // style panel / Delete-key behavior consistent with the menu actions.
  const [edgeMenu, setEdgeMenu] = useState<{ edgeId: string; x: number; y: number } | null>(null);
  const handleEdgeContextMenu = useCallback((edgeId: string, e: React.MouseEvent) => {
    setSelectedEdgeId(edgeId);
    setSelectedNodeIds([]);
    setEdgeMenu({ edgeId, x: e.clientX, y: e.clientY });
  }, [setSelectedEdgeId, setSelectedNodeIds]);

  // Right-click menu on a node. A node outside the selection becomes the
  // selection first, so the menu acts on what the user pointed at. A
  // focused editor keeps its own right-click (text selection, spelling).
  const [nodeMenu, setNodeMenu] = useState<{ x: number; y: number } | null>(null);
  const handleRootContextMenu = (e: React.MouseEvent) => {
    const target = e.target;
    const container = containerRef.current;
    const editing = target instanceof HTMLElement
      && document.activeElement instanceof HTMLElement
      && document.activeElement.isContentEditable
      && document.activeElement.contains(target);
    const nodeElement = target instanceof HTMLElement ? target.closest('.canvas-node') : null;
    if (!nodeElement || editing || !container) {
      ctxMenu.handleContextMenu(e);
      return;
    }
    e.preventDefault();
    const domNodeId = nodeElement.getAttribute('data-node-id');
    const rect = container.getBoundingClientRect();
    const node = (domNodeId ? nodesById.get(domNodeId) : undefined) ?? findNodeAtPoint(nodes, {
      x: (e.clientX - rect.left - transform.x) / transform.scale,
      y: (e.clientY - rect.top - transform.y) / transform.scale,
    });
    if (!node) return;
    if (!selectedNodeIds.includes(node.id)) setSelectedNodeIds([node.id]);
    setSelectedEdgeId(null);
    setNodeMenu({ x: e.clientX, y: e.clientY });
  };

  // The ask bar only follows one settled selection in select mode, so it
  // never fights a gesture, a menu, or a fullscreen node.
  const gestureActive = Boolean(nodeGestures.draggingId)
    || nodeGestures.draggingIds.size > 0
    || Boolean(nodeGestures.resizingId);
  const askNodes = onAskAboutNodes
    && selectedNodeIds.length >= 1
    && activeTool === 'select'
    && !moving
    && !gestureActive
    && !focus.fullscreenNodeId
    && !ctxMenu.contextMenu
    && !nodeMenu
    ? selectedNodeIds
      .map((id) => nodesById.get(id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
    : [];

  // In fullscreen the chip's chat button brings the node along as context,
  // reporting delivery the same way the node header's chat button does.
  const notifyChatDelivery = useChatDeliveryNotifier();
  const fullscreenNodeId = focus.fullscreenNodeId;
  const addFullscreenNodeToChat = onAddToChat && fullscreenNodeId
    ? async () => {
      const title = nodesById.get(fullscreenNodeId)?.title;
      try {
        const receipt = await onAddToChat(fullscreenNodeId);
        if (receipt) notifyChatDelivery(receipt, title);
      } catch (error) {
        notifyChatDelivery({
          status: 'failed',
          target: null,
          error: error instanceof Error ? error.message : String(error),
        }, title);
      }
    }
    : undefined;

  if (!loaded) {
    return (
      <div className="canvas-container">
        <div className="canvas-grid" />
        <CanvasLoadState failed={loadFailed} onRetry={onRetryLoad} />
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`canvas-container${mouse.cursorClass}${mouse.iframeShieldClass}`}
      // Fullscreen pins the camera to its node; wheel or root pan/marquee
      // gestures must not slide the stage or mutate the saved viewport.
      onWheel={focus.fullscreenNodeId ? undefined : handleWheel}
      onMouseDown={focus.fullscreenNodeId ? undefined : mouse.handleRootMouseDown}
      onMouseMove={(e) => {
        mouse.handleMouseMove(e);
        drawingGestures.connectHandles.handleMouseMove(e);
      }}
      onMouseUp={mouse.handleMouseUp}
      onMouseLeave={() => {
        drawingGestures.connectHandles.handleMouseLeave();
      }}
      onDragStart={(e) => e.preventDefault()}
      onDoubleClick={ctxMenu.handleDoubleClick}
      onContextMenu={handleRootContextMenu}
      onClick={mouse.handleCanvasClick}
      data-canvas-id={canvasId}
      data-fullscreen={focus.fullscreenNodeId ? 'on' : undefined}
      data-moving={moving ? 'on' : undefined}
    >
      <div className="canvas-grid" />

      <CanvasSurface
        transform={transform}
        settledScale={settledScale}
        transformLayerRef={transformLayerRef}
        animating={animating}
        moving={moving}
        renderGroups={nodeGestures.renderGroups}
        nodes={nodes}
        edges={edges}
        rootFolder={rootFolder}
        canvasId={canvasId}
        canvasName={canvasName}
        draggingId={nodeGestures.draggingId}
        draggingIds={nodeGestures.draggingIds}
        dragPreview={nodeGestures.dragPreview}
        dragOffset={nodeGestures.dragOffset}
        resizingId={nodeGestures.resizingId}
        resizePreview={nodeGestures.resizePreview}
        selectedNodeIdSet={selectedNodeIdSet}
        selectedEdgeId={selectedEdgeId}
        selectedEdgeIds={selectedEdgeIdSet}
        highlightedId={highlightedId}
        renameSignal={renameSignal}
        externallyEditedIds={externallyEditedIds}
        remotelyEditedIds={remotelyEditedIds}
        readOnly={viewerReadOnly}
        edgeInteractionState={drawingGestures.edgeInteractionState}
        edgePreview={drawingGestures.edgePreview}
        connectHandleNodeId={drawingGestures.connectHandles.hoverNodeId}
        onConnectHandleMouseDown={drawingGestures.connectHandles.beginFromHandle}
        shapeDraft={drawingGestures.shapeDraft}
        marqueeRect={drawingGestures.marquee.rect}
        marqueeHits={drawingGestures.marquee.hits}
        snapLines={nodeGestures.snapLines}
        onDragStart={mouse.handleSurfaceDragStart}
        onResizeStart={mouse.handleSurfaceResizeStart}
        onUpdate={updateNode}
        onAutoResize={resizeNode}
        onRemove={actions.handleRemoveNode}
        onRemoveNodes={onRemoveNodesLocally}
        onSelect={handleSelectNode}
        onExportMindmapImage={actions.handleExportMindmapImage}
        onMergeMindmapTopic={onMergeMindmapTopic}
        onSplitMindmapTopic={onSplitMindmapTopic}
        onFocus={handleNodeViewportFocus}
        onReference={onPinReferenceNode}
        onAddToChat={onAddToChat}
        onAddDomSelectionToChat={onAddDomSelectionToChat}
        onSubmitDomReviewComments={onSubmitDomReviewComments}
        resolveReferenceNode={resolveReferenceNode}
        onOpenReferenceSource={onOpenReferenceSource}
        onUpdateReferenceSource={onUpdateReferenceSource}
        onUngroupSelectedGroups={actions.ungroupSelectedNodes}
        fullscreenNodeId={focus.fullscreenNodeId}
        onToggleFullscreen={focus.handleToggleFullscreen}
        onSelectEdge={(id) => {
          setSelectedEdgeId(id);
          if (id) setSelectedNodeIds([]);
        }}
        onEdgeHandleMouseDown={drawingGestures.edgeHandlers.handleEdgeHandleMouseDown}
        onEdgeBodyMouseDown={drawingGestures.edgeHandlers.handleEdgeBodyMouseDown}
        onEdgeBodyDoubleClick={drawingGestures.edgeHandlers.handleEdgeBodyDoubleClick}
        onEdgeBodyContextMenu={handleEdgeContextMenu}
        onExitFullscreen={focus.exitFullscreen}
        getAllNodes={getAllNodes}
      />

      {edgeMenu && (
        <Suspense fallback={null}>
          <EdgeContextMenu
            x={edgeMenu.x}
            y={edgeMenu.y}
            edgeId={edgeMenu.edgeId}
            onEditLabel={(id) => drawingGestures.edgeHandlers.handleEdgeBodyDoubleClick(id)}
            onEditStyle={(id) => {
              setSelectedEdgeId(id);
              setSelectedNodeIds([]);
            }}
            onDelete={(id) => { void actions.requestRemoveEdge(id); }}
            onClose={() => setEdgeMenu(null)}
          />
        </Suspense>
      )}

      {nodeMenu && (
        <Suspense fallback={null}>
          <NodeActionsMenu
            x={nodeMenu.x}
            y={nodeMenu.y}
            commands={paletteCommands}
            onClose={() => setNodeMenu(null)}
          />
        </Suspense>
      )}

      {focus.fullscreenNodeId && (
        <Suspense fallback={null}>
          <CanvasFullscreenChip
            referenceDrawerOpen={referenceDrawerOpen}
            onReferenceToggle={onReferenceToggle}
            chatPanelOpen={chatPanelOpen}
            onChatOpen={addFullscreenNodeToChat ?? onChatOpen}
            onPrevNode={focus.canStepFullscreen ? () => focus.stepFullscreen(-1) : undefined}
            onNextNode={focus.canStepFullscreen ? () => focus.stepFullscreen(1) : undefined}
            onMobileActions={
              typeof window !== 'undefined' && window.innerWidth <= 768 && focus.fullscreenNodeId
                ? () => {
                    window.dispatchEvent(
                      new CustomEvent('pulse-h5-open-node-sheet', {
                        detail: { workspaceId: canvasId, nodeId: focus.fullscreenNodeId },
                      }),
                    );
                  }
                : undefined
            }
            onExitFullscreen={focus.exitFullscreen}
          />
        </Suspense>
      )}

      {mouse.interactionShieldActive && (
        <div
          className={`canvas-interaction-shield${mouse.motionShieldOnly ? ' canvas-interaction-shield--canvas-motion' : ''}`}
          aria-hidden="true"
        />
      )}

      <Suspense fallback={null}>
        <CanvasPresenceOverlay
          canvasId={canvasId}
          selectedNodeId={selectedNodeIds[0] ?? null}
          transform={transform}
          moving={moving}
          nodesById={nodesById}
          onFollowNode={handleNodeViewportFocus}
        />
      </Suspense>

      <CanvasOverlays
        nodes={nodes}
        edgeInteractionState={drawingGestures.edgeInteractionState}
        contextMenu={viewerReadOnly ? null : ctxMenu.contextMenu}
        searchOpen={searchOpen}
        activeTool={activeTool}
        readOnly={viewerReadOnly}
        moving={moving}
        scale={moving ? settledScale : transform.scale}
        onFitAll={onFitAll}
        onSelectAll={() => {
          setSelectedNodeIds(nodes.map((node) => node.id));
          setSelectedEdgeId(null);
        }}
        chatPanelOpen={chatPanelOpen}
        onChatToggle={onChatToggle}
        referenceDrawerOpen={referenceDrawerOpen}
        onReferenceToggle={onReferenceToggle}
        onCreateNode={ctxMenu.handleCreateNode}
        canvasReferenceWorkspaces={canvasReferenceWorkspaces}
        onCreateCanvasReference={handleCreateCanvasReference}
        workspaceId={canvasId}
        onCreateDemo={handleCreateDemoCanvas}
        onCreateAgentTeam={handleCreateAgentTeam}
        onCloseContextMenu={ctxMenu.closeContextMenu}
        onOpenShortcuts={openShortcuts}
        onSetRootFolder={onSetRootFolder}
        onToolChange={setActiveTool}
        onAddNode={ctxMenu.handleToolbarAddNode}
        onResetTransform={resetTransform}
        zoom={zoom}
        paletteCommands={paletteCommands}
        onSearchSelect={handleNodeViewportFocus}
        onCloseSearch={() => setSearchOpen(false)}
        findSearch={search}
        findNodesById={nodesById}
        onFindMatchActivate={handleSearchMatchActivate}
        onConnectMouseDown={drawingGestures.edgeHandlers.handleConnectOverlayMouseDown}
        shapeToolActive={drawingGestures.shapeToolActive}
        onShapeMouseDown={drawingGestures.handleShapeOverlayMouseDown}
        selectedEdge={edges.find((edge) => edge.id === selectedEdgeId) ?? null}
        transform={transform}
        onUpdateEdge={(id, patch) => updateEdge(id, patch)}
        onRemoveEdge={(id) => { void actions.requestRemoveEdge(id); }}
        edges={edges}
        editingEdgeLabelId={editingEdgeLabelId}
        onStartEditEdgeLabel={drawingGestures.edgeHandlers.handleEdgeBodyDoubleClick}
        onCommitEditEdgeLabel={drawingGestures.edgeHandlers.handleCommitEditEdgeLabel}
        onCancelEditEdgeLabel={drawingGestures.edgeHandlers.handleCancelEditEdgeLabel}
      />

      {askNodes.length > 0 && onAskAboutNodes && (
        <Suspense fallback={null}>
          <NodeAskBar
            workspaceId={canvasId}
            selectedNodes={askNodes}
            nodes={nodes}
            transform={transform}
            onAsk={onAskAboutNodes}
          />
        </Suspense>
      )}
    </div>
  );
};
