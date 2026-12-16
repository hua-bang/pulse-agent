import { useCallback, useMemo } from 'react';
import { useRightDock, useRightDockState } from '../../../../../shared/dockPort';
import {
  isDockContentTabVisible,
  isWorkspaceCanvasTabActive,
  toggleFullPageDockContentTabs,
  toggleFullPageWorkspaceCanvas,
} from '../../../../../shared/dock/dock-content-tabs';
import type { WorkspaceEntry } from '../../../../../shared/workspaces';
import { buildChatPageDockTabRefs } from '../../utils/chatPageDockTabs';

interface Options {
  workspaceId?: string;
  allWorkspaces: WorkspaceEntry[];
  railCollapsed: boolean;
  onToggleRail: () => void;
}

/** Owns the full-page Chat topbar's RightDock tab and workspace-canvas toggles. */
export const useChatPageDockControls = ({
  workspaceId,
  allWorkspaces,
  railCollapsed,
  onToggleRail,
}: Options) => {
  const dock = useRightDock();
  const dockState = useRightDockState();
  const dockTabsVisible = isDockContentTabVisible(dockState);
  const dockTabs = useMemo(() => buildChatPageDockTabRefs(dockState), [dockState]);
  const workspaceTitle = workspaceId
    ? allWorkspaces.find((workspace) => workspace.id === workspaceId)?.name ?? workspaceId
    : undefined;

  const handleToggleDockTabs = useCallback(() => {
    if (!dockTabsVisible && !railCollapsed) onToggleRail();
    toggleFullPageDockContentTabs(
      dockState,
      workspaceId && workspaceTitle ? { id: workspaceId, title: workspaceTitle } : undefined,
      dock,
    );
  }, [dock, dockState, dockTabsVisible, onToggleRail, railCollapsed, workspaceId, workspaceTitle]);

  const canvasTabActive = isWorkspaceCanvasTabActive(dockState, workspaceId);
  const handleToggleWorkspaceCanvas = useCallback(() => {
    if (!workspaceId || !workspaceTitle) return;
    if (!canvasTabActive && !dockTabsVisible && !railCollapsed) onToggleRail();
    toggleFullPageWorkspaceCanvas(dockState, { id: workspaceId, title: workspaceTitle }, dock);
  }, [canvasTabActive, dock, dockState, dockTabsVisible, onToggleRail, railCollapsed, workspaceId, workspaceTitle]);

  return {
    dockTabs,
    dockTabsVisible,
    canvasTabActive,
    handleToggleDockTabs,
    handleToggleWorkspaceCanvas,
  };
};
