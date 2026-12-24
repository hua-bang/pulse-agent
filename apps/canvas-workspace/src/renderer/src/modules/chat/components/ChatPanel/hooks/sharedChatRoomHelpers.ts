import type {
  RemoteVpsChatRoomActiveTurn,
  RemoteVpsChatRoomQueuedItem,
  RemoteVpsChatRoomToolPreview,
} from '../../../../../../../shared/api/remote-vps';
import type { AgentChatContentBlock } from '../../../../../../../shared/agent-chat';
import type { AgentChatMessage, ToolCallStatus } from '../../../../../types';

export function findRunningToolName(tools?: readonly ToolCallStatus[]): string | undefined {
  if (!tools || tools.length === 0) return undefined;
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    if (tools[i].status === 'running' && tools[i].name) return tools[i].name;
  }
  return undefined;
}

export function toToolPreviews(tools?: readonly ToolCallStatus[]): RemoteVpsChatRoomToolPreview[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.slice(-40).map((tc) => {
    let args: Record<string, unknown> | undefined;
    if (tc.args && typeof tc.args === 'object') {
      const compact: Record<string, unknown> = {};
      let n = 0;
      for (const [k, v] of Object.entries(tc.args)) {
        if (n >= 6) break;
        if (typeof v === 'string') {
          compact[k] = v.length > 180 ? `${v.slice(0, 180)}…` : v;
          n += 1;
        } else if (typeof v === 'number' || typeof v === 'boolean') {
          compact[k] = v;
          n += 1;
        }
      }
      if (n > 0) args = compact;
    }
    const compactResult =
      (tc.name === 'worker_dispatch' || tc.name === 'delegate_to_workspace') && typeof tc.result === 'string' && tc.result.trim()
        ? tc.result.slice(0, 800)
        : undefined;
    return {
      id: tc.id,
      ...(tc.toolCallId ? { toolCallId: tc.toolCallId } : {}),
      name: tc.name,
      status: tc.status === 'running' ? 'running' : tc.status === 'succeeded' ? 'succeeded' : 'failed',
      ...(args ? { args } : {}),
      ...(compactResult ? { result: compactResult } : {}),
      ...(tc.startedAt !== undefined ? { startedAt: tc.startedAt } : {}),
      ...(tc.finishedAt !== undefined ? { finishedAt: tc.finishedAt } : {}),
    };
  });
}

export function toContentBlockPreviews(blocks?: readonly AgentChatContentBlock[]): AgentChatContentBlock[] | undefined {
  if (!blocks || blocks.length === 0) return undefined;
  return blocks.slice(-60).map((block) => {
    if (block.type === 'text') return { type: 'text', text: block.text.slice(-4000) };
    if (block.type === 'thinking') {
      return {
        type: 'thinking',
        text: block.text.slice(-4000),
        ...(block.startedAt !== undefined ? { startedAt: block.startedAt } : {}),
        ...(block.finishedAt !== undefined ? { finishedAt: block.finishedAt } : {}),
      };
    }
    return {
      type: 'tool',
      toolId: block.toolId,
      ...(block.toolCallId ? { toolCallId: block.toolCallId } : {}),
    };
  });
}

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
      const hasPrompt = Boolean(activeTurn.prompt);
      const peerAttachments = activeTurn.attachments && activeTurn.attachments.length > 0
        ? activeTurn.attachments
        : undefined;
      if (hasPrompt || peerAttachments) {
        const promptTrimmed = (activeTurn.prompt ?? '').trim();
        const sameLastUser = last?.role === 'user' && last.content.trim() === promptTrimmed;
        if (sameLastUser && last) {
          if (peerAttachments && (!last.attachments || last.attachments.length === 0)) {
            next[next.length - 1] = { ...last, attachments: peerAttachments };
          }
        } else {
          next.push({
            role: 'user',
            senderName: activeTurn.senderName,
            content: activeTurn.prompt ?? '',
            ...(peerAttachments ? { attachments: peerAttachments } : {}),
            timestamp: activeTurn.startedAt,
          });
        }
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

export interface ChatRoomStreamSnapshot {
  preview: string;
  toolName?: string;
  tools?: RemoteVpsChatRoomToolPreview[];
  contentBlocks?: AgentChatContentBlock[];
  attachments?: AgentChatMessage['attachments'];
}

/**
 * Throttles live chat-room stream POSTs (300ms + single-flight trailing flush),
 * short-circuits unchanged references, and sends attachments only on the first
 * frame (the daemon retains them for the active turn).
 */
export function startChatRoomStreamPusher(
  readSnapshot: () => ChatRoomStreamSnapshot,
  send: (snap: ChatRoomStreamSnapshot) => Promise<unknown> | undefined,
  intervalMs = 300,
): () => void {
  let disposed = false;
  let inFlight = false;
  let trailingPending = false;
  let lastSent = '';
  let lastTool: string | undefined;
  let lastToolsRef: ChatRoomStreamSnapshot['tools'];
  let lastToolsSig = '';
  let lastBlocksRef: ChatRoomStreamSnapshot['contentBlocks'];
  let lastBlocksSig = '';
  let sentAttachmentsRef: ChatRoomStreamSnapshot['attachments'];
  let lastPushAt = 0;

  const push = (force = false) => {
    if (disposed) return;
    if (inFlight) {
      trailingPending = true;
      return;
    }
    const { preview, toolName, tools, contentBlocks, attachments } = readSnapshot();
    const toolsSig = tools === lastToolsRef ? lastToolsSig : (tools ? JSON.stringify(tools) : '');
    const blocksSig = contentBlocks === lastBlocksRef ? lastBlocksSig : (contentBlocks ? JSON.stringify(contentBlocks) : '');
    const now = Date.now();
    if (
      !force
      && preview === lastSent
      && toolName === lastTool
      && toolsSig === lastToolsSig
      && blocksSig === lastBlocksSig
      && now - lastPushAt < 8_000
    ) return;
    lastSent = preview;
    lastTool = toolName;
    lastToolsRef = tools;
    lastToolsSig = toolsSig;
    lastBlocksRef = contentBlocks;
    lastBlocksSig = blocksSig;
    lastPushAt = now;
    const attachmentsToSend = attachments && attachments !== sentAttachmentsRef ? attachments : undefined;
    if (attachmentsToSend) sentAttachmentsRef = attachmentsToSend;
    inFlight = true;
    const pending = send({ preview, toolName, tools, contentBlocks, attachments: attachmentsToSend });
    void Promise.resolve(pending).catch(() => undefined).finally(() => {
      inFlight = false;
      if (trailingPending && !disposed) {
        trailingPending = false;
        push(false);
      }
    });
  };

  push(true);
  const timer = window.setInterval(() => push(false), intervalMs);
  return () => {
    disposed = true;
    window.clearInterval(timer);
  };
}

