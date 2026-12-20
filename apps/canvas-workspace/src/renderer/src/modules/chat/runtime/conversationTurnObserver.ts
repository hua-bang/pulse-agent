import { pauseConversationQueue } from './useChatRunQueue';
import { contentText, finishContentBlocks } from '../../../../../shared/chat-content-blocks';
import type { MutableRefObject, SetStateAction } from 'react';
import type {
  AgentChatMessage,
  AgentScope,
  RelayProgress,
  ToolCallStatus,
} from '../../../types';
import {
  CHAT_RECOVERY_REJECTED,
  conversationKeyId,
  type ConversationKey,
} from '../../../../../shared/conversation-runtime';
import {
  appendConversationTextAt,
  appendConversationThinkingAt,
  appendConversationToolsAt,
  readConversationSnapshot,
  setConversationClarification,
  setConversationError,
  setConversationLoading,
  setConversationMessages,
  setConversationStreamingTools,
} from './conversationStore';
import { count } from '../../../perf/counters';
import { createConversationTextBatcher } from './conversationTextBatcher';
import { friendlyChatFailure, settleStreamTools } from './chatTurnOutcome';
import { recordConversationCompletion } from './conversationCompletionStore';
import { setConversationCompacting } from './conversationCompaction';

/** Surface state a turn observer updates besides the shared conversation store. */
export interface TurnObserverHooks {
  toolIdCounter: MutableRefObject<number>;
  setMessageTools: (ownerId: string, updater: SetStateAction<Map<number, ToolCallStatus[]>>) => void;
  setRelay: (ownerId: string, updater: SetStateAction<RelayProgress | null>) => void;
  onTurnComplete?: () => void;
  onSessionChanged?: (error: string) => void | Promise<void>;
}

interface TurnObserverOptions {
  key: ConversationKey;
  /** Renderer trace id of a turn sent from this surface. */
  runId?: string;
  /** First user text, used for background completion notices. */
  title: string;
  completionId: string;
  /** Edit/regenerate: restore the thread when main refuses the replacement. */
  restoreRecovery?: () => void;
  /** Buffer events while an attach snapshot is in flight. */
  paused?: boolean;
}

interface ResumeState {
  eventsAfterSnapshot?: boolean;
  assistantIndex: number;
  assistantText: string;
  tools: ToolCallStatus[];
}

export interface TurnObserver {
  resume: (state?: ResumeState) => void;
  dispose: () => void;
}

/** Conversations whose current turn already has a stream observer in this renderer. */
const observed = new Map<string, () => void>();

export function detachVerifiedTurn(key: ConversationKey) {
  observed.get(conversationKeyId(key))?.();
}

/**
 * Apply one turn's stream events to the conversation store, from the first
 * event to `chat-complete`. Sent turns start live; an attach starts paused,
 * then resumes from main's snapshot of the reply so far.
 */
export function observeConversationTurn(options: TurnObserverOptions, hooks: TurnObserverHooks): TurnObserver {
  const { key, runId } = options;
  const sessionId = key.sessionId;
  const id = conversationKeyId(key);
  const agent = window.canvasWorkspace.agent;

  let paused = options.paused ?? false;
  const buffered: Array<() => void> = [];
  let assistantIndex = -1;
  let assistantText = '';
  let segmentTools: ToolCallStatus[] = [];
  let settled = false;
  let unsubs: Array<() => void> = [];
  const TOOL_INPUT_DELTA_THROTTLE_MS = 32;
  let toolInputPublishTimer: number | undefined;
  let toolInputPublishDirty = false;
  let lastToolInputPublishAt = 0;

  const cancelToolInputPublish = () => {
    if (toolInputPublishTimer !== undefined) {
      window.clearTimeout(toolInputPublishTimer);
      toolInputPublishTimer = undefined;
    }
    toolInputPublishDirty = false;
  };

  const dispose = () => {
    cancelToolInputPublish();
    const active = unsubs;
    unsubs = [];
    active.forEach(unsubscribe => unsubscribe());
    if (observed.get(id) === dispose) observed.delete(id);
    setConversationCompacting(sessionId, false);
  };
  observed.set(id, dispose);
  // A compaction that ends without its own event ends at the next activity.
  const endCompaction = () => setConversationCompacting(sessionId, false);

  const ensureAssistant = () => {
    if (assistantIndex >= 0) return;
    const current = readConversationSnapshot(key).messages;
    assistantIndex = current.length;
    setConversationMessages(key, [...current, { role: 'assistant', content: '', contentBlocks: [], timestamp: Date.now(), runId }]);
  };

  const publishTools = () => {
    cancelToolInputPublish();
    appendConversationToolsAt(key, assistantIndex, segmentTools);
    setConversationStreamingTools(key, [...segmentTools]);
    if (assistantIndex >= 0) {
      const index = assistantIndex;
      hooks.setMessageTools(id, prev => new Map(prev).set(index, [...segmentTools]));
    }
  };

  const scheduleToolInputPublish = () => {
    const now = Date.now();
    const elapsed = now - lastToolInputPublishAt;
    if (elapsed >= TOOL_INPUT_DELTA_THROTTLE_MS && toolInputPublishTimer === undefined) {
      lastToolInputPublishAt = now;
      publishTools();
      return;
    }
    toolInputPublishDirty = true;
    if (toolInputPublishTimer === undefined) {
      const waitMs = Math.max(0, TOOL_INPUT_DELTA_THROTTLE_MS - elapsed);
      toolInputPublishTimer = window.setTimeout(() => {
        toolInputPublishTimer = undefined;
        if (toolInputPublishDirty) {
          lastToolInputPublishAt = Date.now();
          publishTools();
        }
      }, waitMs);
    }
  };

  const flushAssistantText = (delta: string) => {
    if (assistantIndex < 0) return;
    if (!appendConversationTextAt(key, assistantIndex, delta)) {
      assistantIndex = -1;
      ensureAssistant();
      appendConversationTextAt(key, assistantIndex, delta);
    }
    count('chat-stream-commit');
  };
  const flushAssistantThinking = (delta: string) => {
    if (assistantIndex < 0) return;
    if (!appendConversationThinkingAt(key, assistantIndex, delta)) {
      assistantIndex = -1;
      ensureAssistant();
      appendConversationThinkingAt(key, assistantIndex, delta);
    }
  };
  const textBatcher = createConversationTextBatcher(flushAssistantText);
  const thinkingBatcher = createConversationTextBatcher(flushAssistantThinking);
  const live = <T,>(handler: (payload: T) => void) => (payload: T) => {
    if (paused) buffered.push(() => handler(payload));
    else handler(payload);
  };

  const complete = (completeResult: Parameters<Parameters<typeof agent.onChatComplete>[1]>[0]) => {
    if (settled) return;
    settled = true;
    if (completeResult.stopped || !completeResult.ok) {
      pauseConversationQueue(id, Boolean(completeResult.stopped));
    }
    if (completeResult.code === CHAT_RECOVERY_REJECTED) options.restoreRecovery?.();
    if (completeResult.code === CHAT_RECOVERY_REJECTED || completeResult.code === 'CHAT_SESSION_CHANGED') {
      const error = completeResult.error ?? 'Conversation changed';
      setConversationError(key, error);
      setConversationLoading(key, false);
      hooks.setRelay(id, null);
      recordConversationCompletion(key, 'failed', completeResult.runId ?? options.completionId, options.title);
      dispose();
      if (completeResult.code === 'CHAT_SESSION_CHANGED') void hooks.onSessionChanged?.(error);
      return;
    }
    thinkingBatcher.flush();
    textBatcher.flush();
    settleStreamTools(segmentTools, completeResult.stopped);
    const current = readConversationSnapshot(key).messages;
    const target = current[assistantIndex];
    const finalContent = completeResult.stopped || !completeResult.ok
      ? assistantText || completeResult.response || target?.content || ''
      : completeResult.response || assistantText || target?.content || '';
    const contentBlocks = finishContentBlocks(target?.contentBlocks ?? [], finalContent);
    const turnStatus = completeResult.stopped
      ? 'stopped' as const
      : !completeResult.ok ? 'failed' as const : undefined;
    const failure = !completeResult.ok
      ? friendlyChatFailure(completeResult.error ?? '')
      : undefined;
    const roleMetadata = completeResult.speakerRole ? {
      speakerRoleId: completeResult.speakerRole.id,
      speakerRoleName: completeResult.speakerRole.name,
      speakerRoleColor: completeResult.speakerRole.color,
    } : {};
    const finalAssistant: AgentChatMessage = {
      ...(target?.role === 'assistant' ? target : {}),
      role: 'assistant',
      timestamp: target?.timestamp ?? Date.now(),
      content: contentText(contentBlocks),
      contentBlocks,
      toolCalls: segmentTools.length > 0 ? segmentTools : undefined,
      turnStatus,
      errorDetails: failure?.details,
      failureKind: failure?.kind,
      retryable: completeResult.stopped ? true : failure?.retryable,
      runId: completeResult.runId,
      ...roleMetadata,
    };
    if (target?.role === 'assistant') current[assistantIndex] = finalAssistant;
    else {
      assistantIndex = current.length;
      current.push(finalAssistant);
    }
    if (completeResult.assistantMessages?.length) {
      const firstIndex = assistantIndex;
      current.splice(firstIndex, 1, ...completeResult.assistantMessages);
      hooks.setMessageTools(id, previous => {
        const next = new Map(previous);
        completeResult.assistantMessages!.forEach((message, offset) => {
          next.set(firstIndex + offset, message.toolCalls ?? []);
        });
        return next;
      });
    }
    setConversationMessages(key, current);
    setConversationLoading(key, false);
    setConversationStreamingTools(key, []);
    setConversationClarification(key, null);
    hooks.setRelay(id, null);
    recordConversationCompletion(
      key,
      completeResult.stopped ? 'stopped' : completeResult.ok ? 'done' : 'failed',
      completeResult.runId ?? options.completionId,
      options.title,
    );
    // The failed assistant message already shows the outcome, its
    // diagnostics and retry. A conversation-level banner would repeat
    // the raw error and, unlike the message, would not survive reload.
    hooks.onTurnComplete?.();
    dispose();
  };

  unsubs = [
    agent.onTextDelta(sessionId, live(delta => {
      endCompaction();
      thinkingBatcher.flush();
      ensureAssistant();
      count('chat-stream-delta');
      assistantText += delta;
      textBatcher.push(delta);
    })),
    ...(agent.onReasoningDelta ? [agent.onReasoningDelta(sessionId, live(delta => {
      endCompaction();
      ensureAssistant();
      thinkingBatcher.push(delta);
    }))] : []),
    agent.onToolCall(sessionId, live(data => {
      endCompaction();
      thinkingBatcher.flush();
      textBatcher.flush();
      ensureAssistant();
      const existing = data.toolCallId
        ? segmentTools.find(t => t.toolCallId === data.toolCallId)
        : undefined;
      if (existing) {
        existing.args = data.args;
        existing.inputStreaming = false;
      } else {
        segmentTools.push({
          id: ++hooks.toolIdCounter.current,
          name: data.name,
          args: data.args,
          toolCallId: data.toolCallId,
          status: 'running', startedAt: Date.now(),
        });
      }
      publishTools();
    })),
    agent.onToolResult(sessionId, live(data => {
      const tool = data.toolCallId
        ? segmentTools.find(t => t.toolCallId === data.toolCallId)
        : segmentTools.find(t => t.name === data.name && t.status === 'running');
      if (tool) {
        tool.status = data.status ?? 'succeeded';
        tool.result = data.result;
        tool.error = data.error; tool.mcpApp = data.mcpApp;
        tool.inputStreaming = false; tool.finishedAt = Date.now();
      }
      publishTools();
    })),
    agent.onToolInputStart(sessionId, live(data => {
      endCompaction();
      textBatcher.flush();
      ensureAssistant();
      const existing = data.id
        ? segmentTools.find(t => t.toolCallId === data.id)
        : undefined;
      if (existing) {
        existing.name = data.toolName;
        if (existing.status === 'running') existing.inputStreaming = true;
      } else {
        segmentTools.push({
          id: ++hooks.toolIdCounter.current,
          name: data.toolName,
          toolCallId: data.id,
          status: 'running', startedAt: Date.now(),
          partialInput: '',
          inputStreaming: true,
        });
      }
      publishTools();
    })),
    agent.onToolInputDelta(sessionId, live(data => {
      const tool = data.id
        ? segmentTools.find(t => t.toolCallId === data.id)
        : undefined;
      if (tool) tool.partialInput = (tool.partialInput ?? '') + data.delta;
      scheduleToolInputPublish();
    })),
    agent.onToolInputEnd(sessionId, live(data => {
      const tool = data.id
        ? segmentTools.find(t => t.toolCallId === data.id)
        : undefined;
      if (tool) tool.inputStreaming = false;
      publishTools();
    })),
    agent.onCompaction(sessionId, live(data => {
      setConversationCompacting(sessionId, data.phase === 'start');
    })),
    agent.onClarifyRequest(sessionId, live(request => {
      ensureAssistant();
      setConversationClarification(key, request);
    })),
    agent.onClarifyResolved?.(sessionId, live(requestId => {
      if (readConversationSnapshot(key).clarification?.id === requestId) setConversationClarification(key, null);
    })) ?? (() => undefined),
    agent.onChatComplete(sessionId, live(complete)),
    agent.onRoleTurnStart(sessionId, live(event => {
      hooks.setRelay(id, current => ({
        speaking: event.index,
        total: event.total,
        queue: event.queue ?? [],
        ...(current?.stopping ? { stopping: true } : {}),
      }));
    })),
    agent.onRoleTurnEnd(sessionId, live(event => {
      hooks.setRelay(id, current => current ? {
        ...current,
        speaking: Math.max(current.speaking, event.index + 1),
      } : current);
    })),
  ];

  return {
    resume: (state) => {
      if (state) {
        assistantIndex = state.assistantIndex;
        assistantText = state.assistantText;
        segmentTools = state.tools;
        hooks.toolIdCounter.current = Math.max(hooks.toolIdCounter.current, ...state.tools.map(tool => tool.id));
      }
      paused = false;
      if (state?.eventsAfterSnapshot) {
        for (const apply of buffered) {
          if (settled) break;
          apply();
        }
      }
      buffered.length = 0;
    },
    dispose,
  };
}

const attaching = new Set<string>();

/**
 * Reconnect this renderer to a conversation whose turn is still running in
 * main, after the surface lost its stream (renderer reload, another window).
 * Local IPC includes early events in its snapshot. Daemon followers start
 * after the snapshot cursor, so even events racing the reply must be applied.
 */
export async function attachConversationTurn(
  scope: AgentScope,
  key: ConversationKey,
  hooks: TurnObserverHooks,
): Promise<boolean> {
  const id = conversationKeyId(key);
  const agent = typeof window === 'undefined' ? undefined : window.canvasWorkspace?.agent;
  // Surfaces without the preload bridge (UI showcase, partial test hosts) have nothing to attach to.
  if (typeof agent?.conversationAttach !== 'function') return false;
  if (observed.has(id) || attaching.has(id) || readConversationSnapshot(key).status === 'running') return false;
  attaching.add(id);
  let observer: TurnObserver | null = null;
  try {
    const firstUser = readConversationSnapshot(key).messages.find(message => message.role === 'user');
    observer = observeConversationTurn({
      key,
      title: firstUser?.content.slice(0, 60) ?? '',
      completionId: `${key.storeId}:${key.sessionId}:attach:${Date.now()}`,
      paused: true,
    }, hooks);
    const result = await agent.conversationAttach(scope, key.sessionId);
    const snapshot = result.ok && result.running ? result.snapshot : undefined;
    if (!snapshot || readConversationSnapshot(key).status === 'running') {
      observer.dispose();
      return false;
    }
    const draft = snapshot.draft ?? null;
    setConversationMessages(key, draft ? [...snapshot.messages, draft] : snapshot.messages);
    setConversationStreamingTools(key, snapshot.streamingTools);
    setConversationClarification(key, snapshot.clarification);
    setConversationError(key, null);
    setConversationLoading(key, true, snapshot.runId);
    observer.resume({
      eventsAfterSnapshot: result.eventsAfterSnapshot,
      assistantIndex: draft ? snapshot.messages.length : -1,
      assistantText: draft?.content ?? '',
      tools: snapshot.streamingTools.map(tool => ({ ...tool })),
    });
    return true;
  } catch {
    observer?.dispose();
    return false;
  } finally {
    attaching.delete(id);
  }
}
