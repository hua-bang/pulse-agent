import type { AgentContextTabRef } from '../../types';
import type { DockState, DockTerminalTab } from '../dockTypes';
import { TERMINAL_TAB_ID } from './dock-tab-ids';
import { isDockTabPresented } from './dock-split-state';

/**
 * The PTY session id a workspace terminal tab writes to. Mirrors the mapping
 * in WorkspaceTerminalDock so terminal-tab reads (`dock_read_tab`) hit the
 * right scrollback buffer: the primary tab has no ordinal suffix.
 */
export function terminalSessionId(workspaceId: string, terminalTabId: string): string {
  return terminalTabId === TERMINAL_TAB_ID
    ? `workspace-terminal:${workspaceId}`
    : `workspace-terminal:${workspaceId}:${terminalTabId}`;
}

const AGENT_TERMINAL_TITLES: Record<string, string> = {
  'claude-code': 'Claude',
  codex: 'Codex',
  agy: 'AGY',
  pi: 'Pi',
};

/**
 * Default title of a terminal tab that runs a known coding agent, such as
 * "Claude 2". The tab strip, the tab switcher, and `@` mentions all use it,
 * so a mention query matches the label the user sees.
 */
export function terminalTabAgentTitle(tab: Pick<DockTerminalTab, 'agentType' | 'ordinal'>): string | undefined {
  const name = tab.agentType ? AGENT_TERMINAL_TITLES[tab.agentType] : undefined;
  return name ? `${name} ${tab.ordinal}` : undefined;
}

/**
 * Project the open right-dock tabs into `@`-mentionable tab refs for a given
 * scope's chat. The state contains only that scope's preview session; resource
 * workspaceId may differ from the owning dockWorkspaceId for cross-scope
 * previews. Global uses its own scope id, including for webview registration.
 */
export function buildDockTabRefs(state: DockState, workspaceId: string): AgentContextTabRef[] {
  const refs: AgentContextTabRef[] = [];
  const presentation = (id: string): Pick<AgentContextTabRef, 'isActive' | 'isVisible' | 'isSplit'> => ({
    isActive: state.activeTabId === id,
    isVisible: state.expanded && isDockTabPresented(state.activeTabId, state.splitTabIds, id),
    isSplit: state.splitTabIds?.includes(id) === true,
  });

  for (const tab of state.tabs) {
    if (tab.kind === 'link') {
      if (!tab.url) continue; // blank "New tab" — nothing to read yet
      refs.push({ id: tab.id, kind: 'link', title: tab.title, url: tab.url, workspaceId, dockWorkspaceId: workspaceId, ...presentation(tab.id) });
    } else if (tab.kind === 'artifact') {
      refs.push({ id: tab.id, kind: 'artifact', title: tab.title, workspaceId: tab.workspaceId, dockWorkspaceId: workspaceId, artifactId: tab.artifactId, ...presentation(tab.id) });
    } else if (tab.kind === 'node-detail') {
      refs.push({ id: tab.id, kind: 'node-detail', title: tab.title, workspaceId: tab.workspaceId, dockWorkspaceId: workspaceId, nodeId: tab.nodeId, ...presentation(tab.id) });
    } else if (tab.kind === 'canvas') {
      refs.push({ id: tab.id, kind: 'canvas', title: tab.title, workspaceId: tab.workspaceId, dockWorkspaceId: workspaceId, ...presentation(tab.id) });
    }
  }

  const terminals = state.terminalTabsByWorkspace[workspaceId]?.tabs ?? [];
  for (const tab of terminals) {
    refs.push({
      id: tab.id,
      kind: 'terminal',
      title: tab.title || terminalTabAgentTitle(tab) || `Terminal ${tab.ordinal}`,
      workspaceId,
      dockWorkspaceId: workspaceId,
      sessionId: terminalSessionId(workspaceId, tab.id),
      ...presentation(tab.id),
    });
  }

  return refs;
}
