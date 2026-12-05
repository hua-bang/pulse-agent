import { lazy, Suspense } from 'react';
import type {
  AgentContextDomReviewComment,
  AgentContextDomSelectionRef,
  CanvasNode,
} from '../../../../../../types';
import type { ChatDeliveryReceipt } from '../../../../../chat';
import { DynamicAppNodeBody } from '../../../node-bodies/DynamicAppNodeBody';
import { PluginNodeBody } from '../../../node-bodies/PluginNodeBody';
import { CanvasErrorBoundary, NodeBodyErrorFallback } from '../../CanvasErrorBoundary';
import { isMobileWebViewport } from '../../../../../../shared/canvasMotion';
import './index.css';

const AgentNodeBody = lazy(() => import('../../../../../coding-agent/surface')
  .then((module) => ({ default: module.AgentNodeBody })));
const FileNodeBody = lazy(() => import('../../../node-bodies/FileNodeBodyLazy')
  .then((module) => ({ default: module.FileNodeBodyLazy })));
const FrameNodeBody = lazy(() => import('../../../node-bodies/FrameNodeBody')
  .then((module) => ({ default: module.FrameNodeBody })));
const IframeNodeBody = lazy(() => import('../../../node-bodies/IframeNodeBody')
  .then((module) => ({ default: module.IframeNodeBody })));
const TerminalNodeBody = lazy(() => import('../../../node-bodies/TerminalNodeBody')
  .then((module) => ({ default: module.TerminalNodeBody })));
const TextNodeBody = lazy(() => import('../../../node-bodies/TextNodeBodyLazy')
  .then((module) => ({ default: module.TextNodeBodyLazy })));

interface Props {
  node: CanvasNode;
  getAllNodes?: () => CanvasNode[];
  rootFolder?: string;
  workspaceId?: string;
  workspaceName?: string;
  onUpdate: (id: string, patch: Partial<CanvasNode>, options?: { history?: boolean }) => void | Promise<void>;
  onRemoveNodes?: (ids: string[]) => void;
  onSelect: (id: string, mods?: { shift?: boolean; meta?: boolean }) => void;
  onDragStart: (event: React.MouseEvent, node: CanvasNode) => void;
  onAddDomSelectionToChat?: (
    selection: AgentContextDomSelectionRef,
  ) => Promise<ChatDeliveryReceipt>;
  onSubmitDomReviewComments?: (
    comments: AgentContextDomReviewComment[],
  ) => Promise<boolean>;
  isSelected: boolean;
  renameToken?: number;
  isResizing: boolean;
  renderFullFileBody: boolean;
  readOnly: boolean;
}

const MobilePtyPlaceholder = ({ node }: { node: CanvasNode }) => (
  <div className="canvas-node-mobile-placeholder">
    <div className="canvas-node-mobile-placeholder__badge">
      {node.type === 'terminal' ? 'TERMINAL' : 'AGENT'}
    </div>
    <div className="canvas-node-mobile-placeholder__title">{node.title || node.type}</div>
    <div className="canvas-node-mobile-placeholder__hint">点击卡片展开交互</div>
  </div>
);

export const CanvasNodeBody = ({
  node,
  getAllNodes,
  rootFolder,
  workspaceId,
  workspaceName,
  onUpdate,
  onRemoveNodes,
  onSelect,
  onDragStart,
  onAddDomSelectionToChat,
  onSubmitDomReviewComments,
  isSelected,
  renameToken,
  isResizing,
  renderFullFileBody,
  readOnly,
}: Props) => {
  const mobileWeb = (typeof __PULSE_WEB_HOST__ === 'undefined' || __PULSE_WEB_HOST__) && isMobileWebViewport();
  return (
    // The header stays usable when the body throws or its chunk fails to load,
    // so the node can still be moved, retried, or removed.
    <CanvasErrorBoundary
      scope={`node-body:${node.id}`}
      fallback={(retry) => <NodeBodyErrorFallback onRetry={retry} />}
    >
      <Suspense fallback={null}>
        {node.type === 'file' ? (
          <FileNodeBody
            node={node}
            onUpdate={onUpdate}
            workspaceId={workspaceId}
            getAllNodes={getAllNodes}
            readOnly={readOnly}
            renderFullEditor={renderFullFileBody}
          />
        ) : node.type === 'terminal' ? (
          mobileWeb && !isSelected ? (
            <MobilePtyPlaceholder node={node} />
          ) : (
            <TerminalNodeBody
              node={node}
              getAllNodes={getAllNodes}
              rootFolder={rootFolder}
              workspaceId={workspaceId}
              workspaceName={workspaceName}
              onUpdate={onUpdate}
              readOnly={readOnly}
            />
          )
        ) : node.type === 'frame' || node.type === 'group' ? (
          <FrameNodeBody
            node={node}
            getAllNodes={getAllNodes}
            onUpdate={onUpdate}
            onRemoveNodes={onRemoveNodes}
            rootFolder={rootFolder}
            workspaceId={workspaceId}
            workspaceName={workspaceName}
            readOnly={readOnly}
          />
        ) : node.type === 'text' ? (
          <TextNodeBody
            node={node}
            onUpdate={onUpdate}
            isSelected={isSelected}
            editRequest={renameToken}
            isResizing={isResizing}
            onSelect={onSelect}
            onDragStart={onDragStart}
            readOnly={readOnly}
          />
        ) : node.type === 'iframe' ? (
          <IframeNodeBody
            node={node}
            workspaceId={workspaceId}
            onUpdate={onUpdate}
            isResizing={isResizing}
            onAddDomSelectionToChat={onAddDomSelectionToChat}
            onSubmitDomReviewComments={onSubmitDomReviewComments}
            readOnly={readOnly}
          />
        ) : node.type === 'dynamic-app' ? (
          <DynamicAppNodeBody
            node={node}
            workspaceId={workspaceId}
            onUpdate={onUpdate}
            isResizing={isResizing}
            readOnly={readOnly}
          />
        ) : node.type === 'plugin' ? (
          <PluginNodeBody
            node={node}
            workspaceId={workspaceId}
            workspaceName={workspaceName}
            onUpdate={onUpdate}
            isSelected={isSelected}
            readOnly={readOnly}
          />
        ) : mobileWeb && !isSelected ? (
          <MobilePtyPlaceholder node={node} />
        ) : (
          <AgentNodeBody
            node={node}
            getAllNodes={getAllNodes}
            rootFolder={rootFolder}
            workspaceId={workspaceId}
            workspaceName={workspaceName}
            onUpdate={onUpdate}
            readOnly={readOnly}
          />
        )}
      </Suspense>
    </CanvasErrorBoundary>
  );
};
