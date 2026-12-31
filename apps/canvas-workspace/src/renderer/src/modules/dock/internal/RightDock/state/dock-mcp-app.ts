import { artifactTabId, mcpAppTabId, workerTabId } from '../../../../../shared/dock/dock-tab-ids';
import type { DockState } from './dock-types';

export function getOpenArtifactPatch(
  state: DockState,
  workspaceId: string,
  artifactId: string,
): Partial<DockState> {
  const id = artifactTabId(workspaceId, artifactId);
  if (state.tabs.some(tab => tab.id === id)) {
    return { expanded: true, activeTabId: id };
  }
  return {
    tabs: [...state.tabs, { id, kind: 'artifact', title: 'Artifact', workspaceId, artifactId }],
    activeTabId: id,
    expanded: true,
  };
}

export function getOpenMcpAppPatch(
  state: DockState,
  instanceId: string,
  title: string,
): Partial<DockState> {
  const id = mcpAppTabId(instanceId);
  const existing = state.tabs.some(tab => tab.id === id);
  return {
    tabs: existing
      ? state.tabs.map(tab => tab.id === id ? { ...tab, title } : tab)
      : [...state.tabs, { id, kind: 'mcp-app', title, instanceId }],
    activeTabId: id,
    expanded: true,
  };
}

export function getOpenWorkerPatch(
  state: DockState,
  dispatchId: string,
  title: string,
  agentType?: string,
): Partial<DockState> {
  const id = workerTabId(dispatchId);
  const existing = state.tabs.some(tab => tab.id === id);
  return {
    tabs: existing
      ? state.tabs.map(tab =>
          tab.id === id && tab.kind === 'worker'
            ? { ...tab, title, ...(agentType ? { agentType } : {}) }
            : tab,
        )
      : [...state.tabs, { id, kind: 'worker', title, dispatchId, ...(agentType ? { agentType } : {}) }],
    activeTabId: id,
    expanded: true,
  };
}
