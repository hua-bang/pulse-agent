import { isH5AgentTab, isMobileWebViewport } from '../../shared/canvasMotion';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import type { AgentChatMessage, AgentScope } from '../../../../shared/agent-chat';
import { prepareVpsAttachment, buildVpsTurn, enqueueVpsTurn } from '../../../../shared/vps-agent/conversation-client';
import { conversationKey, type ConversationSendInput } from '../../../../shared/conversation-runtime';
import {
  abortVpsRun,
  answerVpsClarification,
  fetchVpsActiveRun,
  fetchVpsRunningSessions,
  followVpsRun,
  VpsRunStartError,
  type FollowVpsRunOptions,
  type VpsRunHandlers,
  type VpsRunResult,
} from '../../../../shared/vps-agent/run-stream';
import { readSavedWebWorkspaces, webConversationConnection } from './webWorkspaceList';
import { openWebModelSettingsModal, readStoredWebLlmConfig } from './modelSettings';
import { scopeIdFromRef } from './remotePaths';
import type { WebHostAuthSession } from './types';
import { randomUuid } from '../../utils/randomUuid';

type AgentApi = CanvasWorkspaceApi['agent'];
type TextDeltaCb = Parameters<AgentApi['onTextDelta']>[1];
type ToolCallCb = Parameters<AgentApi['onToolCall']>[1];
type ToolResultCb = Parameters<AgentApi['onToolResult']>[1];
type ToolInputStartCb = Parameters<AgentApi['onToolInputStart']>[1];
type ToolInputDeltaCb = Parameters<AgentApi['onToolInputDelta']>[1];
type ToolInputEndCb = Parameters<AgentApi['onToolInputEnd']>[1];
type ClarifyRequestCb = Parameters<AgentApi['onClarifyRequest']>[1];
type ChatCompleteCb = Parameters<AgentApi['onChatComplete']>[1];

function workspaceIdFromScope(scope: AgentScope, fallback?: string): string {
  if (scope && typeof scope === 'object') {
    if (scope.kind === 'workspace' && scope.workspaceId) return scope.workspaceId;
    if (scope.kind === 'global') return '__global_chat__';
  }
  return fallback || '';
}

function createListenerRegistry<T>() {
  const bySession = new Map<string, Set<T>>();
  return {
    subscribe(sessionId: string, cb: T): () => void {
      let set = bySession.get(sessionId);
      if (!set) {
        set = new Set<T>();
        bySession.set(sessionId, set);
      }
      set.add(cb);
      return () => {
        set?.delete(cb);
        if (set && set.size === 0) bySession.delete(sessionId);
      };
    },
    emit(sessionId: string, invoke: (cb: T) => void): void {
      const set = bySession.get(sessionId);
      if (!set) return;
      for (const cb of [...set]) {
        try {
          invoke(cb);
        } catch {
          // Isolate subscriber errors.
        }
      }
    },
  };
}

export function createWebAgentRuntime(
  session: WebHostAuthSession,
  getActiveWorkspaceId: () => string | undefined,
  loadMessages: (workspaceId: string, sessionId: string) => Promise<AgentChatMessage[]> = async () => [],
): Partial<AgentApi> {
  const textListeners = createListenerRegistry<TextDeltaCb>();
  const reasoningListeners = createListenerRegistry<TextDeltaCb>();
  const toolCallListeners = createListenerRegistry<ToolCallCb>();
  const toolResultListeners = createListenerRegistry<ToolResultCb>();
  const toolInputStartListeners = createListenerRegistry<ToolInputStartCb>();
  const toolInputDeltaListeners = createListenerRegistry<ToolInputDeltaCb>();
  const toolInputEndListeners = createListenerRegistry<ToolInputEndCb>();
  const resolvedListeners = createListenerRegistry<(requestId: string) => void>();
  const clarifyListeners = createListenerRegistry<ClarifyRequestCb>();
  const completeListeners = createListenerRegistry<ChatCompleteCb>();
  /** Runs this tab follows, by session. Detaching stops following, never the run. */
  const following = new Map<string, {
    workspaceId: string;
    runId: string;
    detach: AbortController;
    connection: ReturnType<typeof webConversationConnection>;
  }>();

  const canUseGlobal = session.role !== 'viewer';
  const workspaceFor = (scope: AgentScope) =>
    scope.kind === 'global' && canUseGlobal
      ? '__global_chat__'
      : workspaceIdFromScope(scope, getActiveWorkspaceId()) || session.workspaceId || '';

  const connFor = (workspaceId: string) => webConversationConnection(session, workspaceId);

  const handlersFor = (sessionId: string, extra: VpsRunHandlers = {}): VpsRunHandlers => ({
    ...extra,
    onText: (delta) => textListeners.emit(sessionId, (cb) => cb(delta)),
    onReasoning: (delta) => reasoningListeners.emit(sessionId, (cb) => cb(delta)),
    onToolCall: (call) => toolCallListeners.emit(sessionId, (cb) => cb({
      name: call.name,
      args: call.args,
      toolCallId: call.toolCallId,
    })),
    onToolResult: (result) => toolResultListeners.emit(sessionId, (cb) => cb({
      name: result.name,
      result: result.result,
      status: result.status,
      toolCallId: result.toolCallId,
      ...(result.error ? { error: result.error } : {}),
    })),
    onToolInputStart: (chunk) => toolInputStartListeners.emit(sessionId, (cb) => cb(chunk)),
    onToolInputDelta: (chunk) => toolInputDeltaListeners.emit(sessionId, (cb) => cb(chunk)),
    onToolInputEnd: (chunk) => toolInputEndListeners.emit(sessionId, (cb) => cb(chunk)),
    onClarifyResolved: (id) => resolvedListeners.emit(sessionId, (cb) => cb(id)),
    onClarifyRequest: (request) => clarifyListeners.emit(sessionId, (cb) => cb(request)),
  });

  const emitComplete = (sessionId: string, result: VpsRunResult) => {
    completeListeners.emit(sessionId, (cb) => cb({
      ok: result.ok,
      response: result.response,
      stopped: result.stopped,
      code: result.code,
      runId: result.runId,
      ...(result.error && !result.stopped ? { error: result.error } : {}),
    }));
  };

  /** Follow a run to the end and report it; replaces any run this tab followed for the session. */
  const follow = (
    workspaceId: string,
    sessionId: string,
    start: FollowVpsRunOptions['start'],
    extra?: VpsRunHandlers,
    conn = connFor(workspaceId),
  ) => {
    following.get(sessionId)?.detach.abort();
    const detach = new AbortController();
    const runId = start.kind === 'start' ? start.body.runId : start.runId;
    following.set(sessionId, { workspaceId, runId, detach, connection: conn });
    const run = followVpsRun({
      endpoint: conn.endpoint,
      token: conn.token,
      start,
      signal: detach.signal,
      handlers: handlersFor(sessionId, extra),
    });
    void run.then(
      (result) => {
        // A replaced follower must not complete the newer turn.
        if (following.get(sessionId)?.detach !== detach) return;
        following.delete(sessionId);
        emitComplete(sessionId, result);
      },
      () => undefined,
    ).finally(() => {
      if (following.get(sessionId)?.detach === detach) following.delete(sessionId);
    });
    return run;
  };

  function webTurn(workspaceId: string, sessionId: string, input: ConversationSendInput) {
    const llm = readStoredWebLlmConfig();
    const federatedWorkspaces = workspaceId === '__global_chat__'
      ? (() => {
          const byId = new Map<string, { workspaceId: string; workspaceName?: string; endpoint: string; token: string }>();
          if (session.workspaceId) {
            byId.set(session.workspaceId, {
              workspaceId: session.workspaceId,
              ...(session.workspaceName ? { workspaceName: session.workspaceName } : {}),
              endpoint: session.endpoint,
              token: session.token,
            });
          }
          for (const item of readSavedWebWorkspaces()) {
            if (!item.workspaceId || !item.endpoint || !item.token) continue;
            if (!byId.has(item.workspaceId)) {
              byId.set(item.workspaceId, {
                workspaceId: item.workspaceId,
                ...(item.workspaceName ? { workspaceName: item.workspaceName } : {}),
                endpoint: item.endpoint,
                token: item.token,
              });
            }
          }
          return Array.from(byId.values());
        })()
      : [];
    return {
      ...buildVpsTurn(input, workspaceId, sessionId, input.trace?.runId || randomUuid()),
      ...(isH5AgentTab() || !isMobileWebViewport() ? { interactiveWorkers: true } : {}),
      ...(session.senderName ? { senderName: session.senderName } : {}),
      ...(session.clientId ? { clientId: session.clientId } : {}),
      ...(llm ? { llm } : {}),
      ...(federatedWorkspaces.length > 0 ? { federatedWorkspaces } : {}),
    };
  }

  return {
    listSkills: async () => {
      try {
        const res = await fetch(`${session.endpoint}/v1/agent/skills`, {
          headers: { Authorization: `Bearer ${session.token}` },
        });
        if (!res.ok) return { ok: true, skills: [] };
        const body = (await res.json()) as {
          ok?: boolean;
          skills?: Array<{ name: string; description: string; source?: string }>;
        };
        const skills = Array.isArray(body.skills)
          ? body.skills.map((s) => ({
              name: s.name,
              description: s.description,
              source: s.source === 'user' ? 'global' : 'workspace',
            }))
          : [];
        return { ok: true, skills };
      } catch {
        return { ok: true, skills: [] };
      }
    },
    getScopeRunningSessions: async (scopeRef) => {
      const requested = scopeIdFromRef(scopeRef, getActiveWorkspaceId());
      const workspaceId = requested || session.workspaceId;
      if (!workspaceId) {
        return { ok: true, conversationSessionIds: [] };
      }
      try {
        const conn = connFor(workspaceId);
        const conversationSessionIds = await fetchVpsRunningSessions(conn.endpoint, conn.token, workspaceId);
        return { ok: true, conversationSessionIds };
      } catch {
        return { ok: true, conversationSessionIds: [] };
      }
    },
    getScopeRunStatus: async (scopeRef, sessionId) => {
      const requested = scopeIdFromRef(scopeRef, getActiveWorkspaceId());
      const workspaceId = requested || session.workspaceId;
      if (!workspaceId || !sessionId) {
        return { ok: true, active: false };
      }
      try {
        const conn = connFor(workspaceId);
        const active = await fetchVpsActiveRun(conn.endpoint, conn.token, workspaceId, sessionId);
        return active
          ? {
            ok: true, active: true, sessionId: active.runId, conversationSessionId: sessionId,
            pendingClarification: active.pendingClarification ?? undefined,
          }
          : { ok: true, active: false };
      } catch {
        return { ok: true, active: false };
      }
    },
    newSession: async () => {
      const sessionId = `vps-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return { ok: true, sessionId, activeSessionId: sessionId };
    },
    conversationEnqueue: async (scope, sessionId, input) => {
      const workspaceId = workspaceFor(scope);
      const expected = input.requestContext?.expectedConversationSessionId;
      if (!workspaceId || !sessionId || (expected && expected !== sessionId) || input.truncateAt !== undefined) {
        return { ok: false, error: 'Invalid queued conversation turn.' };
      }
      return enqueueVpsTurn(connFor(workspaceId), webTurn(workspaceId, sessionId, input));
    },
    conversationChat: async (scope, sessionId, message, mentionedWorkspaceIds, requestContext, attachments, truncateAt, trace) => {
      const workspaceId = workspaceFor(scope);
      if (!workspaceId) {
        return { ok: false, error: 'No active workspace selected.' };
      }
      const body = webTurn(workspaceId, sessionId, {
        message, mentionedWorkspaceIds, requestContext, attachments, truncateAt, trace,
      });
      // Resolve once the daemon accepts (or refuses) the run; the reply streams after.
      return await new Promise((resolve) => {
        let settled = false;
        const settle = (value: { ok: boolean; sessionId?: string; error?: string }) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        follow(workspaceId, sessionId, {
          kind: 'start',
          body,
        }, {
          onAccepted: () => settle({ ok: true, sessionId }),
        }).then(
          (result) => settle(result.ok || result.stopped ? { ok: true, sessionId } : { ok: false, error: result.error }),
          (err: unknown) => {
            if (err instanceof VpsRunStartError && err.code === 'agent_not_configured') {
              openWebModelSettingsModal(session);
            }
            settle({ ok: false, error: err instanceof Error ? err.message : String(err) });
          },
        );
      });
    },
    conversationAttach: async (scope, sessionId) => {
      const workspaceId = workspaceFor(scope);
      if (!workspaceId || following.has(sessionId)) return { ok: true, running: false };
      try {
        const conn = connFor(workspaceId);
        const attachment = await prepareVpsAttachment(
          conn, workspaceId, conversationKey(scope, sessionId),
          () => loadMessages(workspaceId, sessionId),
        );
        if (!attachment || following.has(sessionId)) return { ok: true, running: false };
        void follow(workspaceId, sessionId, attachment.start, undefined, conn);
        return { ok: true, running: true, snapshot: attachment.snapshot, eventsAfterSnapshot: true };
      } catch {
        return { ok: true, running: false };
      }
    },
    conversationAbort: async (scope, sessionId) => {
      const workspaceId = workspaceFor(scope);
      const active = following.get(sessionId);
      if (active && active.workspaceId !== workspaceId) return { ok: false };
      try {
        // Keep following: the stopped reply arrives as the run's complete event.
        const conn = active?.connection ?? connFor(workspaceId);
        const stopped = await abortVpsRun(conn.endpoint, conn.token, {
          workspaceId,
          sessionId,
          ...(active ? { runId: active.runId } : {}),
        });
        return { ok: stopped };
      } catch {
        return { ok: false };
      }
    },
    conversationStopRelay: async () => ({ ok: true }),
    conversationClarifyAnswer: async (scope, sessionId, requestId, answer) => {
      const workspaceId = workspaceFor(scope);
      if (!workspaceId) return { ok: false, error: 'No active workspace selected.' };
      const active = following.get(sessionId);
      if (active && active.workspaceId !== workspaceId) return { ok: false };
      try {
        const conn = active?.connection ?? connFor(workspaceId);
        return await answerVpsClarification(conn.endpoint, conn.token, {
          workspaceId,
          sessionId,
          ...(active ? { runId: active.runId } : {}),
          requestId,
          answer,
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    answerClarification: async (sessionId, requestId, answer) => {
      const workspaceId = following.get(sessionId)?.workspaceId || session.workspaceId || getActiveWorkspaceId() || '';
      if (!workspaceId) return { ok: false, error: 'No active workspace selected.' };
      const active = following.get(sessionId);
      if (active && active.workspaceId !== workspaceId) return { ok: false };
      try {
        const conn = active?.connection ?? connFor(workspaceId);
        return await answerVpsClarification(conn.endpoint, conn.token, {
          workspaceId,
          sessionId,
          ...(active ? { runId: active.runId } : {}),
          requestId,
          answer,
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    onTextDelta: (sessionId, cb) => textListeners.subscribe(sessionId, cb),
    onReasoningDelta: (sessionId, cb) => reasoningListeners.subscribe(sessionId, cb),
    onToolCall: (sessionId, cb) => toolCallListeners.subscribe(sessionId, cb),
    onToolResult: (sessionId, cb) => toolResultListeners.subscribe(sessionId, cb),
    onToolInputStart: (sessionId, cb) => toolInputStartListeners.subscribe(sessionId, cb),
    onToolInputDelta: (sessionId, cb) => toolInputDeltaListeners.subscribe(sessionId, cb),
    onToolInputEnd: (sessionId, cb) => toolInputEndListeners.subscribe(sessionId, cb),
    onClarifyResolved: (sessionId, cb) => resolvedListeners.subscribe(sessionId, cb),
    onClarifyRequest: (sessionId, cb) => clarifyListeners.subscribe(sessionId, cb),
    onChatComplete: (sessionId, cb) => completeListeners.subscribe(sessionId, cb),
  };
}
