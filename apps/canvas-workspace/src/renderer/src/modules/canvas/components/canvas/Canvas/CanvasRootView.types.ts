import type { RefObject } from 'react';
import type { CanvasEdge, CanvasNode } from '../../../../../types';
import type { MergeMindmapTopicRequest } from '../../../mindmap/transfer';
import type { useCanvasContextMenu } from './hooks/useCanvasContextMenu';
import type { useCanvasDrawingGestures } from './hooks/useCanvasDrawingGestures';
import type { useCanvasFocusMode } from './hooks/useCanvasFocusMode';
import type { useCanvasMouseHandlers } from './hooks/useCanvasMouseHandlers';
import type { useCanvasNodeActions } from './hooks/useCanvasNodeActions';
import type { useCanvasNodeGestures } from './hooks/useCanvasNodeGestures';
import type { useCanvasPaletteCommands } from './hooks/useCanvasPaletteCommands';
import type { useCanvasSearch } from '../../../runtime/useCanvasSearch';
import type { CanvasZoomControls } from '../../../runtime/useCanvasZoomControls';
import type { CanvasProps } from './types';
import type { WorkspaceEntry } from '../../../../../shared/workspaces';

export type CanvasRootViewProps = Pick<
  CanvasProps,
  | 'canvasId'
  | 'canvasName'
  | 'rootFolder'
  | 'chatPanelOpen'
  | 'onChatToggle'
  | 'onChatOpen'
  | 'referenceDrawerOpen'
  | 'onReferenceToggle'
  | 'onPinReferenceNode'
  | 'onAddToChat'
  | 'onAddDomSelectionToChat'
  | 'onSubmitDomReviewComments'
  | 'onAskAboutNodes'
  | 'resolveReferenceNode'
  | 'onOpenReferenceSource'
  | 'onUpdateReferenceSource'
  | 'onSetRootFolder'
> & {
  actions: ReturnType<typeof useCanvasNodeActions>;
  activeTool: string;
  animating: boolean;
  containerRef: RefObject<HTMLDivElement>;
  ctxMenu: ReturnType<typeof useCanvasContextMenu>;
  nodeGestures: ReturnType<typeof useCanvasNodeGestures>;
  drawingGestures: ReturnType<typeof useCanvasDrawingGestures>;
  edges: CanvasEdge[];
  editingEdgeLabelId: string | null;
  externallyEditedIds: Set<string>;
  remotelyEditedIds?: Set<string>;
  findNodesById: Map<string, CanvasNode>;
  focus: ReturnType<typeof useCanvasFocusMode>;
  getAllNodes: () => CanvasNode[];
  handleNodeViewportFocus: (node: CanvasNode) => void;
  handleCreateAgentTeam?: () => void;
  handleCreateDemoCanvas?: () => void;
  /** Other workspaces offered by the menu's canvas reference entry. */
  canvasReferenceWorkspaces?: WorkspaceEntry[];
  handleCreateCanvasReference: (workspaceId: string) => void;
  handleSearchMatchActivate: (node: CanvasNode) => void;
  handleSelectNode: (id: string, mods?: { shift?: boolean; meta?: boolean }) => void;
  handleWheel: (event: React.WheelEvent) => void;
  highlightedId: string | null;
  renameSignal?: { nodeId: string; token: number } | null;
  loaded: boolean;
  /** The last read failed. The canvas is not still loading. */
  loadFailed: boolean;
  /** Re-run the failed read. Does not flush a save. */
  onRetryLoad: () => void;
  mouse: ReturnType<typeof useCanvasMouseHandlers>;
  moving: boolean;
  nodes: CanvasNode[];
  nodesById: Map<string, CanvasNode>;
  onFitAll?: () => void;
  openShortcuts: () => void;
  paletteCommands: ReturnType<typeof useCanvasPaletteCommands>;
  resetTransform: () => void;
  resizeNode: (id: string, width: number, height: number, x?: number, y?: number) => void;
  settledScale: number;
  search: ReturnType<typeof useCanvasSearch>;
  searchOpen: boolean;
  selectedEdgeId: string | null;
  selectedEdgeIdSet?: ReadonlySet<string>;
  selectedNodeIdSet: Set<string>;
  selectedNodeIds: string[];
  setActiveTool: (tool: string) => void;
  setSearchOpen: (open: boolean) => void;
  setSelectedEdgeId: (id: string | null) => void;
  setSelectedNodeIds: (ids: string[]) => void;
  transform: { x: number; y: number; scale: number };
  transformLayerRef: RefObject<HTMLDivElement>;
  updateEdge: (id: string, patch: Partial<CanvasEdge>) => void;
  updateNode: (id: string, patch: Partial<CanvasNode>) => void;
  /** Zoom chip commands: step, presets, and fit to all or the selection. */
  zoom: CanvasZoomControls;
  onRemoveNodesLocally: (ids: string[]) => void;
  onMergeMindmapTopic: (request: MergeMindmapTopicRequest) => boolean;
  onSplitMindmapTopic: (
    sourceNodeId: string,
    sourceTopicId: string,
    clientX: number,
    clientY: number,
  ) => boolean;
};
