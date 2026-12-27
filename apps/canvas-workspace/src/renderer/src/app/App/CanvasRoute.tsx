import { lazy, Suspense, type ComponentProps } from 'react';
import type { Workbench as WorkbenchComponent } from '../shell/Workbench';
import type { WorkspaceTabs as WorkspaceTabsComponent } from '../shell/WorkspaceTabs';

const WorkspaceTabs = lazy(() =>
  import('../shell/WorkspaceTabs').then((module) => ({ default: module.WorkspaceTabs })),
);
const Workbench = lazy(() =>
  import('../shell/Workbench').then((module) => ({ default: module.Workbench })),
);

type TabsProps = ComponentProps<typeof WorkspaceTabsComponent>;
type WorkbenchProps = ComponentProps<typeof WorkbenchComponent>;

export interface CanvasRouteProps {
  isMobileWeb: boolean;
  workspaces: TabsProps['workspaces'];
  folders: TabsProps['folders'];
  activeId: string;
  activeIdReady?: boolean;
  canvasHostActive: boolean;
  sidebarCollapsed: boolean;
  workbench: WorkbenchProps['controller'];
  knowledgeChatContext: WorkbenchProps['knowledgeChatContext'];
  onSelectWorkspace: WorkbenchProps['onSelectWorkspace'];
  onCreateWorkspace: TabsProps['onCreate'];
  onRenameWorkspace: TabsProps['onRename'];
  onOpenLauncher: TabsProps['onOpenLauncher'];
  onTogglePanel: TabsProps['onTogglePanel'];
  onOpenWorkspaceSettings: WorkbenchProps['onOpenWorkspaceSettings'];
  onExportWorkspace: TabsProps['onExportWorkspace'];
  onDeleteWorkspace: TabsProps['onDeleteWorkspace'];
  onRequestJoinShared: TabsProps['onRequestJoinShared'];
  onRemoveKnowledgeChatContext: WorkbenchProps['onRemoveKnowledgeChatContext'];
  onKnowledgeComposerRequestHandled: WorkbenchProps['onKnowledgeComposerRequestHandled'];
  onActivateWorkspace: WorkbenchProps['onActivateWorkspace'];
  onOpenAppSettings: WorkbenchProps['onOpenAppSettings'];
  onOpenSessionInScope: WorkbenchProps['onOpenSessionInScope'];
  onSetActiveRootFolder: WorkbenchProps['onSetActiveRootFolder'];
  onFullscreenChange: WorkbenchProps['onFullscreenChange'];
}

export function CanvasRoute({
  isMobileWeb,
  workspaces,
  folders,
  activeId,
  activeIdReady,
  canvasHostActive,
  sidebarCollapsed,
  workbench,
  knowledgeChatContext,
  onSelectWorkspace,
  onCreateWorkspace,
  onRenameWorkspace,
  onOpenLauncher,
  onTogglePanel,
  onOpenWorkspaceSettings,
  onExportWorkspace,
  onDeleteWorkspace,
  onRequestJoinShared,
  onRemoveKnowledgeChatContext,
  onKnowledgeComposerRequestHandled,
  onActivateWorkspace,
  onOpenAppSettings,
  onOpenSessionInScope,
  onSetActiveRootFolder,
  onFullscreenChange,
}: CanvasRouteProps) {
  const activeNodes = workbench.activeNodes;
  return (
    <div className="canvas-route">
      {/* Lazy to keep the startup chunk in budget; the placeholder holds the bar's height. */}
      {!isMobileWeb && (
        <Suspense fallback={<div className="canvas-route__tabs-placeholder" />}>
          <WorkspaceTabs
            workspaces={workspaces}
            folders={folders}
            activeId={activeId}
            onSelect={onSelectWorkspace}
            onCreate={onCreateWorkspace}
            onRename={onRenameWorkspace}
            onOpenLauncher={onOpenLauncher}
            panelCollapsed={
              sidebarCollapsed && (activeNodes.length > 0 || workbench.allNodes[activeId] === undefined)
            }
            onTogglePanel={onTogglePanel}
            onOpenSettings={onOpenWorkspaceSettings}
            onExportWorkspace={onExportWorkspace}
            onDeleteWorkspace={onDeleteWorkspace}
            onRequestJoinShared={onRequestJoinShared}
          />
        </Suspense>
      )}
      {/* The Library drawer and the canvas sit side by side under the tabs.
       * Workbench stays mounted on mobile so its portaled RightDock ChatPanel is ready;
       * Workbench itself lazy-loads <Canvas> only when the mobile Canvas tab opens. */}
      <div className="canvas-route__body">
        <Suspense fallback={null}>
          <Workbench
            activeWorkspaceId={activeId}
            activeIdReady={activeIdReady}
            canvasHostActive={canvasHostActive}
            workspaces={workspaces}
            controller={workbench}
            knowledgeChatContext={knowledgeChatContext}
            onRemoveKnowledgeChatContext={onRemoveKnowledgeChatContext}
            onKnowledgeComposerRequestHandled={onKnowledgeComposerRequestHandled}
            onSelectWorkspace={onSelectWorkspace}
            onActivateWorkspace={onActivateWorkspace}
            onOpenAppSettings={onOpenAppSettings}
            onOpenWorkspaceSettings={onOpenWorkspaceSettings}
            onOpenSessionInScope={onOpenSessionInScope}
            onSetActiveRootFolder={onSetActiveRootFolder}
            onFullscreenChange={onFullscreenChange}
          />
        </Suspense>
      </div>
    </div>
  );
}
