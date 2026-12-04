import type { CanvasAgent, CanvasClarificationRequest } from './canvas-agent';
import { activateAgentScope } from './scope/scope-agent-activation';
import { isWorkspaceTrashed } from './workspace/workspace-runtime-guard';
import type { MCPServerStatus } from 'pulse-coder-engine/built-in';
import { GLOBAL_CHAT_SESSION_STORE_ID, GLOBAL_CHAT_WORKSPACE_NAME, SessionStore, type AgentSessionListEntry } from './sessions/store/session-store';
import { scheduledTaskIdFromStoreId, scopeSessionStoreId } from '../../shared/agent-chat';
import { scheduledTaskTitles } from './scheduled/scheduled-session-names';
import { searchSessionContent, searchSessionTitles } from './sessions/session-title-search';
import { appendActiveSessionGroups, scopeFromServiceKey, scopeServiceKey as scopeKey } from './sessions/active-session-groups';
import { ScopeActivationGate } from './scope/scope-activation-gate';
import type { CanvasToolResultEvent } from './run/engine-stream-callbacks';
import type { ResolvedCanvasModel } from '../models/config';
import {
  SessionMutationCoordinator,
  type BranchSessionResult,
  type DeleteSessionResult,
  type LoadSessionResult,
  type NewSessionResult,
  type SessionActionResult,
} from './sessions/mutation/session-mutation-coordinator';
import type { RoleTurnEndEvent, RoleTurnStartEvent } from '../../shared/agent-roles';
import type {
  AgentRequestContext,
  AgentScope,
  CanvasAgentImageAttachment,
  ChatResponse,
  AgentStatusResponse,
  SessionListResponse,
  CanvasAgentMessage,
  CanvasAgentDebugRunDetail,
  CanvasAgentDebugRunSummary,
  CrossWorkspaceSessionGroup,
  SessionSearchHit,
} from './types';
import {
  beginCanvasHostRun,
  failCanvasHostRun,
  markCanvasHostLaneEntered,
  markCanvasHostScopeReady,
  traceCanvasScopeActivation,
  traceScopeActivationStep,
} from './observability/host-run';
import { readCanvasAgentHistorySnapshot, type CanvasAgentHistorySnapshot } from './sessions/history-snapshot';
import { loadCanvasAgentSessionFromStore, reconcileAgentWithStoredSession, startCanvasAgentSessionInStore } from './sessions/session-display-loader';

const workspaceScope = (workspaceId: string): AgentScope => ({ kind: 'workspace', workspaceId });
export class CanvasAgentService {
  private agents = new Map<string, CanvasAgent>();
  private agentActivations = new ScopeActivationGate();
  readonly sessionMutations = new SessionMutationCoordinator(
    (scope) => this.activateScopeCore(scope),
    (scope) => this.getAgentForScope(scope),
  );
  async activateScope(scope: AgentScope): Promise<void> {
    await traceScopeActivationStep('canvas.scope.wait-idle', () => this.sessionMutations.waitForIdle(scope));
    await this.activateScopeCore(scope);
    await traceScopeActivationStep('canvas.scope.session-reconcile', () => this.sessionMutations.reconcileActiveAgent(
      scope, (agent, canRefresh) => reconcileAgentWithStoredSession(scope, agent, canRefresh),
    ));
  }
  private async activateScopeCore(scope: AgentScope): Promise<void> {
    await activateAgentScope(scope, this.agents, this.agentActivations);
  }
  getAgentForScope(scope: AgentScope): CanvasAgent | undefined {
    return this.agents.get(scopeKey(scope));
  }

  /**
   * Activate the Canvas Agent for a workspace. Idempotent — if already
   * active, returns immediately.
   */
  async activate(workspaceId: string): Promise<void> {
    await this.activateScope(workspaceScope(workspaceId));
  }

  /** Send a chat message to the workspace's Canvas Agent (thin wrapper). */
  async chat(
    workspaceId: string,
    message: string,
    onText?: (delta: string) => void,
    onToolCall?: (data: { name: string; args: any; toolCallId?: string }) => void,
    onToolResult?: (data: CanvasToolResultEvent) => void,
    mentionedWorkspaceIds?: string[],
    onClarificationRequest?: (req: CanvasClarificationRequest) => void,
    requestContext?: AgentRequestContext,
    attachments?: CanvasAgentImageAttachment[],
    onToolInputStart?: (data: { id: string; toolName: string }) => void,
    onToolInputDelta?: (data: { id: string; delta: string }) => void,
    onToolInputEnd?: (data: { id: string }) => void,
    onRoleTurnStart?: (event: RoleTurnStartEvent) => void,
    onRoleTurnEnd?: (event: RoleTurnEndEvent) => void,
  ): Promise<ChatResponse> {
    return this.chatWithScope(
      workspaceScope(workspaceId), message, onText, onToolCall, onToolResult,
      mentionedWorkspaceIds, onClarificationRequest, requestContext, attachments,
      onToolInputStart, onToolInputDelta, onToolInputEnd, onRoleTurnStart,
      onRoleTurnEnd,
    );
  }

  async chatWithScope(
    scope: AgentScope,
    message: string,
    onText?: (delta: string) => void,
    onToolCall?: (data: { name: string; args: any; toolCallId?: string }) => void,
    onToolResult?: (data: CanvasToolResultEvent) => void,
    mentionedWorkspaceIds?: string[],
    onClarificationRequest?: (req: CanvasClarificationRequest) => void,
    requestContext?: AgentRequestContext,
    attachments?: CanvasAgentImageAttachment[],
    onToolInputStart?: (data: { id: string; toolName: string }) => void,
    onToolInputDelta?: (data: { id: string; delta: string }) => void,
    onToolInputEnd?: (data: { id: string }) => void,
    onRoleTurnStart?: (event: RoleTurnStartEvent) => void,
    onRoleTurnEnd?: (event: RoleTurnEndEvent) => void,
    runAbortSignal?: AbortSignal,
    modelConfig?: ResolvedCanvasModel,
    observabilityRunId?: string,
    onReasoning?: (delta: string) => void,
  ): Promise<ChatResponse> {
    const timing = beginCanvasHostRun(scope.kind, observabilityRunId, requestContext?.expectedConversationSessionId ?? undefined);
    // Anchor to the conversation the renderer showed, not the current pointer.
    const conversationSessionId = requestContext?.expectedConversationSessionId ?? undefined;
    const result = await this.sessionMutations.runChat(scope, async () => {
      markCanvasHostLaneEntered(timing);
      try {
        await traceCanvasScopeActivation(timing, () => this.activateScope(scope));
        markCanvasHostScopeReady(timing);
        const agent = this.getAgentForScope(scope)!;
        const persistTo = (sessionId: string, messages: CanvasAgentMessage[]) =>
          this.sessionMutations.enqueueSessionAppend(scope, sessionId, messages);
        const turn = await agent.chat(
          message, onText, onToolCall, onToolResult, mentionedWorkspaceIds,
          onClarificationRequest, requestContext, attachments, onToolInputStart,
          onToolInputDelta, onToolInputEnd, onRoleTurnStart, onRoleTurnEnd,
          runAbortSignal, modelConfig,
          timing,
          persistTo,
          onReasoning,
        );
        if (turn.sessionChanged) {
          return {
            ok: false,
            code: 'CHAT_SESSION_CHANGED',
            activeSessionId: turn.sessionChanged.activeSessionId,
            error: turn.sessionChanged.error,
          };
        }
        return {
          ok: true,
          response: turn.response,
          runId: turn.runId,
          stopped: turn.stopped,
          speakerRole: turn.speakerRole,
        };
      } catch (err) {
        console.error(`[canvas-agent-service] chat error for ${scopeKey(scope)}:`, err);
        failCanvasHostRun(timing, err);
        return { ok: false, error: String(err) };
      }
    }, conversationSessionId);
    if (result) {
      // Flush queued session-addressed writes before chat-complete.
      await this.sessionMutations.waitForIdle(scope);
      return result;
    }
    return {
      ok: false,
      code: 'CHAT_SCOPE_BUSY',
      error: 'Another reply is already running for this chat scope.',
    };
  }

  /** Abort the workspace's currently-running chat turn (if any). */
  abort(workspaceId: string): void {
    this.abortScope(workspaceScope(workspaceId));
  }

  abortScope(scope: AgentScope, sessionId?: string): void {
    this.getAgentForScope(scope)?.abort(sessionId);
  }

  /** Graceful relay stop for the scope's in-flight turn (see CanvasAgent.stopRelay). */
  stopRelayForScope(scope: AgentScope, sessionId?: string): boolean {
    return this.getAgentForScope(scope)?.stopRelay(sessionId) ?? false;
  }

  /** Deliver the user's answer to a pending clarification request. */
  answerClarification(workspaceId: string, requestId: string, answer: string): boolean {
    return this.answerClarificationForScope(workspaceScope(workspaceId), requestId, answer);
  }

  answerClarificationForScope(scope: AgentScope, requestId: string, answer: string): boolean {
    const agent = this.getAgentForScope(scope);
    if (!agent) return false;
    return agent.answerClarification(requestId, answer);
  }

  getPendingClarificationForScope(scope: AgentScope, sessionId?: string) {
    return this.getAgentForScope(scope)?.getPendingClarification(sessionId) ?? null;
  }

  /**
   * Get the agent's status for a workspace.
   */
  getStatus(workspaceId: string): AgentStatusResponse {
    return this.getStatusForScope(workspaceScope(workspaceId));
  }

  getStatusForScope(scope: AgentScope): AgentStatusResponse {
    const agent = this.getAgentForScope(scope);
    if (!agent) return { ok: true, active: false, messageCount: 0 };
    return { ok: true, active: true, messageCount: agent.getMessageCount() };
  }

  /**
   * Current session id for a workspace's active agent, or null when the
   * agent is inactive or has no session yet. Lets callers (e.g. the channel
   * plugin) give each external conversation its own session by swapping the
   * current session via {@link loadSession} / {@link newSession}.
   */
  getCurrentSessionId(workspaceId: string): string | null {
    return this.getAgentForScope(workspaceScope(workspaceId))?.getCurrentSessionId() ?? null;
  }

  getCurrentSessionIdForScope(scope: AgentScope): string | null {
    return this.getAgentForScope(scope)?.getCurrentSessionId() ?? null;
  }

  /**
   * List skills (name + description) available to the workspace's agent.
   * Auto-activates the agent so the engine — and the skills plugin — is
   * initialized before reading the registry.
   */
  async listSkills(workspaceId: string): Promise<Array<{ name: string; description: string }>> {
    return this.listSkillsForScope(workspaceScope(workspaceId));
  }

  async listSkillsForScope(scope: AgentScope): Promise<Array<{ name: string; description: string }>> {
    await this.activateScope(scope);
    const agent = this.getAgentForScope(scope)!;
    return agent.listSkills();
  }

  async getHistory(workspaceId: string): Promise<CanvasAgentMessage[]> {
    return this.getHistoryForScope(workspaceScope(workspaceId));
  }
  async getHistoryForScope(scope: AgentScope): Promise<CanvasAgentMessage[]> {
    return (await this.getHistorySnapshotForScope(scope)).messages;
  }

  getHistorySnapshotForScope(scope: AgentScope): Promise<CanvasAgentHistorySnapshot> {
    return readCanvasAgentHistorySnapshot(scope, this.getAgentForScope(scope));
  }

  /**
   * List all sessions (current + archived) for a workspace.
   */
  async listSessions(workspaceId: string): Promise<AgentSessionListEntry[]> {
    return this.listSessionsForScope(workspaceScope(workspaceId));
  }

  async listSessionsForScope(scope: AgentScope): Promise<AgentSessionListEntry[]> {
    await this.activateScope(scope);
    const agent = this.getAgentForScope(scope)!;
    return agent.listSessions();
  }

  /**
   * Drop the tail of the current session at and after `fromIndex`.
   * Used by edit / regenerate so the next chat turn picks up from a
   * clean slate without leaking the abandoned messages into context.
   */
  async rewindMessages(workspaceId: string, fromIndex: number): Promise<{ ok: boolean; error?: string }> {
    return this.rewindMessagesForScope(workspaceScope(workspaceId), fromIndex);
  }

  async rewindMessagesForScope(scope: AgentScope, fromIndex: number): Promise<{ ok: boolean; error?: string }> {
    return this.sessionMutations.rewindSession(scope, fromIndex);
  }

  /**
   * Start a new session for a workspace.
   */
  async newSession(workspaceId: string): Promise<NewSessionResult> {
    return this.newSessionForScope(workspaceScope(workspaceId));
  }

  async newSessionForScope(scope: AgentScope): Promise<NewSessionResult> {
    return this.sessionMutations.newStoredSession(scope, (isRunning) => startCanvasAgentSessionInStore(scope, isRunning));
  }

  async branchSessionForScope(scope: AgentScope, fromIndex: number, sourceSessionId?: string): Promise<BranchSessionResult> { return this.sessionMutations.branchSession(scope, fromIndex, sourceSessionId); }
  renameSessionForScope(scope: AgentScope, sessionId: string, title: string): Promise<SessionActionResult> { return this.sessionMutations.renameSession(scope, sessionId, title); }
  setSessionPinnedForScope(scope: AgentScope, sessionId: string, pinned: boolean): Promise<SessionActionResult> { return this.sessionMutations.setSessionPinned(scope, sessionId, pinned); }
  deleteSessionForScope(scope: AgentScope, sessionId: string): Promise<DeleteSessionResult> { return this.sessionMutations.deleteSession(scope, sessionId); }

  async loadSession(workspaceId: string, sessionId: string): Promise<LoadSessionResult> {
    return this.loadSessionForScope(workspaceScope(workspaceId), sessionId);
  }

  async loadSessionForScope(scope: AgentScope, sessionId: string): Promise<LoadSessionResult> {
    return this.sessionMutations.loadSession(scope, sessionId);
  }
  loadSessionForDisplayScope(scope: AgentScope, sessionId: string): Promise<LoadSessionResult> {
    return this.sessionMutations.loadStoredSession(scope, sessionId, () => loadCanvasAgentSessionFromStore(scope, sessionId));
  }
  /**
   * List sessions from visible workspaces and global/scheduled scopes.
   * @param workspaceNames — authoritative visible workspaceId → name map from renderer manifest
   */
  async listAllSessions(
    workspaceNames: Record<string, string>,
  ): Promise<CrossWorkspaceSessionGroup[]> {
    // Active agents supply the freshest list; do not parse their stores twice.
    const activeStoreIds = new Set(Array.from(
      this.agents.keys(), key => scopeSessionStoreId(scopeFromServiceKey(key)),
    ));
    const diskGroups = await SessionStore.listAllWorkspaceSessions(activeStoreIds, new Set(Object.keys(workspaceNames)));
    const groups: CrossWorkspaceSessionGroup[] = [];
    const scheduledTitles = await scheduledTaskTitles();
    const includedStoreIds = new Set<string>();

    for (const g of diskGroups) {
      includedStoreIds.add(g.workspaceId);
      const scheduledTaskId = scheduledTaskIdFromStoreId(g.workspaceId);
      // If this scope has an active in-memory agent, use its live session list
      const scope: AgentScope = scheduledTaskId
        ? { kind: 'scheduled', taskId: scheduledTaskId }
        : g.workspaceId === GLOBAL_CHAT_SESSION_STORE_ID
          ? { kind: 'global' }
          : workspaceScope(g.workspaceId);
      const agent = this.getAgentForScope(scope);
      const sessions = agent
        ? await agent.listSessions()
        : g.sessions;

      groups.push({
        workspaceId: g.workspaceId,
        workspaceName: scheduledTaskId
          ? scheduledTitles.get(scheduledTaskId) || scheduledTaskId
          : g.workspaceId === GLOBAL_CHAT_SESSION_STORE_ID
            ? GLOBAL_CHAT_WORKSPACE_NAME
            : workspaceNames[g.workspaceId] || g.workspaceId,
        sessions,
      });
    }

    await appendActiveSessionGroups({
      agents: this.agents,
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

  /**
   * Current session id for a scope. Prefers the live agent (see
   * {@link getCurrentSessionIdForScope}); falls back to the on-disk
   * current.json so the renderer can record a back-navigation entry even
   * before the agent for that scope is activated.
   */
  async resolveCurrentSessionId(scope: AgentScope): Promise<string | null> {
    if (await isWorkspaceTrashed(scope)) return null;
    const live = this.getCurrentSessionIdForScope(scope);
    if (live) return live;
    return SessionStore.readCurrentSessionId(scopeSessionStoreId(scope));
  }

  /** Titles for the @-mention popup; message text for the rail (session-title-search.ts). */
  async searchSessions(query: string, limit = 8, mode: 'title' | 'content' = 'title'): Promise<SessionSearchHit[]> {
    return mode === 'content' ? searchSessionContent(query, limit) : searchSessionTitles(query, limit);
  }

  /**
   * Load a session from a different workspace into the current workspace's agent.
   */
  async loadCrossWorkspaceSession(
    targetWorkspaceId: string,
    sourceWorkspaceId: string,
    sessionId: string,
  ): Promise<{ ok: boolean; messages?: CanvasAgentMessage[]; error?: string }> {
    try {
      // Read session data from source workspace
      const session = await SessionStore.readSessionFromWorkspace(sourceWorkspaceId, sessionId);
      if (!session) return { ok: false, error: 'Session not found in source workspace' };

      return this.sessionMutations.importSession(
        workspaceScope(targetWorkspaceId),
        session.messages,
      );
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }

  async copySessionToScope(
    sourceScope: AgentScope,
    sourceSessionId: string,
    targetScope: AgentScope,
  ): Promise<{ ok: boolean; sessionId?: string; messageCount?: number; error?: string }> {
    try {
      const session = await SessionStore.readSessionFromWorkspace(
        scopeSessionStoreId(sourceScope),
        sourceSessionId,
      );
      if (!session) return { ok: false, error: 'Source session not found' };
      if (session.messages.length === 0) {
        return { ok: true, messageCount: 0 };
      }

      const imported = await this.sessionMutations.importSession(targetScope, session.messages);
      return imported.ok
        ? {
            ok: true,
            sessionId: imported.activeSessionId,
            messageCount: session.messages.length,
          }
        : imported;
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }


  /**
   * Re-scan skills for active agents after a skills config change.
   * Global-scope edits affect every workspace, so pass no id to refresh all
   * active agents; pass a workspaceId to refresh just that one.
   */
  async reloadSkills(workspaceId?: string): Promise<void> {
    const agents = workspaceId
      ? [this.getAgentForScope(workspaceScope(workspaceId))].filter((a): a is CanvasAgent => Boolean(a))
      : Array.from(this.agents.values());
    await Promise.all(agents.map((agent) => agent.rescanSkills()));
  }

  /**
   * Rebuild the Engine for active agents after an MCP config change.
   * Global-scope edits affect every active agent and ensure the global agent is
   * available for status probing. Workspace edits activate and reload just that
   * workspace so an explicit Connect/Load Tools click always tests the server.
   */
  async reloadMcp(workspaceId?: string): Promise<void> {
    const targetScope: AgentScope = workspaceId ? workspaceScope(workspaceId) : { kind: 'global' };
    await this.activateScope(targetScope);
    const agents = workspaceId
      ? [this.getAgentForScope(targetScope)].filter((a): a is CanvasAgent => Boolean(a))
      : Array.from(this.agents.values());
    await Promise.all(agents.map((agent) => agent.reloadEngine()));
  }

  /**
   * MCP per-server connection health for a given workspace's agent. Returns
   * an empty record if no agent is active for that workspace. For global edits,
   * prefer the global agent's status; fall back to any active workspace so older
   * status reads still have best-effort data before an explicit reload.
   */
  getMcpStatuses(workspaceId?: string): Record<string, MCPServerStatus> {
    if (workspaceId) {
      return this.getAgentForScope(workspaceScope(workspaceId))?.getMcpStatuses() ?? {};
    }
    const global = this.getAgentForScope({ kind: 'global' });
    if (global) return global.getMcpStatuses();
    const first = this.agents.values().next().value as CanvasAgent | undefined;
    return first?.getMcpStatuses() ?? {};
  }

  /**
   * Deactivate and archive the Canvas Agent for a workspace.
   */
  async deactivate(workspaceId: string): Promise<void> {
    await this.deactivateScope(workspaceScope(workspaceId));
  }

  async deactivateScope(scope: AgentScope): Promise<void> {
    const key = scopeKey(scope);
    const agent = this.agents.get(key);
    if (!agent) return;
    await agent.destroy();
    this.agents.delete(key);
  }

  /**
   * Deactivate all agents (called on app shutdown).
   */
  async deactivateAll(): Promise<void> {
    await this.sessionMutations.stopAndDrain();
    const entries = Array.from(this.agents.entries());
    await Promise.all(entries.map(async ([key, agent]) => {
      await agent.destroy();
      this.agents.delete(key);
    }));
  }
}
