import { useMemo, useRef } from 'react';
import { scopeSessionStoreId } from '../../../../../../../shared/agent-chat';
import { conversationKeyId } from '../../../../../../../shared/conversation-runtime';
import { useI18n } from '../../../../../i18n';
import type { AgentSessionInfo } from '../../../../../types';
import type { UnifiedSession } from '../../ChatSessionsRail';
import type { AgentScope, OtherWorkspaceSession, WorkspaceOption } from '../../../../../types';
import type { ConversationCompletionStatus } from '../../../runtime/conversationCompletionStore';

interface UseStableSessionRailOptions {
  agentScope: AgentScope;
  allWorkspaces: WorkspaceOption[];
  currentScopeName: string | null;
  loading: boolean;
  otherSessions: OtherWorkspaceSession[];
  selectedSessionKey: string | null;
  sessions: AgentSessionInfo[];
  sessionsStoreId: string;
  /** Store-qualified conversation keys with an active run across the rail. */
  runningConversationKeys?: ReadonlySet<string>;
  waitingClarificationKeys?: ReadonlySet<string>;
  completionStatuses?: ReadonlyMap<string, ConversationCompletionStatus>;
}

const deduplicateSessions = (sessions: UnifiedSession[]): UnifiedSession[] => {
  const seen = new Set<string>();
  return sessions.filter((session) => {
    const key = `${session.workspaceId}:${session.sessionId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Keeps the last complete cross-scope session tree visible while a new scope
 * loads. Scope changes are detected during render, before the loading layout
 * effect runs, so the rail never receives "new scope + old list" for one
 * transient commit.
 */
export function useStableSessionRail({
  agentScope,
  allWorkspaces,
  currentScopeName,
  loading,
  otherSessions,
  selectedSessionKey,
  sessions,
  sessionsStoreId,
  runningConversationKeys,
  waitingClarificationKeys,
  completionStatuses,
}: UseStableSessionRailOptions): UnifiedSession[] {
  const { t } = useI18n();
  const stableSessionsRef = useRef<UnifiedSession[]>([]);
  const stableScopeRef = useRef(scopeSessionStoreId(agentScope));
  const computedSessions = useMemo(() => {
    const activeStoreId = scopeSessionStoreId(agentScope);
    const workspaceId = sessionsStoreId === activeStoreId && agentScope.kind === 'workspace'
      ? agentScope.workspaceId
      : sessionsStoreId;
    const workspaceName = currentScopeName
      ?? (sessionsStoreId === '__global_chat__'
        ? t('chat.scope.global')
        : allWorkspaces.find((workspace) => workspace.id === workspaceId)?.name ?? workspaceId);
    // Current-scope rows come first and carry the freshest pointer/runtime
    // state. Cross-workspace scans can briefly return the same durable row
    // during a scope transition, so keep the first row for each conversation.
    const unified = deduplicateSessions([
      ...sessions.map((session) => {
        const isCurrent = selectedSessionKey
          ? selectedSessionKey === `${sessionsStoreId}:${session.sessionId}`
          : session.isCurrent;
        const convKey = conversationKeyId({
          storeId: sessionsStoreId,
          sessionId: session.sessionId,
        });
        return {
          ...session,
          preview: session.title ?? session.preview,
          isPinned: session.pinned,
          // The conversation the user is VIEWING does not need a Running badge
          // (its stream is on screen); only background-running sessions do.
          running: runningConversationKeys?.has(convKey) && !isCurrent,
          waitingApproval: Boolean(waitingClarificationKeys?.has(convKey)) && !isCurrent,
          completionStatus: !isCurrent ? completionStatuses?.get(convKey) : undefined,
          workspaceId: sessionsStoreId,
          workspaceName,
          isCurrent,
        };
      }),
      ...otherSessions.map((session) => {
        const isCurrent = selectedSessionKey
          === `${session.sourceWorkspaceId}:${session.sessionId}`;
        const convKey = conversationKeyId({
          storeId: session.sourceWorkspaceId,
          sessionId: session.sessionId,
        });
        return {
          sessionId: session.sessionId,
          workspaceId: session.sourceWorkspaceId,
          workspaceName: session.workspaceName,
          date: session.date,
          updatedAt: session.updatedAt,
          messageCount: session.messageCount,
          preview: session.title ?? session.preview,
          isPinned: session.pinned,
          isCurrent,
          running: !isCurrent && runningConversationKeys?.has(convKey),
          waitingApproval: !isCurrent && Boolean(waitingClarificationKeys?.has(convKey)),
          completionStatus: !isCurrent ? completionStatuses?.get(convKey) : undefined,
        };
      }),
    ]);
    return unified.sort((left, right) => (
      (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
      || right.date.localeCompare(left.date)
      || right.sessionId.localeCompare(left.sessionId)
    ));
  }, [agentScope, allWorkspaces, completionStatuses, currentScopeName, otherSessions, runningConversationKeys, selectedSessionKey, sessions, sessionsStoreId, t, waitingClarificationKeys]);

  return useMemo(() => {
    const nextScopeId = scopeSessionStoreId(agentScope);
    const scopeChanged = stableScopeRef.current !== nextScopeId;
    if (scopeChanged) stableScopeRef.current = nextScopeId;
    if ((scopeChanged || loading) && stableSessionsRef.current.length > 0) {
      return stableSessionsRef.current.map((session) => {
        const isCurrent = selectedSessionKey
          ? selectedSessionKey === `${session.workspaceId}:${session.sessionId}`
          : session.isCurrent;
        return {
          ...session,
          isCurrent,
          running: runningConversationKeys?.has(conversationKeyId({
            storeId: session.workspaceId, sessionId: session.sessionId,
          })) && !isCurrent,
        };
      });
    }
    stableSessionsRef.current = computedSessions;
    return computedSessions;
  }, [agentScope, computedSessions, loading, runningConversationKeys, selectedSessionKey]);
}
