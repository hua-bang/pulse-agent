import {
  conversationKey,
  conversationKeyId,
  type ConversationSendInput,
  type ConversationSnapshot,
} from '../../../shared/conversation-runtime';
import { BrowserWindow, ipcMain, type WebContents } from 'electron';
import { SessionStore } from '../sessions/store/session-store';
import type { AgentScope, AgentScopeRef, ChatResponse } from '../types';
import type { CanvasAgent } from '../canvas-agent';
import type { CanvasAgentService } from '../service';
import { ConversationRuntimeService } from './conversation-service';
import { scopeSessionStoreId, type AgentRequestContext, type ChatImageAttachment } from '../../../shared/agent-chat';
import { isPerfChatReplayRequest, replayPerfChatStream } from '../run/perf-chat-replay';
import { onCompactionPhase } from '../run/compaction-status';
import { tracedAssertWorkspaceAvailable } from '../workspace/traced-workspace-availability';
import { trackTelemetry } from '../../telemetry/ipc';
import { startAgentTurnTelemetry, type AgentTurnTrigger } from '../../telemetry/agent-turn';
import { resolveTurnExecution } from '../../remote/chat-room/execution';
import { setWorkspaceDelegationRunner } from '../tools/agents';

let service: ConversationRuntimeService | null = null;
const delegatedWorkerSessions = new Map<string, string>();

export function getConversationRuntimeService(
  loadService: () => Promise<unknown>,
): ConversationRuntimeService {
  if (!service) {
    // The agent service loads on first use. Every path to a live agent goes
    // through activateScope, which loads it, so getAgent can stay synchronous.
    let agentService: CanvasAgentService | undefined;
    const load = async (): Promise<CanvasAgentService> => {
      const loaded = await loadService() as CanvasAgentService;
      agentService = loaded;
      return loaded;
    };
    service = new ConversationRuntimeService(
      (scope) => agentService?.getAgentForScope(scope),
      (storeId, scope) => ({
        create: async (sessionId, messages) => (await load()).sessionMutations.createStoredConversation(scope, async () => {
          await new SessionStore(storeId, scope).createConversationById(sessionId, messages);
        }),
        loadMessages: async (sessionId) => (
          (await load()).sessionMutations.readConversation(scope, sessionId)
        ),
        persist: async (sessionId, messages) => (
          (await load()).sessionMutations.replaceConversationMessages(scope, sessionId, messages)
        ),
      }),
      async (scope, sessionId, operation) => (
        (await load()).sessionMutations.runChat(scope, operation, sessionId)
      ),
      async (scope) => (await load()).activateScope(scope),
      tracedAssertWorkspaceAvailable,
      async (scope, input) => scope.kind === 'scheduled' ? null : resolveTurnExecution(scopeSessionStoreId(scope), input),
    );
    const activeService = service;
    activeService.onBackgroundUpdate?.((scope, sessionId, messages) => {
      const targets = new Set<WebContents>(subscribersFor(scope, sessionId));
      if (typeof BrowserWindow?.getAllWindows === 'function') {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) targets.add(win.webContents);
        }
      }
      send(targets, 'conversation-updated', sessionId, { messages });
    });
    setWorkspaceDelegationRunner(async (req) => {
      const existing = req.sessionId || delegatedWorkerSessions.get(req.workspaceId);
      const workerSessionId = existing || `conv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const reused = Boolean(existing);
      delegatedWorkerSessions.set(req.workspaceId, workerSessionId);
      const scope: AgentScope = { kind: 'workspace', workspaceId: req.workspaceId };
      if (!req.wait) {
        void activeService.chat(scope, workerSessionId, req.task).catch(() => undefined);
        return {
          ok: true,
          dispatched: true,
          nodeId: 'local',
          workspaceId: req.workspaceId,
          sessionId: workerSessionId,
          reused,
          summary: `Dispatched asynchronously to worker session ${workerSessionId}.`,
        };
      }
      const res = await activeService.chat(scope, workerSessionId, req.task);
      const summary = typeof res.response === 'string' && res.response.trim()
        ? res.response.trim().slice(0, 3000)
        : undefined;
      return {
        ok: res.ok,
        nodeId: 'local',
        workspaceId: req.workspaceId,
        sessionId: workerSessionId,
        reused,
        ...(summary ? { summary } : {}),
        ...(res.error ? { error: res.error } : {}),
      };
    });
  }
  return service;
}

const resolveScope = (payload: AgentScopeRef): AgentScope => {
  if (payload.scope?.kind === 'global') return { kind: 'global' };
  if (payload.scope?.kind === 'scheduled' && payload.scope.taskId) {
    return { kind: 'scheduled', taskId: payload.scope.taskId };
  }
  if (payload.scope?.kind === 'workspace' && payload.scope.workspaceId) {
    return { kind: 'workspace', workspaceId: payload.scope.workspaceId };
  }
  return { kind: 'global' };
};

/**
 * Windows that receive a conversation's stream events: the window that sent
 * a turn, plus any window that attached to it later (renderer reload, another
 * window). Destroyed windows are pruned as events are sent.
 */
const turnSubscribers = new Map<string, Set<WebContents>>();

const subscribersFor = (scope: AgentScope, sessionId: string): Set<WebContents> => {
  const id = conversationKeyId(conversationKey(scope, sessionId));
  let subscribers = turnSubscribers.get(id);
  if (!subscribers) {
    subscribers = new Set();
    turnSubscribers.set(id, subscribers);
  }
  return subscribers;
};

const send = (subscribers: Set<WebContents>, channel: string, sessionId: string, data: unknown): void => {
  for (const subscriber of [...subscribers]) {
    if (subscriber.isDestroyed()) {
      subscribers.delete(subscriber);
      continue;
    }
    subscriber.send(`canvas-agent:${channel}:${sessionId}`, data);
  }
};

/**
 * Runs one turn and streams it to every window subscribed to the
 * conversation, ending with `chat-complete`. Renderer sends and main-started
 * turns (scheduled runs) share it, so a window that attaches mid-turn gets
 * the live reply either way. Resolves after `chat-complete` is sent.
 * `trigger` only labels the turn's telemetry.
 */
export async function chatToSubscribers(
  runtime: ConversationRuntimeService,
  scope: AgentScope,
  sessionId: string,
  message: string,
  input?: Omit<ConversationSendInput, 'message'>,
  trigger: AgentTurnTrigger = 'schedule',
): Promise<ChatResponse> {
  const subscribers = subscribersFor(scope, sessionId);
  const stopCompaction = onCompactionPhase(sessionId, phase => send(subscribers, 'compaction', sessionId, { phase }));
  const turnTelemetry = startAgentTurnTelemetry({
    scope: scope.kind,
    trigger,
    requestContext: input?.requestContext,
    attachmentCount: input?.attachments?.length,
    mentionedWorkspaceCount: input?.mentionedWorkspaceIds?.length,
  }, trackTelemetry);
  let result: ChatResponse;
  try {
    result = await runtime.chat(scope, sessionId, message, {
      onText: (delta) => send(subscribers, 'text-delta', sessionId, delta),
      onReasoning: (delta) => send(subscribers, 'reasoning-delta', sessionId, delta),
      onToolCall: (data) => {
        turnTelemetry.toolCall(data.name);
        send(subscribers, 'tool-call', sessionId, data);
      },
      onToolResult: (data) => send(subscribers, 'tool-result', sessionId, data),
      onToolInputStart: (data) => send(subscribers, 'tool-input-start', sessionId, data),
      onToolInputDelta: (data) => send(subscribers, 'tool-input-delta', sessionId, data),
      onToolInputEnd: (data) => send(subscribers, 'tool-input-end', sessionId, data),
      onClarificationResolved: (id) => send(subscribers, 'clarify-resolved', sessionId, id),
      onClarificationRequest: (req) => send(subscribers, 'clarify-request', sessionId, req),
      onRoleTurnStart: (ev) => send(subscribers, 'role-turn-start', sessionId, ev),
      onRoleTurnEnd: (ev) => send(subscribers, 'role-turn-end', sessionId, ev),
    }, input);
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    stopCompaction();
  }
  turnTelemetry.finish(result);
  send(subscribers, 'chat-complete', sessionId, result);
  return result;
}

/** Daemon runs a window follows without a local turn (started by another member). */
const remoteFollowers = new Map<string, { runId: string; detach: AbortController; sender: WebContents }>();

const remoteFollowerFor = (scope: AgentScope, sessionId: string) => {
  const prefix = `${conversationKeyId(conversationKey(scope, sessionId))}\u0000`;
  for (const [id, follower] of remoteFollowers) {
    if (id.startsWith(prefix)) return follower;
  }
  return undefined;
};

/**
 * Attach a window to a run the VPS daemon is executing for this
 * conversation. Events go to that window over the usual per-session
 * channels and end with `chat-complete`, as for a local turn.
 */
async function attachRemoteRunToWindow(
  runtime: ConversationRuntimeService,
  sender: WebContents,
  scope: AgentScope,
  sessionId: string,
): Promise<{ ok: boolean; running: boolean; snapshot?: ConversationSnapshot; eventsAfterSnapshot?: boolean }> {
  const id = `${conversationKeyId(conversationKey(scope, sessionId))}\u0000${sender.id}`;
  remoteFollowers.get(id)?.detach.abort();
  remoteFollowers.delete(id);
  const detach = new AbortController();
  const subscribers = new Set([sender]);
  try {
    const attached = await runtime.attachRemoteRun(scope, sessionId, {
      onText: (delta) => send(subscribers, 'text-delta', sessionId, delta),
      onReasoning: (delta) => send(subscribers, 'reasoning-delta', sessionId, delta),
      onToolCall: (call) => send(subscribers, 'tool-call', sessionId, call),
      onToolResult: (result) => send(subscribers, 'tool-result', sessionId, result),
      onToolInputStart: (chunk) => send(subscribers, 'tool-input-start', sessionId, chunk),
      onToolInputDelta: (chunk) => send(subscribers, 'tool-input-delta', sessionId, chunk),
      onToolInputEnd: (chunk) => send(subscribers, 'tool-input-end', sessionId, chunk),
      onClarifyResolved: (id) => send(subscribers, 'clarify-resolved', sessionId, id),
      onClarifyRequest: (req) => send(subscribers, 'clarify-request', sessionId, req),
    }, detach.signal);
    if (!attached || detach.signal.aborted) return { ok: true, running: false };
    if (sender.isDestroyed()) {
      detach.abort();
      return { ok: true, running: false };
    }
    const runId = attached.snapshot.runId ?? '';
    remoteFollowers.set(id, { runId, detach, sender });
    void attached.done.then((result) => {
      if (remoteFollowers.get(id)?.detach !== detach) return;
      remoteFollowers.delete(id);
      const response: ChatResponse = result.ok || result.stopped
        ? { ok: true, response: result.response, runId: result.runId, stopped: result.stopped }
        : { ok: false, runId: result.runId, error: result.error };
      send(subscribers, 'chat-complete', sessionId, response);
    }, () => {
      if (remoteFollowers.get(id)?.detach === detach) remoteFollowers.delete(id);
    });
    return { ok: true, running: true, snapshot: attached.snapshot, eventsAfterSnapshot: true };
  } catch {
    return { ok: true, running: false };
  }
}

export interface ConversationRuntimeChatPayload {
  scope: AgentScope;
  sessionId: string;
  message: string;
  mentionedWorkspaceIds?: string[];
  requestContext?: AgentRequestContext;
  attachments?: ChatImageAttachment[];
  truncateAt?: number;
  trace?: ConversationSendInput['trace'];
}

/**
 * IPC surface for the conversation-runtime path. The renderer drives a
 * conversation by key (scope + sessionId) and receives the same per-session
 * stream events as the legacy protocol, so the existing renderer listeners
 * work unchanged while main owns per-conversation state.
 */
export function setupConversationRuntimeIpc(loadService: () => Promise<CanvasAgentService>): void {
  const ensure = (): ConversationRuntimeService => getConversationRuntimeService(loadService);

  ipcMain.handle(
    'canvas-agent:conversation-enqueue',
    (_event, payload: { scope: AgentScope; sessionId: string; input: ConversationSendInput }) =>
      ensure().enqueue(payload.scope, payload.sessionId, payload.input),
  );

  ipcMain.handle(
    'canvas-agent:conversation-chat',
    async (
      event,
      payload: ConversationRuntimeChatPayload,
    ) => {
      const runtime = ensure();
      const { scope, sessionId, message, mentionedWorkspaceIds, requestContext, attachments, truncateAt } = payload;
      if (isPerfChatReplayRequest(message, process.env.PULSE_CANVAS_PERF === '1')) {
        void replayPerfChatStream(event.sender, sessionId);
        return { ok: true, sessionId };
      }
      const agentService = await loadService();
      subscribersFor(scope, sessionId).add(event.sender);
      const releaseRun = agentService.sessionMutations.reserveRun(scope, sessionId);
      void chatToSubscribers(runtime, scope, sessionId, message, {
        mentionedWorkspaceIds,
        requestContext,
        attachments,
        truncateAt,
        trace: payload.trace
          && typeof payload.trace.runId === 'string'
          && /^[a-zA-Z0-9-]{1,100}$/.test(payload.trace.runId)
          && Number.isFinite(payload.trace.submittedAt)
          && payload.trace.submittedAt <= Date.now()
          ? payload.trace : undefined,
      }, 'user').finally(releaseRun);
      return { ok: true, sessionId };
    },
  );

  // Synchronous on purpose: the snapshot and the subscription are taken in
  // one main-process task, and per-window IPC is ordered. Stream events the
  // renderer receives before this reply are already in the snapshot; events
  // after it are new.
  ipcMain.handle(
    'canvas-agent:conversation-attach',
    (event, payload: { scope: AgentScope; sessionId: string }) => {
      const snapshot = ensure().liveSnapshot(payload.scope, payload.sessionId);
      if (!snapshot) {
        // LAN peers can start a daemon run even when this desktop executes locally.
        return payload.scope.kind !== 'scheduled'
          ? attachRemoteRunToWindow(ensure(), event.sender, payload.scope, payload.sessionId)
          : { ok: true, running: false };
      }
      subscribersFor(payload.scope, payload.sessionId).add(event.sender);
      return { ok: true, running: true, snapshot };
    },
  );

  ipcMain.handle(
    'canvas-agent:conversation-abort',
    async (_event, payload: { scope: AgentScope; sessionId: string }) => {
      if (ensure().abort(payload.scope, payload.sessionId)) return { ok: true };
      const followed = remoteFollowerFor(payload.scope, payload.sessionId);
      if (!followed) return { ok: false };
      return { ok: await ensure().abortRemoteRun(payload.scope, payload.sessionId, followed.runId) };
    },
  );

  ipcMain.handle(
    'canvas-agent:conversation-running-sessions',
    async (_event, payload: { scope: AgentScope }) => ({
      ok: true,
      conversationSessionIds: await ensure().runningSessionIds(resolveScope(payload)),
    }),
  );

  ipcMain.handle(
    'canvas-agent:conversation-stop-relay',
    (_event, payload: { scope: AgentScope; sessionId: string }) => {
      return { ok: ensure().stopRelay(payload.scope, payload.sessionId) };
    },
  );

  ipcMain.handle(
    'canvas-agent:conversation-clarify-answer',
    async (_event, payload: { scope: AgentScope; sessionId: string; requestId: string; answer: string }) => {
      const runtime = ensure();
      if (runtime.answerClarification(payload.scope, payload.sessionId, payload.requestId, payload.answer)) {
        return { ok: true };
      }
      const remoteOk = await runtime.answerRemoteClarification(
        payload.scope,
        payload.sessionId,
        payload.requestId,
        payload.answer,
        remoteFollowerFor(payload.scope, payload.sessionId)?.runId,
      );
      return { ok: remoteOk };
    },
  );
}

export function teardownConversationRuntime(): void {
  turnSubscribers.clear();
  for (const follower of remoteFollowers.values()) follower.detach.abort();
  remoteFollowers.clear();
  service?.disposeAll();
  service = null;
}
