import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { CanvasEdge, CanvasNode, CanvasTransform } from '../../../../../types';
import { ChatFloatingButton } from '../../../../chat/floating';
import type { EdgeInteractionState } from '../../../runtime/useEdgeInteraction';
import { applyEdgeInteractionPreview } from '../CanvasEdgesLayer';
import { EdgeLabel } from '../EdgeLabel';
import { FloatingToolbar } from '../FloatingToolbar';
import { ZoomIndicator } from '../ZoomIndicator';
import { toggleMinimap, useMinimapOpen } from '../../../runtime/minimapPreference';
import { ZOOM_BUTTON_STEP } from '../../../runtime/useCanvasZoomControls';
import { isMobileWebViewport } from '../../../../../shared/canvasMotion';
import { H5_CANVAS_ZOOM_EVENT, type H5CanvasZoomAction } from '../../../../../platform/web-host/types';
import { useI18n } from '../../../../../i18n';
import { formatShortcutId } from '../../../../../shortcuts/registry';
import type { CanvasOverlaysProps } from './CanvasOverlays.types';

const CanvasEmptyHint = lazy(() =>
  import('../CanvasEmptyHint').then((module) => ({ default: module.CanvasEmptyHint })),
);
const CommandPalette = lazy(() =>
  import('../CommandPalette').then((module) => ({ default: module.CommandPalette })),
);
const SearchBar = lazy(() =>
  import('../SearchBar').then((module) => ({ default: module.SearchBar })),
);
// The create menu only mounts on right-click, so it stays out of the entry chunk.
const NodeContextMenu = lazy(() =>
  import('../NodeContextMenu').then((module) => ({ default: module.NodeContextMenu })),
);
const EdgeStylePanel = lazy(() =>
  import('../EdgeStylePanel').then((module) => ({ default: module.EdgeStylePanel })),
);
// Off by default, so most sessions never load it.
const CanvasMinimap = lazy(() =>
  import('../CanvasMinimap').then((module) => ({ default: module.CanvasMinimap })),
);

export const projectEdgeOverlayGeometry = (
  edges: CanvasEdge[] | undefined,
  selectedEdge: CanvasEdge | null | undefined,
  interactionState: EdgeInteractionState | null | undefined,
): { edges: CanvasEdge[] | undefined; selectedEdge: CanvasEdge | null | undefined } => {
  let changed = false;
  const projected = edges?.map((edge) => {
    const next = applyEdgeInteractionPreview(edge, interactionState);
    if (next !== edge) changed = true;
    return next;
  });
  const renderedEdges = changed ? projected : edges;
  const renderedSelectedEdge = selectedEdge
    ? renderedEdges?.find((edge) => edge.id === selectedEdge.id)
      ?? applyEdgeInteractionPreview(selectedEdge, interactionState)
    : selectedEdge;
  return { edges: renderedEdges, selectedEdge: renderedSelectedEdge };
};

export const shouldRenderEdgeLabels = ({
  moving,
  editingEdgeLabelId,
}: {
  moving: boolean;
  editingEdgeLabelId?: string | null;
}): boolean => !moving || editingEdgeLabelId != null;

export const shouldRenderEdgeStylePanel = (moving: boolean): boolean => !moving;

export const CanvasOverlays = ({
  nodes,
  contextMenu,
  searchOpen,
  activeTool,
  readOnly = false,
  moving = false,
  scale,
  onFitAll,
  onSelectAll,
  chatPanelOpen,
  onChatToggle,
  referenceDrawerOpen,
  onReferenceToggle,
  onCreateNode,
  canvasReferenceWorkspaces,
  onCreateCanvasReference,
  workspaceId,
  onCreateDemo,
  onCreateAgentTeam,
  onCloseContextMenu,
  onOpenShortcuts,
  onSetRootFolder,
  onToolChange,
  onAddNode,
  onResetTransform,
  zoom,
  paletteCommands,
  onSearchSelect,
  onCloseSearch,
  findSearch,
  findNodesById,
  onFindMatchActivate,
  onConnectMouseDown,
  shapeToolActive,
  onShapeMouseDown,
  selectedEdge,
  edgeInteractionState,
  transform,
  onUpdateEdge,
  onRemoveEdge,
  edges,
  editingEdgeLabelId,
  onStartEditEdgeLabel,
  onCommitEditEdgeLabel,
  onCancelEditEdgeLabel,
}: CanvasOverlaysProps) => {
  const { t } = useI18n();
  const [nextSteps, setNextSteps] = useState<('file' | 'agent')[]>([]);
  const minimapOpen = useMinimapOpen();
  const bottomChromeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onH5Zoom = (event: Event) => {
      if (!isMobileWebViewport()) return;
      const host = bottomChromeRef.current?.closest('.canvas-host');
      if (host && host.getAttribute('data-active') === 'off') return;
      const action = (event as CustomEvent<{ action?: H5CanvasZoomAction }>).detail?.action;
      if (action === 'zoom-in') zoom?.zoomBy(ZOOM_BUTTON_STEP);
      else if (action === 'zoom-out') zoom?.zoomBy(1 / ZOOM_BUTTON_STEP);
      else if (action === 'fit-all') onFitAll?.();
      else if (action === 'reset-100') {
        if (zoom) zoom.zoomTo(1);
        else onResetTransform();
      }
    };
    window.addEventListener(H5_CANVAS_ZOOM_EVENT, onH5Zoom);
    return () => window.removeEventListener(H5_CANVAS_ZOOM_EVENT, onH5Zoom);
  }, [onFitAll, onResetTransform, zoom]);
  const renderEdgeLabels = shouldRenderEdgeLabels({ moving, editingEdgeLabelId });
  const renderEdgeStylePanel = shouldRenderEdgeStylePanel(moving);
  const overlayEdges = useMemo(
    () => projectEdgeOverlayGeometry(edges, selectedEdge, edgeInteractionState),
    [edgeInteractionState, edges, selectedEdge],
  );

  // The compact next-steps bar sits in the bottom chrome, so it never
  // covers new nodes near the top of the view or the find bar.
  const emptyHint = (
    <CanvasEmptyHint
      compact={nodes.length > 0}
      completedTypes={nextSteps}
      onDismiss={() => setNextSteps([])}
      onCreateNode={(type) => {
        if (type === 'file') {
          onAddNode(type, {
            focusEditor: true,
            fileName: t('canvas.empty.briefTitle'),
            fileContent: t('canvas.empty.briefTemplate'),
            nodePatch: {
              title: t('canvas.empty.briefTitle'),
              data: { filePath: '', content: t('canvas.empty.briefTemplate') },
            },
          });
        } else {
          onAddNode(type);
        }
        setNextSteps((current) => current.includes(type) ? current : [...current, type]);
      }}
      onCreateDemo={onCreateDemo}
      onOpenShortcuts={onOpenShortcuts}
      onSetRootFolder={onSetRootFolder}
    />
  );

  return (
    <>
      {nodes.length === 0 && !contextMenu && (
        <Suspense fallback={null}>{emptyHint}</Suspense>
      )}

      {contextMenu && (
        <Suspense fallback={null}>
          {/* A connect-drop menu only offers node types the new edge can
            target; canvas-wide actions would just drop the edge's end. */}
          <NodeContextMenu
            x={contextMenu.screenX}
            y={contextMenu.screenY}
            onCreate={onCreateNode}
            canvasReferenceWorkspaces={contextMenu.connectFrom ? undefined : canvasReferenceWorkspaces}
            onCreateCanvasReference={onCreateCanvasReference}
            workspaceId={workspaceId}
            hideTerminal={Boolean(contextMenu.connectFrom)}
            onSelectAll={nodes.length > 0 && !contextMenu.connectFrom ? onSelectAll : undefined}
            onFitAll={nodes.length > 0 && !contextMenu.connectFrom ? onFitAll : undefined}
            onClose={onCloseContextMenu}
          />
        </Suspense>
      )}

      {/* Full-canvas overlay active only in Connect mode. It intercepts
        pointer events above nodes so mousedown on any location — node
        or blank — begins an edge draft instead of a node drag. The
        FloatingToolbar renders AFTER this element and has its own
        position/z-index, so mode switching still works while this is
        mounted. */}
      {activeTool === 'connect' && (
        <div
          className="canvas-connect-overlay"
          style={{
            position: 'absolute',
            inset: 0,
            cursor: 'crosshair',
            // Slightly below the zero-indexed floating toolbar
            // (`.floating-toolbar` has its own z-index for chrome) but
            // above nodes inside `.canvas-transform`.
            zIndex: 5,
          }}
          onMouseDown={onConnectMouseDown}
        />
      )}

      {/* Drag-to-draw overlay for shape tools. Same layering trick as the
        connect overlay so a drag that starts over an existing node still
        creates a shape rather than selecting the node underneath. */}
      {shapeToolActive && (
        <div
          className="canvas-shape-overlay"
          style={{
            position: 'absolute',
            inset: 0,
            cursor: 'crosshair',
            zIndex: 5,
          }}
          onMouseDown={onShapeMouseDown}
        />
      )}

      {renderEdgeStylePanel && overlayEdges.selectedEdge && onUpdateEdge && onRemoveEdge && (
        <Suspense fallback={null}>
          <EdgeStylePanel
            edge={overlayEdges.selectedEdge}
            nodes={nodes}
            transform={transform}
            onUpdate={onUpdateEdge}
            onRemove={onRemoveEdge}
          />
        </Suspense>
      )}

      {/* Edge labels. Rendered for every edge that either carries a
        non-empty label or is currently in edit mode. The edit-mode check
        lets us open the input on a freshly-dbl-clicked unlabeled edge
        without first persisting an empty string. */}
      {renderEdgeLabels && overlayEdges.edges && onStartEditEdgeLabel && onCommitEditEdgeLabel && onCancelEditEdgeLabel &&
        overlayEdges.edges
          .filter((edge) => (edge.label && edge.label.length > 0) || editingEdgeLabelId === edge.id)
          .map((edge) => (
            <EdgeLabel
              key={edge.id}
              edge={edge}
              nodes={nodes}
              transform={transform}
              isEditing={editingEdgeLabelId === edge.id}
              onStartEdit={onStartEditEdgeLabel}
              onCommit={onCommitEditEdgeLabel}
              onCancel={onCancelEditEdgeLabel}
            />
          ))}

      <div
        ref={bottomChromeRef}
        className={[
          'canvas-bottom-chrome',
          moving ? 'canvas-bottom-chrome--moving' : '',
        ].filter(Boolean).join(' ')}
      >
        {/* Selection toolbar hidden for now (product call on 2026-07-27);
          selection-related props above stay wired for a future re-enable. */}
        {!readOnly && (
          <FloatingToolbar
            activeTool={activeTool}
            onToolChange={onToolChange}
            onAddNode={onAddNode}
            onCreateAgentTeam={onCreateAgentTeam}
            referenceDrawerOpen={referenceDrawerOpen}
            onReferenceToggle={onReferenceToggle}
          />
        )}
        <div className="canvas-bottom-chrome__left">
          <ZoomIndicator
            scale={scale}
            onReset={onResetTransform}
            onFitAll={onFitAll}
            onZoomBy={zoom?.zoomBy}
            onZoomTo={zoom?.zoomTo}
            onFitSelection={zoom?.fitSelection}
            onToggleMinimap={zoom ? toggleMinimap : undefined}
            minimapOpen={minimapOpen}
          />
          {nodes.length > 0 && nextSteps.length > 0 && (
            <Suspense fallback={null}>{emptyHint}</Suspense>
          )}
        </div>
        <div className="canvas-bottom-chrome__right">
          {onChatToggle && !chatPanelOpen && (() => {
            const chatToggleLabel = `${t('canvas.toolbar.toggleChat')} (${formatShortcutId('canvas.toggleChatPanel')})`;
            return (
              <ChatFloatingButton
                active={false}
                onClick={onChatToggle}
                title={chatToggleLabel}
                ariaLabel={chatToggleLabel}
              />
            );
          })()}
        </div>
      </div>

      {minimapOpen && zoom && nodes.length > 0 && (
        <Suspense fallback={null}>
          <CanvasMinimap
            nodes={nodes}
            transform={transform}
            viewport={zoom.getViewportSize()}
            onCenterOn={zoom.centerOn}
          />
        </Suspense>
      )}

      {searchOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            nodes={nodes}
            commands={paletteCommands}
            onSelectNode={onSearchSelect}
            onClose={onCloseSearch}
          />
        </Suspense>
      )}

      {findSearch.open && (
        <Suspense fallback={null}>
          <SearchBar
            search={findSearch}
            nodesById={findNodesById}
            onActivateMatch={onFindMatchActivate}
          />
        </Suspense>
      )}
    </>
  );
};
