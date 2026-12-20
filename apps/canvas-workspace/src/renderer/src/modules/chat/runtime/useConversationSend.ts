import { useCallback } from 'react';
import type { AgentChatMessage, AgentRequestContext, AgentScope, ChatImageAttachment, WorkspaceOption } from '../../../types';
import type { ConversationKey, ConversationSendInput } from '../../../../../shared/conversation-runtime';
import { useI18n } from '../../../i18n';
import { randomUuid } from '../../../utils/randomUuid';
import { extractMentionedWorkspaceIds } from '../mentions/extractMentionedWorkspaceIds';
import { clearConversationCompletion } from './conversationCompletionStore';
import {
  readConversationSnapshot,
  setConversationError,
  setConversationLoading,
  setConversationMessages,
  startConversationTurn,
} from './conversationStore';
import { observeConversationTurn, type TurnObserverHooks } from './conversationTurnObserver';
import type { QueueOutcome } from './useChatRunQueue';

export function useConversationSend({
  agentScope, allWorkspaces, key, keyed, observerHooks, queueDisabled,
}: {
  agentScope: AgentScope;
  allWorkspaces?: WorkspaceOption[];
  key: ConversationKey;
  keyed: boolean;
  observerHooks: TurnObserverHooks;
  queueDisabled: boolean;
}) {
  const { t } = useI18n();
  const workspaceId = agentScope.kind === 'scheduled' ? undefined : key.storeId;
  const prepare = useCallback((
    text: string,
    requestContext?: AgentRequestContext,
    attachments: ChatImageAttachment[] = [],
  ): ConversationSendInput => ({
    message: text.trim(),
    mentionedWorkspaceIds: extractMentionedWorkspaceIds(text, allWorkspaces, workspaceId ?? ''),
    requestContext: { ...requestContext, expectedConversationSessionId: key.sessionId },
    attachments,
    trace: { runId: randomUuid(), submittedAt: Date.now() },
  }), [allWorkspaces, key.sessionId, workspaceId]);

  // The host owns a queued run. Do not install another observer until the run becomes active.
  const enqueue = useCallback(async (
    text: string,
    context: AgentRequestContext,
    attachments?: ChatImageAttachment[],
  ): Promise<boolean | 'local'> => {
    const agent = window.canvasWorkspace.agent;
    if (!agent.conversationEnqueue) return 'local';
    try {
      const result = await agent.conversationEnqueue(agentScope, key.sessionId, prepare(text, context, attachments));
      if (result.fallback) return 'local';
      if (!result.ok && result.error) setConversationError(key, result.error);
      return result.ok;
    } catch (error) {
      setConversationError(key, error instanceof Error ? error.message : String(error));
      return false;
    }
  }, [agentScope, key, prepare]);

  const startMessage = useCallback(async (
    input: ConversationSendInput,
    source: 'composer' | 'queued' | 'claimed',
  ): Promise<QueueOutcome> => {
    const { message: trimmed, requestContext, attachments = [], truncateAt, mentionedWorkspaceIds = [] } = input;
    const queued = source !== 'composer';
    if (!trimmed && attachments.length === 0) return 'failed';
    if (!keyed || !key.sessionId) return 'failed';
    if (queued && (queueDisabled || requestContext?.expectedConversationSessionId !== key.sessionId)) return 'failed';
    if (readConversationSnapshot(key).status === 'running') return 'failed';

    const room = window.canvasWorkspace.remoteVps;
    let claimed = false;
    if (workspaceId && source !== 'claimed' && truncateAt === undefined && room?.enqueueChatRoom) {
      const reservation = await room.enqueueChatRoom(workspaceId, key.sessionId, trimmed, input).catch(() => null);
      if (!reservation?.fallback) {
        if (!reservation?.ok) {
          setConversationError(key, t(reservation?.forbidden ? 'chatRoom.viewerReadOnly' : 'chat.queue.failed'));
          return 'failed';
        }
        if (!reservation.claimed) return reservation.queuedItem ? 'accepted' : 'failed';
        claimed = true;
      }
      if (readConversationSnapshot(key).status === 'running') {
        if (claimed) await room.releaseChatRoom?.(workspaceId, key.sessionId).catch(() => undefined);
        return 'failed';
      }
    }

    const runId = input.trace?.runId ?? randomUuid();
    const userMessage: AgentChatMessage = {
      role: 'user',
      content: trimmed,
      timestamp: input.trace?.submittedAt ?? Date.now(),
      attachments: attachments.length > 0 ? attachments : undefined,
    };
    // Edit/regenerate cut the thread optimistically; restore it if main refuses.
    const beforeRecovery = truncateAt === undefined ? null : readConversationSnapshot(key).messages;
    const restoreRecovery = () => { if (beforeRecovery) setConversationMessages(key, beforeRecovery); };
    if (beforeRecovery) setConversationMessages(key, beforeRecovery.slice(0, truncateAt));
    startConversationTurn(key, userMessage, runId);
    clearConversationCompletion(key);

    // Stream events are keyed by the conversation's own sessionId (no separate
    // prepared run id), so the observer installs BEFORE starting.
    const observer = observeConversationTurn({
      key,
      runId,
      title: trimmed.slice(0, 60),
      completionId: `${key.storeId}:${key.sessionId}:${userMessage.timestamp}`,
      restoreRecovery,
    }, observerHooks);

    try {
      const started = await window.canvasWorkspace.agent.conversationChat(
        agentScope,
        key.sessionId,
        trimmed,
        mentionedWorkspaceIds,
        { ...requestContext, expectedConversationSessionId: key.sessionId },
        attachments,
        truncateAt,
        { runId, submittedAt: userMessage.timestamp },
      );
      if (started.ok) return 'accepted';
      // A disconnected Web stream can publish a synthetic failure before the
      // start promise resolves. That event does not prove the POST was refused.
      const current = readConversationSnapshot(key);
      if (current.runId !== runId) return { unknown: runId };
      const uncertain = /timeout|timed out|network|fetch failed|failed to fetch|disconnected|lost the connection|HTTP 50[234]/i;
      if (queued && uncertain.test(started.error ?? '')) {
        rejectStart(started.error ?? '');
        return { unknown: runId };
      }
      rejectStart(started.error ?? 'Chat turn failed to start');
      return 'failed';
    } catch (error) {
      if (readConversationSnapshot(key).runId === runId) {
        rejectStart(error instanceof Error ? error.message : String(error));
      }
      return { unknown: runId };
    }

    function rejectStart(error: string) {
      if (claimed && workspaceId) void room.releaseChatRoom?.(workspaceId, key.sessionId).catch(() => undefined);
      observer.dispose();
      restoreRecovery();
      if (queued) {
        const messages = readConversationSnapshot(key).messages;
        if (messages.at(-1) === userMessage) setConversationMessages(key, messages.slice(0, -1));
      } else {
        setConversationError(key, error);
      }
      setConversationLoading(key, false);
    }
  }, [agentScope, key, keyed, observerHooks, queueDisabled, t, workspaceId]);

  const sendMessage = useCallback(async (
    text: string,
    context?: AgentRequestContext,
    attachments?: ChatImageAttachment[],
    truncateAt?: number,
  ) => (await startMessage({ ...prepare(text, context, attachments), truncateAt }, 'composer')) === 'accepted',
  [prepare, startMessage]);

  const sendClaimedMessage = useCallback(async (message: string, input?: ConversationSendInput) => (
    await startMessage(input ?? prepare(message), 'claimed')
  ) === 'accepted', [prepare, startMessage]);

  const sendQueuedMessage = useCallback((text: string, context?: AgentRequestContext, attachments?: ChatImageAttachment[]) => (
    startMessage(prepare(text, context, attachments), 'queued')
  ), [prepare, startMessage]);

  return { sendMessage, sendClaimedMessage, sendQueuedMessage, enqueue };
}
