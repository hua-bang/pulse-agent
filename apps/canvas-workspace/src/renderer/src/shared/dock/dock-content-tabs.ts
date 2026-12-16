import { CHAT_TAB_ID, canvasPreviewTabId, isTerminalTabId } from './dock-tab-ids';
import type { DockState } from '../dockTypes';

/**
 * "Content tabs" = the link / artifact / node-detail / canvas-preview tabs in
 * `state.tabs`. They are the only dock panes a full-page chat route can show:
 * that route hides the pinned Pulse AI tab (`isDockChatTabEnabled`) and
 * terminal tabs ride along with it.
 */
export const hasDockContentTabs = (state: DockState): boolean => state.tabs.length > 0;

/** Whether a content tab is on screen right now. */
export const isDockContentTabVisible = (state: DockState): boolean => (
  state.expanded
  && hasDockContentTabs(state)
  && state.activeTabId !== CHAT_TAB_ID
  && !isTerminalTabId(state.activeTabId)
);

/**
 * Show/hide the dock's content tabs from a surface that owns no chat tab.
 *
 * `openChat`/`toggleChat` are useless there — the tab they target is hidden by
 * the route — so a full-page chat needs its own switch that only ever moves
 * between "content tab shown" and "dock collapsed". An active pointer left on
 * the chat or a terminal tab counts as hidden, not as something to collapse:
 * the route guard in `RightDock` is what re-points it at a content tab, and
 * collapsing instead would make the first click look like a no-op.
 */
export const getToggleContentTabsPatch = (state: DockState): Partial<DockState> | undefined => {
  if (!hasDockContentTabs(state)) return undefined;
  if (isDockContentTabVisible(state)) return { expanded: false };
  const activeIsContentTab = state.tabs.some((tab) => tab.id === state.activeTabId);
  return {
    expanded: true,
    activeTabId: activeIsContentTab ? state.activeTabId : state.tabs[0].id,
  };
};

/**
 * Whether `workspaceId`'s own canvas could be opened as a fresh content tab
 * right now, as a default read-only preview (`RightDockContext.openCanvasPreview`).
 * The dedicated AI Chat host may then offer an explicit edit mode; other
 * hosts never do.
 * False when there's no workspace to preview (global chat, a scheduled task)
 * or that canvas is already live in the main Workbench — previewing it
 * there too would show two copies of the same editable state. Same
 * constraint `DockCreationControls`' workspace picker enforces.
 *
 * A workspace-scoped page with zero content tabs isn't truly "nothing to
 * show": its own canvas is one click away. Callers use this to keep the
 * dock-tabs toggle usable instead of dead-ending on an empty tab strip.
 */
export const canPreviewWorkspaceCanvas = (
  state: DockState,
  workspaceId: string | undefined,
): boolean => workspaceId != null && !state.mountedWorkspaceIds.has(workspaceId);

interface FullPageDockActions {
  openCanvasPreview: (workspaceId: string, title: string) => boolean;
  newLink: () => void;
  toggleContentTabs: () => void;
  collapse?: () => void;
}

/** Whether a workspace's canvas tab is currently active and visible in the dock. */
export const isWorkspaceCanvasTabActive = (
  state: DockState,
  workspaceId: string | undefined,
): boolean => Boolean(
  workspaceId && state.expanded && state.activeTabId === canvasPreviewTabId(workspaceId),
);

/** Toggle or focus a workspace's live canvas directly inside RightDock from /chat. */
export const toggleFullPageWorkspaceCanvas = (
  state: DockState,
  workspace: { id: string; title: string },
  actions: Pick<FullPageDockActions, 'openCanvasPreview' | 'collapse'>,
): void => {
  if (isWorkspaceCanvasTabActive(state, workspace.id)) {
    actions.collapse?.();
    return;
  }
  actions.openCanvasPreview(workspace.id, workspace.title);
};

/** Execute the always-actionable full-page chat dock control. */
export const toggleFullPageDockContentTabs = (
  state: DockState,
  workspace: { id: string; title: string } | undefined,
  actions: FullPageDockActions,
): void => {
  if (hasDockContentTabs(state)) {
    actions.toggleContentTabs();
    return;
  }
  if (workspace && canPreviewWorkspaceCanvas(state, workspace.id)) {
    if (actions.openCanvasPreview(workspace.id, workspace.title)) return;
  }
  actions.newLink();
};
