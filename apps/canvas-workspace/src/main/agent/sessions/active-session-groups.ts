import { GLOBAL_CHAT_SESSION_STORE_ID, GLOBAL_CHAT_WORKSPACE_NAME, SessionStore } from './store/session-store';
import { scheduledTaskIdFromStoreId, scopeSessionStoreId } from '../../../shared/agent-chat';
import type { CanvasAgent } from '../canvas-agent';
import type { AgentScope, CrossWorkspaceSessionGroup } from '../types';
import { isWorkspaceTrashed } from '../workspace/workspace-runtime-guard';
import { scheduledTaskTitles } from '../scheduled/scheduled-session-names';

interface AppendActiveSessionGroupsOptions {
  agents: Map<string, CanvasAgent>;
  groups: CrossWorkspaceSessionGroup[];
  includedStoreIds: Set<string>;
  scheduledTitles: Map<string, string>;
  workspaceNames: Record<string, string>;
}

export const scopeFromServiceKey = (key: string): AgentScope => {
  if (key === 'global') return { kind: 'global' };
  if (key.startsWith('scheduled:')) {
    return { kind: 'scheduled', taskId: key.slice('scheduled:'.length) };
  }
  return { kind: 'workspace', workspaceId: key.slice('workspace:'.length) };
};

export const scopeServiceKey = (scope: AgentScope): string => {
  if (scope.kind === 'workspace') return `workspace:${scope.workspaceId}`;
  if (scope.kind === 'scheduled') return `scheduled:${scope.taskId}`;
  return 'global';
};

const scopeDisplayName = (
  scope: AgentScope,
  scheduledTitles: Map<string, string>,
  workspaceNames: Record<string, string>,
): string => {
  if (scope.kind === 'global') return GLOBAL_CHAT_WORKSPACE_NAME;
  if (scope.kind === 'scheduled') {
    return scheduledTitles.get(scope.taskId) || scope.taskId;
  }
  return workspaceNames[scope.workspaceId] || scope.workspaceId;
};

const scopeFromStoreId = (storeId: string): AgentScope => {
  const scheduledTaskId = scheduledTaskIdFromStoreId(storeId);
  if (scheduledTaskId) return { kind: 'scheduled', taskId: scheduledTaskId };
  if (storeId === GLOBAL_CHAT_SESSION_STORE_ID) return { kind: 'global' };
  return { kind: 'workspace', workspaceId: storeId };
};

/**
 * Add active scopes that have listable history but are absent from the disk
 * result. Empty current pointers are deliberately omitted by both the store
 * and the active agent, so a just-opened draft never creates a history folder.
 */
export async function appendActiveSessionGroups({
  agents,
  groups,
  includedStoreIds,
  scheduledTitles,
  workspaceNames,
}: AppendActiveSessionGroupsOptions): Promise<void> {
  const candidates = Array.from(agents.entries()).flatMap(([key, agent]) => {
    const scope = scopeFromServiceKey(key);
    if (scope.kind === 'workspace' && !Object.prototype.hasOwnProperty.call(workspaceNames, scope.workspaceId)) return [];
    const storeId = scopeSessionStoreId(scope);
    if (includedStoreIds.has(storeId)) return [];
    return [{ agent, scope, storeId }];
  });
  const resolved = await Promise.all(candidates.map(async ({ agent, scope, storeId }) => {
    if (await isWorkspaceTrashed(scope)) return null;
    const sessions = await agent.listSessions();
    if (sessions.length === 0) return null;
    return {
      workspaceId: storeId,
      workspaceName: scopeDisplayName(scope, scheduledTitles, workspaceNames),
      sessions,
    };
  }));
  for (const group of resolved) {
    if (!group || includedStoreIds.has(group.workspaceId)) continue;
    includedStoreIds.add(group.workspaceId);
    groups.push(group);
  }
}

export async function collectAllSessionGroups(
  agents: Map<string, CanvasAgent>,
  workspaceNames: Record<string, string>,
): Promise<CrossWorkspaceSessionGroup[]> {
  // Active agents supply the freshest list; do not parse their stores twice.
  const activeStoreIds = new Set(Array.from(
    agents.keys(), key => scopeSessionStoreId(scopeFromServiceKey(key)),
  ));
  const [diskGroups, scheduledTitles] = await Promise.all([
    SessionStore.listAllWorkspaceSessions(activeStoreIds, new Set(Object.keys(workspaceNames))),
    scheduledTaskTitles(),
  ]);
  const includedStoreIds = new Set<string>();
  const groups = await Promise.all(diskGroups.map(async (g) => {
    includedStoreIds.add(g.workspaceId);
    const scope = scopeFromStoreId(g.workspaceId);
    const agent = agents.get(scopeServiceKey(scope));
    const sessions = agent ? await agent.listSessions() : g.sessions;
    return {
      workspaceId: g.workspaceId,
      workspaceName: scopeDisplayName(scope, scheduledTitles, workspaceNames),
      sessions,
    };
  }));

  await appendActiveSessionGroups({
    agents,
    groups,
    includedStoreIds,
    scheduledTitles,
    workspaceNames,
  });

  groups.sort((a, b) => {
    const aSession = a.sessions[0];
    const bSession = b.sessions[0];
    const aUpdatedAt = aSession?.updatedAt ?? (Date.parse(aSession?.date ?? '') || 0);
    const bUpdatedAt = bSession?.updatedAt ?? (Date.parse(bSession?.date ?? '') || 0);
    return bUpdatedAt - aUpdatedAt;
  });

  return groups;
}
