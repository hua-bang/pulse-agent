/**
 * Pure per-workspace terminal-tab transitions for the dock store. Each
 * function returns the next workspace record plus the top-level `DockState`
 * patch it implies (or null for a no-op); `DockStore` only commits them.
 */
import { CHAT_TAB_ID, terminalTabId } from '../../../../../shared/dock/dock-tab-ids';
import { getComparisonSurvivorId } from '../../../../../shared/dock/dock-split-state';
import type { DockState, DockTerminalTab, DockTerminalWorkspaceState } from './dock-types';

const EMPTY_TERMINAL_TABS: DockTerminalTab[] = [];

export interface TerminalCommit {
  workspace: DockTerminalWorkspaceState;
  patch: Partial<DockState>;
}

const createTerminalTab = (workspace: DockTerminalWorkspaceState): DockTerminalTab => ({
  id: terminalTabId(workspace.nextOrdinal),
  ordinal: workspace.nextOrdinal,
});

/** The terminal a workspace would show right now, if it has one. */
const currentTerminalId = (workspace: DockTerminalWorkspaceState): string | undefined => (
  workspace.activeTabId && workspace.tabs.some((tab) => tab.id === workspace.activeTabId)
    ? workspace.activeTabId
    : workspace.tabs[0]?.id
);

/** Resolve a workspace record without allocating state into the store. */
export function terminalWorkspaceFor(
  workspaces: DockState['terminalTabsByWorkspace'],
  workspaceId: string,
): DockTerminalWorkspaceState {
  return workspaces[workspaceId] ?? {
    tabs: EMPTY_TERMINAL_TABS,
    activeTabId: undefined,
    nextOrdinal: 1,
  };
}

/** Project the active workspace's terminal record onto the legacy top-level fields. */
export function projectTerminalWorkspace(
  workspaces: DockState['terminalTabsByWorkspace'],
  workspaceId: string,
): Pick<DockState, 'terminalTabs' | 'activeTerminalTabId' | 'nextTerminalOrdinal' | 'terminalOpen'> {
  const workspace = workspaces[workspaceId];
  const tabs = workspace?.tabs ?? EMPTY_TERMINAL_TABS;
  const activeTerminalTabId = workspace?.activeTabId
    && tabs.some((tab) => tab.id === workspace.activeTabId)
    ? workspace.activeTabId
    : tabs[0]?.id;
  return {
    terminalTabs: tabs,
    activeTerminalTabId,
    nextTerminalOrdinal: workspace?.nextOrdinal ?? 1,
    terminalOpen: tabs.length > 0,
  };
}

/** Focus the workspace's terminal, creating the first one if there is none. */
export function openTerminalCommit(
  state: DockState,
  workspace: DockTerminalWorkspaceState,
): TerminalCommit | null {
  const existingId = currentTerminalId(workspace);
  if (existingId) {
    if (state.expanded && state.activeTabId === existingId) return null;
    return {
      workspace: { ...workspace, activeTabId: existingId },
      patch: { expanded: true, activeTabId: existingId },
    };
  }
  const tab = createTerminalTab(workspace);
  return {
    workspace: { tabs: [tab], activeTabId: tab.id, nextOrdinal: workspace.nextOrdinal + 1 },
    patch: { activeTabId: tab.id, expanded: true },
  };
}

export function newTerminalCommit(workspace: DockTerminalWorkspaceState): TerminalCommit {
  const tab = createTerminalTab(workspace);
  return {
    workspace: {
      tabs: [...workspace.tabs, tab],
      activeTabId: tab.id,
      nextOrdinal: workspace.nextOrdinal + 1,
    },
    patch: { activeTabId: tab.id, expanded: true },
  };
}

export interface WorkerTerminalTabInput {
  dispatchId: string;
  ptySessionId: string;
  agentType: string;
  title?: string;
  cwd?: string;
  cliSessionId?: string;
}

/** Attach or focus a DockTerminalTab bound to a backend-dispatched worker PTY. */
export function openWorkerTerminalCommit(
  state: DockState,
  workspace: DockTerminalWorkspaceState,
  worker: WorkerTerminalTabInput,
): TerminalCommit | null {
  const existing = workspace.tabs.find((tab) => tab.externalPtySessionId === worker.ptySessionId);
  if (existing) {
    if (state.expanded && state.activeTabId === existing.id) return null;
    return {
      workspace: { ...workspace, activeTabId: existing.id },
      patch: { expanded: true, activeTabId: existing.id },
    };
  }
  const tab: DockTerminalTab = {
    id: terminalTabId(workspace.nextOrdinal),
    ordinal: workspace.nextOrdinal,
    title: worker.title || worker.dispatchId,
    agentType: worker.agentType,
    cwd: worker.cwd,
    externalPtySessionId: worker.ptySessionId,
    cliSessionId: worker.cliSessionId,
    dispatchId: worker.dispatchId,
  };
  return {
    workspace: {
      tabs: [...workspace.tabs, tab],
      activeTabId: tab.id,
      nextOrdinal: workspace.nextOrdinal + 1,
    },
    patch: { activeTabId: tab.id, expanded: true },
  };
}

export function closeTerminalCommit(
  state: DockState,
  workspace: DockTerminalWorkspaceState,
  id: string,
): TerminalCommit | null {
  const index = workspace.tabs.findIndex((tab) => tab.id === id);
  if (index === -1) return null;
  const tabs = workspace.tabs.filter((tab) => tab.id !== id);
  const closingActive = state.activeTabId === id;
  const comparisonSurvivorId = getComparisonSurvivorId(state, id);
  const activeTerminalTabId = tabs[Math.min(index, tabs.length - 1)]?.id ?? tabs[tabs.length - 1]?.id;
  const activeTabId = closingActive
    ? (comparisonSurvivorId ?? activeTerminalTabId ?? state.tabs[0]?.id ?? CHAT_TAB_ID)
    : state.activeTabId;
  return {
    workspace: { tabs, activeTabId: activeTerminalTabId, nextOrdinal: workspace.nextOrdinal },
    patch: {
      activeTabId,
      ...(state.splitTabIds?.includes(id) ? { splitTabIds: undefined } : {}),
      expanded: closingActive
        && !state.splitTabIds?.includes(id)
        && tabs.length === 0
        && state.tabs.length === 0
        ? false
        : state.expanded,
      ...(activeTabId === CHAT_TAB_ID ? { chatUnread: false } : {}),
    },
  };
}

/** Record the shell's folder; a restored tab starts its new shell there. */
export function terminalCwdCommit(
  workspace: DockTerminalWorkspaceState,
  id: string,
  cwd: string,
): TerminalCommit | null {
  const tab = workspace.tabs.find((item) => item.id === id);
  if (!cwd || !tab || tab.cwd === cwd) return null;
  return {
    workspace: {
      ...workspace,
      tabs: workspace.tabs.map((item) => (item.id === id ? { ...item, cwd } : item)),
    },
    patch: {},
  };
}

export function renameTerminalCommit(
  workspace: DockTerminalWorkspaceState,
  id: string,
  title: string,
): TerminalCommit | null {
  const trimmed = title.trim();
  if (!trimmed) return null;
  const tab = workspace.tabs.find((item) => item.id === id);
  if (!tab || tab.title === trimmed) return null;
  return {
    workspace: {
      ...workspace,
      tabs: workspace.tabs.map((item) => (item.id === id ? { ...item, title: trimmed } : item)),
    },
    patch: {},
  };
}
