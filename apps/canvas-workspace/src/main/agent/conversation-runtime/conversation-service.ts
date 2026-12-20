import { randomUUID } from 'crypto';
import {
  beginCanvasHostRun,
  failCanvasHostRun,
  markCanvasHostScopeReady,
  traceCanvasScopeActivation,
} from '../observability/host-run';
import { publishAgentTraceEvent } from '../../../plugins/main';
import type { AgentScope, CanvasAgentMessage, ChatResponse } from '../types';
import type { CanvasAgent } from '../canvas-agent';
import { scopeSessionStoreId } from '../../../shared/agent-chat';
import { conversationKey, conversationKeyId } from '../../../shared/conversation-runtime';
import type { ConversationTurnExternal, TurnRunnerResult } from './conversation-runtime';
import type { ConversationSendInput, ConversationSnapshot } from '../../../shared/conversation-runtime';
import { ConversationRuntimeRegistry } from './conversation-runtime-registry';
import { createConversationRunner } from './conversation-runner';
import {
  abortRemoteRun,
  answerRemoteClarification,
  attachRemoteRun,
  buildDesktopVpsBody,
  createVpsConversationRunner,
  type RemoteRunAttachment,
  type VpsRunnerDeps,
  type VpsFollowerDeps,
} from './vps-conversation-runner';
import {
  formatWorkerCompletionPrompt,
  sharedStructuredWorkerManager,
} from '@pulse-coder/canvas-agent-tools';
import { enqueueVpsTurn } from '../../../shared/vps-agent/conversation-client';
import { fetchVpsActiveRun, fetchVpsRunningSessions, type VpsRunHandlers } from '../../../shared/vps-agent/run-stream';
import { resolveChatRoomTarget, startLocalRoomTurn } from '../../remote/chat-room/local-turn';
import { resolveRemoteWorkspaceSenderName } from '../../remote/config';

/** Structural store surface the service drives (injectable for tests). */
export interface ConversationStoreAdapter {
  create(sessionId: string, messages: CanvasAgentMessage[]): Promise<void>;
  loadMessages(sessionId: string): Promise<CanvasAgentMessage[] | null>;
  persist(sessionId: string, messages: CanvasAgentMessage[]): Promise<void>;
}

/**
 * Service facade for the conversation-runtime architecture. One registry per
 * scope (a workspace = one shared CanvasAgent + one registry); each
 * conversation key owns an independent runtime (messages, queue, abort,
 * clarification, persistence). The shared agent stays the stateless engine
 * seam. Two conversations in one workspace run fully in parallel; a second
 * turn against the SAME conversation is queued, never interleaved.
 */
export class ConversationRuntimeService {
  private readonly registries = new Map<string, ConversationRuntimeRegistry>();
  private readonly pendingRegistries = new Map<string, Promise<ConversationRuntimeRegistry>>();
  private readonly stores = new Map<string, ConversationStoreAdapter>();
  /** Only the active turn chooses the owner of its controls. */
  private readonly vpsChat = new Map<string, VpsRunnerDeps>();
  private readonly scopeBySessionId = new Map<string, AgentScope>();

  private readonly backgroundUpdateListeners = new Set<
    (scope: AgentScope, sessionId: string, messages: CanvasAgentMessage[]) => void
  >();

  onBackgroundUpdate(
    listener: (scope: AgentScope, sessionId: string, messages: CanvasAgentMessage[]) => void,
  ): () => void {
    this.backgroundUpdateListeners.add(listener);
    return () => {
      this.backgroundUpdateListeners.delete(listener);
    };
  }

  constructor(
    private readonly getAgent: (scope: AgentScope) => CanvasAgent | undefined,
    private readonly storeAdapterFactory: (
      storeId: string,
      scope: AgentScope,
    ) => ConversationStoreAdapter,
    private readonly runConversation?: <T>(
      scope: AgentScope,
      sessionId: string,
      operation: () => Promise<T>,
    ) => Promise<T | null>,
    private readonly activateScope?: (scope: AgentScope) => Promise<void>,
    private readonly assertScopeAvailable: (scope: AgentScope) => Promise<void> = async () => undefined,
    /** Resolves VPS runner deps when a workspace's chat runs on its daemon. */
    private readonly resolveVpsChat: (
      scope: AgentScope, input: ConversationSendInput,
    ) => Promise<VpsRunnerDeps | null> = async () => null,
  ) {
    sharedStructuredWorkerManager.onDidFinish((snapshot) => {
      const sid = snapshot.sessionId;
      if (!sid) return;
      const scope = this.scopeBySessionId.get(sid);
      if (!scope || this.vpsChat.has(conversationKeyId(conversationKey(scope, sid)))) return;
      if (!sharedStructuredWorkerManager.consumeAutoRelayBudget(sid, 5)) return;
      void this.chat(scope, sid, formatWorkerCompletionPrompt(snapshot)).then(async (res) => {
        if (!res.ok || this.backgroundUpdateListeners.size === 0) return;
        const store = this.stores.get(scopeKey(scope));
        const messages = store ? await store.loadMessages(sid).catch(() => null) : null;
        if (!messages) return;
        for (const listener of this.backgroundUpdateListeners) {
          listener(scope, sid, messages);
        }
      });
    });
  }

  private async registryFor(scope: AgentScope): Promise<ConversationRuntimeRegistry> {
    await this.assertScopeAvailable(scope);
    const key = scopeKey(scope);
    const existing = this.registries.get(key);
    if (existing) {
      await this.activateScope?.(scope);
      return existing;
    }

    const pending = this.pendingRegistries.get(key);
    if (pending) return pending;

    // Conversation IPC can be the first request after app startup. The
    // legacy chat path activates the scope before reaching the runtime, but
    // this service must preserve that guarantee for the direct path too.
    const creation = this.createRegistry(scope, key);
    this.pendingRegistries.set(key, creation);
    try {
      return await creation;
    } finally {
      if (this.pendingRegistries.get(key) === creation) {
        this.pendingRegistries.delete(key);
      }
    }
  }

  private async createRegistry(
    scope: AgentScope,
    key: string,
  ): Promise<ConversationRuntimeRegistry> {
    if (!this.getAgent(scope) && this.activateScope) {
      await this.activateScope(scope);
    }
    await this.assertScopeAvailable(scope);
    const agent = this.getAgent(scope);
    if (!agent) throw new Error(`No active agent for scope ${key}`);
    const storeId = scopeSessionStoreId(scope);
    const storeAdapter = this.storeAdapterFactory(storeId, scope);
    this.stores.set(key, storeAdapter);
    const registry = new ConversationRuntimeRegistry({
      create: (conversationKey) => {
        const id = conversationKeyId(conversationKey);
        return {
          key: conversationKey,
          loadMessages: async () => (
            await storeAdapter.loadMessages(conversationKey.sessionId) ?? []
          ),
          persist: (messages) => storeAdapter.persist(conversationKey.sessionId, messages),
          resolveSenderName: () =>
            scope.kind === 'workspace' ? resolveRemoteWorkspaceSenderName(scope.workspaceId) : undefined,
          runTurn: createConversationRunner(agent),
          remoteRunner: async input => {
            if (input.message.startsWith('[Worker Event]')) return null;
            const vps = await this.resolveVpsChat(scope, input);
            if (!vps) return null;
            this.vpsChat.set(id, vps);
            return createVpsConversationRunner(vps);
          },
          withTurnLease: async (operation) => {
            const guarded = async () => {
              await this.assertScopeAvailable(scope);
              try {
                return await operation();
              } finally {
                this.vpsChat.delete(id);
              }
            };
            if (!this.runConversation) return guarded();
            const result = await this.runConversation(
              scope,
              conversationKey.sessionId,
              guarded,
            );
            return result ?? {
              response: '',
              code: 'CHAT_SCOPE_BUSY',
              error: 'This conversation is already running.',
            };
          },
        };
      },
    });
    this.registries.set(key, registry);
    return registry;
  }

  /** Create a durable session without moving the scope's UI current pointer. */
  async provisionSession(
    scope: AgentScope,
    messages: CanvasAgentMessage[] = [],
  ): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
    try {
      await this.registryFor(scope);
      const sessionId = randomUUID();
      const store = this.stores.get(scopeKey(scope));
      if (!store) throw new Error(`No conversation store for scope ${scopeKey(scope)}`);
      await store.create(sessionId, messages);
      return { ok: true, sessionId };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Check a durable session without moving the scope's UI current pointer. */
  async hasSession(scope: AgentScope, sessionId: string): Promise<boolean> {
    await this.registryFor(scope);
    const store = this.stores.get(scopeKey(scope));
    if (!store) return false;
    return (await store.loadMessages(sessionId)) !== null;
  }

  /** Copy durable history into a new pointer-neutral session in the target scope. */
  async copySessionToScope(
    sourceScope: AgentScope,
    sourceSessionId: string,
    targetScope: AgentScope,
  ): Promise<{ ok: boolean; sessionId?: string; messageCount?: number; error?: string }> {
    try {
      await this.registryFor(sourceScope);
      const sourceStore = this.stores.get(scopeKey(sourceScope));
      if (!sourceStore) throw new Error(`No conversation store for scope ${scopeKey(sourceScope)}`);
      const messages = await sourceStore.loadMessages(sourceSessionId);
      if (messages === null) return { ok: false, error: 'Source session not found' };
      const created = await this.provisionSession(targetScope, messages);
      return created.ok
        ? { ok: true, sessionId: created.sessionId, messageCount: messages.length }
        : created;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async enqueue(scope: AgentScope, sessionId: string, input: ConversationSendInput) {
    const expected = input.requestContext?.expectedConversationSessionId;
    if (!sessionId || (expected && sessionId !== expected) || input.truncateAt !== undefined) {
      return { ok: false, error: 'Invalid queued conversation turn.' };
    }
    try {
      await this.assertScopeAvailable(scope);
      const deps = await this.resolveVpsChat(scope, input);
      if (!deps) return { ok: false, fallback: true };
      const target = await deps.resolveTarget();
      if (!target) return { ok: false, error: 'The conversation host is unavailable.' };
      const body = await buildDesktopVpsBody(deps, target, sessionId, input);
      return enqueueVpsTurn(target, body, deps.fetchImpl);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Run one turn against a conversation. The runtime owns the queue. */
  async chat(
    scope: AgentScope,
    sessionId: string,
    message: string,
    external?: ConversationTurnExternal,
    input?: Omit<ConversationSendInput, 'message'>,
  ): Promise<ChatResponse> {
    this.scopeBySessionId.set(sessionId, scope);
    if (!message.startsWith('[Worker Event]')) {
      sharedStructuredWorkerManager.resetAutoRelayCount(sessionId);
    }
    const timing = beginCanvasHostRun(scope.kind, input?.trace?.runId, sessionId);
    timing.deferCompletion = true;
    if (input?.trace) {
      publishAgentTraceEvent({
        type: 'milestone', runId: timing.runId, timestamp: input.trace.submittedAt,
        milestone: 'ui.request-dispatched', owner: 'renderer',
      });
    }
    let outcome: TurnRunnerResult | undefined;
    const finishRoomTurn = scope.kind !== 'scheduled' && !message.startsWith('[Worker Event]')
      ? startLocalRoomTurn(scopeSessionStoreId(scope), sessionId, {
        read: () => this.liveSnapshot(scope, sessionId),
        abort: () => this.abort(scope, sessionId),
        answer: (id, answer) => {
          const accepted = this.answerClarification(scope, sessionId, id, answer);
          if (accepted) external?.onClarificationResolved?.(id);
          return accepted;
        },
      })
      : undefined;
    try {
      const registry = await traceCanvasScopeActivation(timing, () => this.registryFor(scope));
      markCanvasHostScopeReady(timing);
      const runtime = await registry.open(conversationKey(scope, sessionId));
      const result = await runtime.sendAndWait({ message, ...input }, {
        ...external,
        performanceTiming: timing,
        localLease: Boolean(finishRoomTurn),
      });
      outcome = result;
      publishAgentTraceEvent({
        type: 'run.completed', runId: timing.runId, timestamp: Date.now(),
        status: result?.error || !result ? 'error' : result.stopped ? 'stopped' : 'success',
      });
      if (!result) {
        return { ok: false, runId: timing.runId, code: 'CHAT_SCOPE_BUSY', error: 'This conversation is already running.' };
      }
      if (result.error) {
        return { ok: false, runId: timing.runId, code: result.code, error: result.error, assistantMessages: result.assistantMessages };
      }
      return {
        ok: true,
        response: result.response,
        assistantMessages: result.assistantMessages,
        runId: timing.runId,
        stopped: result.stopped,
      };
    } catch (err) {
      failCanvasHostRun(timing, err);
      return { ok: false, runId: timing.runId, error: err instanceof Error ? err.message : String(err) };
    } finally {
      // A slow LAN request must not delay chat-complete or the next local turn.
      void finishRoomTurn?.(outcome);
    }
  }

  /** Abort a conversation's active turn. */
  abort(scope: AgentScope, sessionId: string): boolean {
    const registry = this.registries.get(scopeKey(scope));
    const runtime = registry?.get(conversationKey(scope, sessionId));
    return runtime?.abort() ?? false;
  }

  /**
   * Live state of a running conversation for a renderer that lost its turn
   * stream. Synchronous and read-only: it never activates a scope, so a cold
   * or idle conversation returns null.
   */
  liveSnapshot(scope: AgentScope, sessionId: string): ConversationSnapshot | null {
    const runtime = this.registries.get(scopeKey(scope))?.get(conversationKey(scope, sessionId));
    const snapshot = runtime?.getSnapshot();
    return snapshot?.status === 'running' ? snapshot : null;
  }

  async runningSessionIds(scope: AgentScope): Promise<string[]> {
    const local = this.registries.get(scopeKey(scope))?.runningSessionIds() ?? [];
    if (scope.kind === 'scheduled') return local;
    try {
      const target = await resolveChatRoomTarget(scopeSessionStoreId(scope));
      if (!target) return local;
      const remote = await fetchVpsRunningSessions(target.endpoint, target.token, target.remoteWorkspaceId);
      return [...new Set([...local, ...remote])];
    } catch {
      return local;
    }
  }

  async runStatus(scope: AgentScope, sessionId: string) {
    const local = this.liveSnapshot(scope, sessionId);
    if (local) return { runId: local.runId, clarification: local.clarification };
    const deps = this.followerFor(scope, sessionId);
    const target = await deps?.resolveTarget().catch(() => null);
    if (!target) return null;
    const active = await fetchVpsActiveRun(
      target.endpoint, target.token, target.remoteWorkspaceId, sessionId, deps?.fetchImpl,
    ).catch(() => null);
    return active ? { runId: active.runId, clarification: active.pendingClarification } : null;
  }

  /**
   * Graceful multi-role relay stop for a conversation's in-flight turn (the
   * agent owns the relay segment queue; stop lets the current segment finish
   * and skips the rest).
   */
  stopRelay(scope: AgentScope, sessionId: string): boolean {
    const agent = this.getAgent(scope);
    return agent?.stopRelay(sessionId) ?? false;
  }

  /** Answer a pending clarification in a conversation. */
  answerClarification(scope: AgentScope, sessionId: string, requestId: string, answer: string): boolean {
    if (this.vpsChat.has(conversationKeyId(conversationKey(scope, sessionId)))) return false;
    const registry = this.registries.get(scopeKey(scope));
    const runtime = registry?.get(conversationKey(scope, sessionId));
    return runtime?.answerClarification(requestId, answer) ?? false;
  }

  // A local desktop can follow a phone's daemon run without changing where
  // the desktop executes its own turns.
  private followerFor(scope: AgentScope, sessionId: string): VpsFollowerDeps | undefined {
    if (scope.kind === 'scheduled') return undefined;
    return this.vpsChat.get(conversationKeyId(conversationKey(scope, sessionId))) ?? {
      resolveTarget: () => resolveChatRoomTarget(scopeSessionStoreId(scope)),
    };
  }

  async attachRemoteRun(
    scope: AgentScope,
    sessionId: string,
    handlers: VpsRunHandlers,
    signal?: AbortSignal,
  ): Promise<RemoteRunAttachment | null> {
    await this.registryFor(scope);
    const vps = this.followerFor(scope, sessionId);
    const store = this.stores.get(scopeKey(scope));
    if (!vps || !store) return null;
    return attachRemoteRun(
      vps,
      conversationKey(scope, sessionId),
      async () => await store.loadMessages(sessionId) ?? [],
      handlers,
      signal,
    );
  }

  /** Stop a daemon run this process only follows. */
  async abortRemoteRun(scope: AgentScope, sessionId: string, runId?: string): Promise<boolean> {
    const vps = this.followerFor(scope, sessionId);
    return vps ? abortRemoteRun(vps, sessionId, runId) : false;
  }

  /** Answer a pending clarification prompt on a daemon run. */
  async answerRemoteClarification(
    scope: AgentScope,
    sessionId: string,
    requestId: string,
    answer: string,
    followedRunId?: string,
  ): Promise<boolean> {
    const vps = followedRunId ? this.followerFor(scope, sessionId) : this.vpsChat.get(conversationKeyId(conversationKey(scope, sessionId)));
    if (!vps) return false;
    const ok = await answerRemoteClarification(vps, sessionId, requestId, answer, followedRunId);
    if (ok) {
      const runtime = this.registries.get(scopeKey(scope))?.get(conversationKey(scope, sessionId));
      runtime?.answerClarification(requestId, answer);
    }
    return ok;
  }

  /** Dispose all runtimes (app shutdown). */
  disposeAll(): void {
    for (const registry of this.registries.values()) registry.disposeAll();
    this.registries.clear();
    this.stores.clear();
    this.vpsChat.clear();
  }
}

const scopeKey = (scope: AgentScope): string => {
  if (scope.kind === 'workspace') return `workspace:${scope.workspaceId}`;
  if (scope.kind === 'scheduled') return `scheduled:${scope.taskId}`;
  return 'global';
};
