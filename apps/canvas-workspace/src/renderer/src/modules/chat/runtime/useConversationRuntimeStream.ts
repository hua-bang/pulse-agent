import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import type {
  AgentChatMessage,
  AgentScope,
  PendingClarification,
  RelayProgress,
  ToolCallStatus,
  WorkspaceOption,
} from '../../../types';
import { conversationKeyId, type ConversationKey } from '../../../../../shared/conversation-runtime';
import {
  readConversationSnapshot,
  setConversationClarification,
  setConversationLoading,
  setConversationMessages,
  useConversationSnapshot,
} from './conversationStore';
import { useChatRunQueue } from './useChatRunQueue';
import { useConversationVisibility } from './conversationCompletionStore';
import { useConversationRecovery } from './useConversationRecovery';
import { attachConversationTurn, detachVerifiedTurn, type TurnObserverHooks } from './conversationTurnObserver';
import { onConversationAttachRequest } from './conversationAttachRequest';
import { useConversationSend } from './useConversationSend';

export interface UseConversationRuntimeStreamOptions {
  agentScope: AgentScope;
  allWorkspaces?: WorkspaceOption[];
  /** Fired on turn complete so the session rail refreshes previews. */
  onTurnComplete?: () => void;
  /** Restore the authoritative current conversation after a stale-session rejection. */
  onSessionChanged?: (error: string) => void | Promise<void>;
  /**
   * The conversation whose run state this surface drives. Optional so a
   * parent composer can mount before the session id is known; an empty key
   * yields an empty (idle) stream and sendMessage is a no-op until the key is
   * supplied — the caller re-renders with a real key once it resolves.
   */
  conversationKey?: ConversationKey;
  visible?: boolean;
  queueDisabled?: boolean;
}

const toPending = (c: PendingClarification | null): PendingClarification | null => c;

const EMPTY_KEY: ConversationKey = { storeId: '', sessionId: '' };
const EMPTY_MESSAGE_TOOLS = new Map<number, ToolCallStatus[]>();
const EMPTY_EXPANDED_TOOLS = new Set<number>();

interface ClarifyState {
  input: string;
  answering: boolean;
  error: string | null;
}

const EMPTY_CLARIFY: ClarifyState = { input: '', answering: false, error: null };

const resolveUpdater = <T,>(updater: SetStateAction<T>, current: T): T => (
  typeof updater === 'function' ? (updater as (prev: T) => T)(current) : updater
);

/** Conversation-keyed stream backed by the shared renderer conversation store. */
export function useConversationRuntimeStream({
  agentScope,
  allWorkspaces,
  onTurnComplete,
  onSessionChanged,
  conversationKey,
  visible = true,
  queueDisabled = false,
}: UseConversationRuntimeStreamOptions) {
  const key = conversationKey ?? EMPTY_KEY;
  const keyed = conversationKey !== undefined;
  const ownerId = conversationKeyId(key);
  const snapshot = useConversationSnapshot(key);
  const [clarifyByOwner, setClarifyByOwner] = useState<Map<string, ClarifyState>>(() => new Map());
  const [expandedToolsByOwner, setExpandedToolsByOwner] = useState<Map<string, Set<number>>>(() => new Map());
  // Explicit section toggles, per conversation. Defaults come from the
  // messages, so a streamed text batch never undoes what the user opened.
  const [sectionToggles, setSectionToggles] = useState<{ owner: string; collapsed: Map<number, boolean> }>(
    () => ({ owner: '', collapsed: new Map() }),
  );
  const [messageToolsByOwner, setMessageToolsByOwner] = useState<Map<string, Map<number, ToolCallStatus[]>>>(
    () => new Map(),
  );
  const [relayByOwner, setRelayByOwner] = useState<Map<string, RelayProgress>>(() => new Map());
  const onTurnCompleteRef = useRef(onTurnComplete);
  onTurnCompleteRef.current = onTurnComplete;
  const onSessionChangedRef = useRef(onSessionChanged);
  onSessionChangedRef.current = onSessionChanged;
  const toolIdCounter = useRef(0);
  useConversationVisibility(key, keyed && visible);

  const updateMessageToolsForOwner = useCallback((
    targetOwnerId: string,
    updater: SetStateAction<Map<number, ToolCallStatus[]>>,
  ) => {
    setMessageToolsByOwner(prev => {
      const current = prev.get(targetOwnerId) ?? EMPTY_MESSAGE_TOOLS;
      const nextValue = resolveUpdater(updater, current);
      if (nextValue === current) return prev;
      const next = new Map(prev);
      if (nextValue.size === 0) next.delete(targetOwnerId);
      else next.set(targetOwnerId, nextValue);
      return next;
    });
  }, []);

  const updateRelayForOwner = useCallback((
    targetOwnerId: string,
    updater: SetStateAction<RelayProgress | null>,
  ) => {
    setRelayByOwner(prev => {
      const current = prev.get(targetOwnerId) ?? null;
      const nextValue = resolveUpdater(updater, current);
      if (nextValue === current) return prev;
      const next = new Map(prev);
      if (nextValue === null) next.delete(targetOwnerId);
      else next.set(targetOwnerId, nextValue);
      return next;
    });
  }, []);

  const updateClarifyForOwner = useCallback((
    targetOwnerId: string,
    patch: Partial<ClarifyState>,
  ) => {
    setClarifyByOwner(prev => {
      const current = prev.get(targetOwnerId) ?? EMPTY_CLARIFY;
      const nextState: ClarifyState = { ...current, ...patch };
      const next = new Map(prev);
      if (!nextState.input && !nextState.answering && !nextState.error) next.delete(targetOwnerId);
      else next.set(targetOwnerId, nextState);
      return next;
    });
  }, []);

  const observerHooks = useMemo<TurnObserverHooks>(() => ({
    toolIdCounter,
    setMessageTools: updateMessageToolsForOwner,
    setRelay: updateRelayForOwner,
    onTurnComplete: () => onTurnCompleteRef.current?.(),
    onSessionChanged: (error) => onSessionChangedRef.current?.(error),
  }), [updateMessageToolsForOwner, updateRelayForOwner]);

  // A turn can outlive this renderer's stream (reload, another window). When
  // a conversation opens, reconnect to a turn main is still running.
  const agentScopeRef = useRef(agentScope);
  agentScopeRef.current = agentScope;
  useEffect(() => {
    if (!keyed || !key.sessionId) return;
    const targetKey = { storeId: key.storeId, sessionId: key.sessionId };
    const attach = () => {
      void attachConversationTurn(agentScopeRef.current, targetKey, observerHooks);
    };
    attach();
    // A shared VPS room can report a run another member started after this opened.
    const unsubAttach = onConversationAttachRequest((storeId, sessionId) => {
      if (storeId === key.storeId && sessionId === key.sessionId) attach();
    });
    // Background worker wakeup turns persist to storage without colliding with foreground streams.
    const unsubBg = window.canvasWorkspace?.agent?.onConversationUpdated?.(key.sessionId, (payload) => {
      if (readConversationSnapshot(targetKey).status === 'running') return;
      if (Array.isArray(payload?.messages)) {
        setConversationMessages(targetKey, payload.messages);
        const tail = payload.messages[payload.messages.length - 1];
        if (tail?.role === 'user') {
          attach();
        }
      }
    });
    return () => {
      unsubAttach();
      unsubBg?.();
    };
  }, [key.sessionId, key.storeId, keyed, observerHooks]);

  useEffect(() => {
    const nextTools = new Map(
      snapshot.messages.flatMap((message, index) => (
        message.role === 'assistant' && message.toolCalls?.length
          ? [[index, message.toolCalls]] as Array<[number, ToolCallStatus[]]>
          : []
      )),
    );
    updateMessageToolsForOwner(ownerId, nextTools);
  }, [ownerId, snapshot.messages, updateMessageToolsForOwner]);

  const clarifyState = clarifyByOwner.get(ownerId) ?? EMPTY_CLARIFY;
  const clarifyInput = clarifyState.input;
  const clarificationAnswering = clarifyState.answering;
  const clarificationError = clarifyState.error;
  const expandedTools = expandedToolsByOwner.get(ownerId) ?? EMPTY_EXPANDED_TOOLS;
  const messageTools = messageToolsByOwner.get(ownerId) ?? EMPTY_MESSAGE_TOOLS;
  const relay = relayByOwner.get(ownerId) ?? null;

  const setClarifyInput = useCallback((value: string) => {
    updateClarifyForOwner(ownerId, { input: value });
  }, [ownerId, updateClarifyForOwner]);

  const sectionOwner = ownerId;
  const messageCount = snapshot.messages.length;
  const collapsedSections = useMemo(() => {
    const toggles = sectionToggles.owner === sectionOwner ? sectionToggles.collapsed : null;
    return new Set(snapshot.messages.flatMap((message, index) => {
      const collapsedByDefault = message.role === 'assistant' && !!message.toolCalls?.length;
      return (toggles?.get(index) ?? collapsedByDefault) ? [index] : [];
    }));
  }, [sectionOwner, sectionToggles, snapshot.messages]);
  const collapsedSectionsRef = useRef(collapsedSections);
  collapsedSectionsRef.current = collapsedSections;

  // Edit/regenerate cut the thread; a later message at a cut index starts
  // from its default again.
  useEffect(() => {
    setSectionToggles((prev) => {
      if (prev.owner !== sectionOwner) return prev;
      if (![...prev.collapsed.keys()].some((index) => index >= messageCount)) return prev;
      return {
        owner: prev.owner,
        collapsed: new Map([...prev.collapsed].filter(([index]) => index < messageCount)),
      };
    });
  }, [messageCount, sectionOwner]);

  const { sendMessage, sendClaimedMessage, sendQueuedMessage, enqueue } = useConversationSend({
    agentScope,
    allWorkspaces,
    key,
    keyed,
    observerHooks,
    queueDisabled,
  });

  const abort = useCallback(async (): Promise<boolean> => {
    const current = readConversationSnapshot(key);
    if (!keyed || current.status !== 'running' || current.runId !== snapshot.runId) return false;
    const result = await window.canvasWorkspace.agent.conversationAbort(agentScope, key.sessionId);
    return result.ok;
  }, [agentScope, key, keyed, snapshot.runId]);

  const answerClarification = useCallback(async (answerOverride?: string): Promise<void> => {
    const pending = snapshot.clarification;
    if (!pending || !keyed) return;
    const targetOwnerId = ownerId;
    const answer = (answerOverride ?? clarifyInput).trim();
    if (!answer) return;
    updateClarifyForOwner(targetOwnerId, { error: null, answering: true });
    try {
      const result = await window.canvasWorkspace.agent.conversationClarifyAnswer(
        agentScope, key.sessionId, pending.id, answer,
      );
      if (!result.ok) {
        updateClarifyForOwner(targetOwnerId, {
          error: result.error ?? 'Failed to deliver clarification answer',
        });
        return;
      }
      if (readConversationSnapshot(key).clarification?.id === pending.id) {
        setConversationClarification(key, null);
      }
      updateClarifyForOwner(targetOwnerId, { input: '', error: null });
    } catch (error) {
      updateClarifyForOwner(targetOwnerId, {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      updateClarifyForOwner(targetOwnerId, { answering: false });
    }
  }, [agentScope, clarifyInput, key, keyed, ownerId, snapshot.clarification, updateClarifyForOwner]);

  const toggleSection = useCallback((messageIndex: number) => {
    const collapsed = !collapsedSectionsRef.current.has(messageIndex);
    setSectionToggles(prev => ({
      owner: sectionOwner,
      collapsed: new Map(prev.owner === sectionOwner ? prev.collapsed : []).set(messageIndex, collapsed),
    }));
  }, [sectionOwner]);
  const toggleToolExpand = useCallback((toolId: number) => {
    setExpandedToolsByOwner(prev => {
      const current = prev.get(ownerId) ?? EMPTY_EXPANDED_TOOLS;
      const nextSet = new Set(current);
      if (nextSet.has(toolId)) nextSet.delete(toolId);
      else nextSet.add(toolId);
      const next = new Map(prev);
      if (nextSet.size === 0) next.delete(ownerId);
      else next.set(ownerId, nextSet);
      return next;
    });
  }, [ownerId]);

  // ChatPanel-compatible extras (multi-role relay, image insert, branching,
  // run queue). In the conversation-runtime architecture these are thin
  // wrappers over the same IPC the legacy hook uses; switching is just a
  // selector, and a lost stream reattaches through main's snapshot.
  const stopRelay = useCallback(async (): Promise<boolean> => {
    if (!keyed || snapshot.status !== 'running') return false;
    const targetOwnerId = ownerId;
    updateRelayForOwner(targetOwnerId, current => (current ? { ...current, stopping: true } : current));
    try {
      const result = await window.canvasWorkspace.agent.conversationStopRelay(agentScope, key.sessionId);
      if (!result.ok) {
        updateRelayForOwner(targetOwnerId, current => (current ? { ...current, stopping: false } : current));
      }
      return result.ok;
    } catch {
      updateRelayForOwner(targetOwnerId, current => (current ? { ...current, stopping: false } : current));
      return false;
    }
  }, [agentScope, key.sessionId, keyed, ownerId, snapshot.status, updateRelayForOwner]);

  const addImageToCanvas = useCallback(async (imagePath: string, title?: string): Promise<void> => {
    if (agentScope.kind !== 'workspace') return;
    await window.canvasWorkspace.agent.addImageToCanvas(agentScope.workspaceId, imagePath, title);
  }, [agentScope]);

  const conversationError = snapshot.error;

  const { editUserMessage, regenerateAssistantMessage } = useConversationRecovery(key, sendMessage);

  const verifyDelivery = useCallback(async (runId: string) => {
    const agent = window.canvasWorkspace.agent;
    const scope = { scope: agentScope };
    const status = await agent.getScopeRunStatus(scope, key.sessionId).catch(() => null);
    if (status?.ok && status.active && status.sessionId === runId && status.conversationSessionId === key.sessionId) {
      await attachConversationTurn(agentScope, key, observerHooks);
      return true;
    }
    // loadSession changes the active pointer. Only read history, and never
    // infer non-delivery from a missing run or a matching prompt.
    const previous = readConversationSnapshot(key);
    const history = await agent.getHistory(scope);
    if (!history.ok || history.activeSessionId !== key.sessionId) return false;
    const messages = history.messages;
    if (!messages?.some(message => message.runId === runId)) return false;
    const current = readConversationSnapshot(key);
    if (current === previous && current.status === 'idle' && messages.length >= current.messages.length) {
      setConversationMessages(key, messages);
    }
    return true;
  }, [agentScope, key, observerHooks]);

  const checkStop = useCallback(async () => {
    const runId = snapshot.runId;
    if (!runId) return false;
    const history = await window.canvasWorkspace.agent.getHistory({ scope: agentScope });
    const current = readConversationSnapshot(key);
    if (!history.ok || history.activeSessionId !== key.sessionId || current.runId !== runId) return false;
    const last = history.messages?.at(-1);
    if (!last || last.role !== 'assistant' || last.runId !== runId || last.turnStatus !== 'stopped') return false;
    detachVerifiedTurn(key);
    setConversationMessages(key, history.messages ?? []);
    setConversationClarification(key, null);
    setConversationLoading(key, false);
    return true;
  }, [agentScope, key, snapshot.runId]);

  const runQueue = useChatRunQueue({
    scopeKey: key.storeId,
    loading: snapshot.status === 'running',
    busyElsewhere: !keyed || queueDisabled,
    abort,
    getConversationSessionId: () => key.sessionId,
    sendMessage: sendQueuedMessage,
    enqueue,
    verifyDelivery,
  });
  const stopOrCheck = useCallback((action?: 'check') => (
    action === 'check' ? checkStop() : runQueue.abortAndHoldQueue()
  ), [checkStop, runQueue.abortAndHoldQueue]);

  const disposeCurrentTurn = useCallback(() => undefined, []);
  const retireCurrentTurn = useCallback(() => undefined, []);

  return {
    abort,
    addImageToCanvas,
    answerClarification,
    busyElsewhere: false,
    clarifyInput,
    clarificationAnswering,
    clarificationError,
    conversationError,
    /** False until a session key exists; `sendMessage` refuses before then. */
    conversationReady: keyed,
    collapsedSections,
    disposeCurrentTurn,
    editUserMessage,
    expandedTools,
    loading: snapshot.status === 'running',
    messageTools,
    messages: snapshot.messages,
    pendingClarify: toPending(snapshot.clarification),
    regenerateAssistantMessage,
    relay,
    replaceMessages: (messages: AgentChatMessage[]) => setConversationMessages(key, messages),
    retireCurrentTurn,
    runQueue: { ...runQueue, stopOrCheck },
    sendMessage,
    sendClaimedMessage,
    setClarifyInput,
    stopRelay,
    streamingTools: snapshot.streamingTools,
    submitRunInput: runQueue.submitRunInput,
    toggleSection,
    toggleToolExpand,
  };
}
