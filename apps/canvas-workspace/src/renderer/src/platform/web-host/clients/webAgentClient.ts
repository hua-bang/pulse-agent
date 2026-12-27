import { isH5AgentTab, isMobileWebViewport } from '../../../shared/canvasMotion';
import type { CanvasWorkspaceApi } from '../../../../../shared/api/workspace-api';
import type { AgentChatMessage, AgentRequestContext, AgentScope } from '../../../../../shared/agent-chat';
import { conversationKey } from '../../../../../shared/conversation-runtime';
import {
  abortVpsRun,
  answerVpsClarification,
  conversationSnapshotFromVpsRun,
  fetchVpsActiveRun,
  fetchVpsRunningSessions,
  followVpsRun,
  VpsRunStartError,
  type FollowVpsRunOptions,
  type VpsRunHandlers,
  type VpsRunResult,
} from '../../../../../shared/vps-agent/run-stream';
import { readSavedWebWorkspaces } from '../authGate';
import { openWebModelSettingsModal, readStoredWebLlmConfig } from '../modelSettings';
import { scopeIdFromRef } from '../remotePaths';
import type { WebHostAuthSession } from '../types';
import { randomUuid } from '../../../utils/randomUuid';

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

function sanitizeRequestContext(ctx?: AgentRequestContext): Record<string, unknown> | undefined {
  if (!ctx || typeof ctx !== 'object') return undefined;
  const selectedNodes = Array.isArray(ctx.selectedNodes)
    ? ctx.selectedNodes.map((n) => ({
        id: n.id,
        title: n.title,
        type: n.type,
        ...(n.workspaceId ? { workspaceId: n.workspaceId } : {}),
      }))
    : undefined;
  const out: Record<string, unknown> = {
    ...(ctx.executionMode ? { executionMode: ctx.executionMode } : {}),
    ...(ctx.scope ? { scope: ctx.scope } : {}),
    ...(selectedNodes && selectedNodes.length > 0 ? { selectedNodes } : {}),
    ...(ctx.quickAction ? { quickAction: ctx.quickAction } : {}),
    ...(ctx.contextSnapshot ? { contextSnapshot: ctx.contextSnapshot } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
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
  const clarifyListeners = createListenerRegistry<ClarifyRequestCb>();
  const completeListeners = createListenerRegistry<ChatCompleteCb>();
  /** Runs this tab follows, by session. Detaching stops following, never the run. */
  const following = new Map<string, { runId: string; detach: AbortController }>();

  const canUseGlobal = session.role !== 'viewer';
  const workspaceFor = (scope: AgentScope) =>
    scope.kind === 'global' && canUseGlobal
      ? '__global_chat__'
      : workspaceIdFromScope(scope, getActiveWorkspaceId()) || session.workspaceId || '';

  const connFor = (workspaceId?: string) => {
    if (workspaceId && workspaceId !== '__global_chat__' && workspaceId !== session.workspaceId) {
      const saved = readSavedWebWorkspaces().find((w) => w.workspaceId === workspaceId);
      if (saved?.endpoint && saved?.token) return { endpoint: saved.endpoint, token: saved.token };
    }
    return { endpoint: session.endpoint, token: session.token };
  };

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
    onClarifyRequest: (request) => clarifyListeners.emit(sessionId, (cb) => cb(request)),
  });

  const emitComplete = (sessionId: string, result: VpsRunResult) => {
    completeListeners.emit(sessionId, (cb) => cb({
      ok: result.ok,
      response: result.response,
      stopped: result.stopped,
      runId: result.runId,
      ...(result.error && !result.stopped ? { error: result.error } : {}),
    }));
  };

  /** Follow a run to the end and report it; replaces any run this tab followed for the session. */
  const follow = (sessionId: string, start: FollowVpsRunOptions['start'], extra?: VpsRunHandlers, workspaceId?: string) => {
    following.get(sessionId)?.detach.abort();
    const detach = new AbortController();
    const runId = start.kind === 'start' ? start.body.runId : start.runId;
    following.set(sessionId, { runId, detach });
    const conn = connFor(workspaceId ?? (start.kind === 'start' ? start.body.workspaceId : undefined));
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
        if (following.get(sessionId)?.runId !== runId) return;
        following.delete(sessionId);
        emitComplete(sessionId, result);
      },
      () => undefined,
    ).finally(() => {
      if (following.get(sessionId)?.runId === runId) following.delete(sessionId);
    });
    return run;
  };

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
      const workspaceId =
        requested === '__global_chat__' && canUseGlobal ? '__global_chat__' : (session.workspaceId || requested);
      if (!workspaceId) {
        return { ok: true, conversationSessionIds: [] };
      }
      try {
        const conversationSessionIds = await fetchVpsRunningSessions(session.endpoint, session.token, workspaceId);
        return { ok: true, conversationSessionIds };
      } catch {
        return { ok: true, conversationSessionIds: [] };
      }
    },
    getScopeRunStatus: async (scopeRef, sessionId) => {
      const requested = scopeIdFromRef(scopeRef, getActiveWorkspaceId());
      const workspaceId =
        requested === '__global_chat__' && canUseGlobal ? '__global_chat__' : (session.workspaceId || requested);
      if (!workspaceId || !sessionId) {
        return { ok: true, active: false };
      }
      try {
        const active = await fetchVpsActiveRun(session.endpoint, session.token, workspaceId, sessionId);
        return active
          ? { ok: true, active: true, sessionId: active.runId, conversationSessionId: sessionId }
          : { ok: true, active: false };
      } catch {
        return { ok: true, active: false };
      }
    },
    newSession: async () => {
      const sessionId = `vps-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return { ok: true, sessionId, activeSessionId: sessionId };
    },
    conversationChat: async (scope, sessionId, message, mentionedWorkspaceIds, requestContext, attachments, truncateAt, trace) => {
      const workspaceId = workspaceFor(scope);
      if (!workspaceId) {
        return { ok: false, error: 'No active workspace selected.' };
      }
      const llm = readStoredWebLlmConfig();
      const runId = trace?.runId || randomUuid();
      const sanitizedContext = sanitizeRequestContext(requestContext);
      const mentioned = Array.isArray(mentionedWorkspaceIds) && mentionedWorkspaceIds.length > 0
        ? mentionedWorkspaceIds
        : undefined;
      const readyAttachments = Array.isArray(attachments)
        ? attachments.filter((att) => Boolean(att && att.path))
        : [];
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
      // Resolve once the daemon accepts (or refuses) the run; the reply streams after.
      return await new Promise((resolve) => {
        let settled = false;
        const settle = (value: { ok: boolean; sessionId?: string; error?: string }) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        follow(sessionId, {
          kind: 'start',
          body: {
            ...(isH5AgentTab() || !isMobileWebViewport() ? { interactiveWorkers: true } : {}),
            workspaceId,
            sessionId,
            runId,
            message,
            ...(session.senderName ? { senderName: session.senderName } : {}),
            ...(session.clientId ? { clientId: session.clientId } : {}),
            ...(llm ? { llm } : {}),
            ...(sanitizedContext ? { requestContext: sanitizedContext } : {}),
            ...(mentioned ? { mentionedWorkspaceIds: mentioned } : {}),
            ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
            ...(typeof truncateAt === 'number' && truncateAt >= 0 ? { truncateAt } : {}),
            ...(federatedWorkspaces.length > 0 ? { federatedWorkspaces } : {}),
          },
        }, {
          onAccepted: () => settle({ ok: true, sessionId }),
        }).then(
          (result) => settle(result.ok || result.stopped ? { ok: true, sessionId } : { ok: false, error: result.error }),
          (err: unknown) => {
            if (err instanceof VpsRunStartError && err.code === 'agent_not_configured') {
              openWebModelSettingsModal(session);
            }
            if (following.get(sessionId)?.runId === runId) following.delete(sessionId);
            settle({ ok: false, error: err instanceof Error ? err.message : String(err) });
          },
        );
      });
    },
    conversationAttach: async (scope, sessionId) => {
      const workspaceId = workspaceFor(scope);
      if (!workspaceId || following.has(sessionId)) return { ok: true, running: false };
      try {
        const active = await fetchVpsActiveRun(session.endpoint, session.token, workspaceId, sessionId);
        if (!active) return { ok: true, running: false };
        const messages = await loadMessages(workspaceId, sessionId);
        const { snapshot, after } = conversationSnapshotFromVpsRun(conversationKey(scope, sessionId), messages, active);
        void follow(sessionId, { kind: 'follow', runId: active.runId, after, initial: active });
        return { ok: true, running: true, snapshot };
      } catch {
        return { ok: true, running: false };
      }
    },
    conversationAbort: async (scope, sessionId) => {
      const workspaceId = workspaceFor(scope);
      const active = following.get(sessionId);
      try {
        // Keep following: the stopped reply arrives as the run's complete event.
        const stopped = await abortVpsRun(session.endpoint, session.token, {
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
      try {
        return await answerVpsClarification(session.endpoint, session.token, {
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
      const workspaceId = session.workspaceId || getActiveWorkspaceId() || '';
      if (!workspaceId) return { ok: false, error: 'No active workspace selected.' };
      const active = following.get(sessionId);
      try {
        return await answerVpsClarification(session.endpoint, session.token, {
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
    onClarifyRequest: (sessionId, cb) => clarifyListeners.subscribe(sessionId, cb),
    onChatComplete: (sessionId, cb) => completeListeners.subscribe(sessionId, cb),
  };
}
