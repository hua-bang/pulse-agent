import type {
  RemoteVpsChatRoomActiveTurn,
  RemoteVpsChatRoomQueuedItem,
} from '../../../../../../../shared/api/remote-vps';
import type { AgentChatMessage } from '../../../../../types';

export function buildSharedDisplayMessages(
  messages: readonly AgentChatMessage[],
  activeTurn: RemoteVpsChatRoomActiveTurn | null,
  hasPeerTurn: boolean,
  queue: readonly RemoteVpsChatRoomQueuedItem[],
): AgentChatMessage[] {
  if (!hasPeerTurn && queue.length === 0) {
    return messages as AgentChatMessage[];
  }
  const next = [...messages];
  if (hasPeerTurn && activeTurn) {
    const last = next[next.length - 1];
    const prev = next.length >= 2 ? next[next.length - 2] : undefined;
    const streamedTools = activeTurn.tools && activeTurn.tools.length > 0 ? activeTurn.tools : null;
    const streamedBlocks = activeTurn.contentBlocks && activeTurn.contentBlocks.length > 0
      ? activeTurn.contentBlocks
      : undefined;
    const liveTool = !streamedTools && activeTurn.toolName
      ? { id: (last?.toolCalls?.length ?? 0) + 1, name: activeTurn.toolName, status: 'running' as const, startedAt: activeTurn.updatedAt }
      : null;
    const peerTools = streamedTools ?? (liveTool ? [liveTool] : undefined);
    const peerAssistant: AgentChatMessage = {
      role: 'assistant',
      content: activeTurn.text || '',
      ...(peerTools ? { toolCalls: peerTools } : {}),
      ...(streamedBlocks ? { contentBlocks: streamedBlocks } : {}),
      timestamp: activeTurn.updatedAt,
    };
    const lastPrefix = (last?.content ?? '').trim().slice(0, 40);
    const livePrefix = (activeTurn.text ?? '').trim().slice(0, 40);
    const isSameAssistantTurn = last?.role === 'assistant' && (
      last.failureKind === 'interrupted'
      || Boolean(activeTurn.prompt && prev?.role === 'user' && prev.content.trim() === activeTurn.prompt.trim())
      || Boolean(lastPrefix && livePrefix && (activeTurn.text!.trim().startsWith(lastPrefix) || last.content.trim().startsWith(livePrefix)))
    );
    if (isSameAssistantTurn && last) {
      const existingTools = last.toolCalls ?? [];
      const mergedTools = streamedTools ?? (
        liveTool && !existingTools.some((tc) => tc.status === 'running' && tc.name === liveTool.name)
          ? [...existingTools, liveTool]
          : existingTools
      );
      const {
        failureKind: _droppedFailureKind,
        turnStatus: _droppedTurnStatus,
        errorDetails: _droppedErrorDetails,
        retryable: _droppedRetryable,
        contentBlocks: existingBlocks,
        ...restLast
      } = last;
      const nextContent = (activeTurn.text?.length ?? 0) >= last.content.length ? (activeTurn.text || '') : last.content;
      const resolvedBlocks = streamedBlocks ?? (nextContent === last.content ? existingBlocks : undefined);
      next[next.length - 1] = {
        ...restLast,
        content: nextContent,
        ...(mergedTools.length > 0 ? { toolCalls: mergedTools } : {}),
        ...(resolvedBlocks ? { contentBlocks: resolvedBlocks } : {}),
        timestamp: activeTurn.updatedAt,
      };
    } else {
      if (activeTurn.prompt && !(last?.role === 'user' && last.content.trim() === activeTurn.prompt.trim())) {
        next.push({
          role: 'user',
          senderName: activeTurn.senderName,
          content: activeTurn.prompt,
          timestamp: activeTurn.startedAt,
        });
      }
      if (activeTurn.text || activeTurn.toolName || streamedTools || streamedBlocks || queue.length === 0) {
        next.push(peerAssistant);
      }
    }
  }
  for (const item of queue) {
    // The queue bar already shows pending triggers. Render their prompt only once active.
    if (item.clientId.startsWith('admin:trigger:')) continue;
    const alreadyLast = next[next.length - 1];
    if (alreadyLast?.role === 'user' && alreadyLast.content === item.message) continue;
    next.push({
      role: 'user',
      senderName: item.senderName,
      content: item.message,
      timestamp: item.createdAt,
    });
  }
  return next;
}
