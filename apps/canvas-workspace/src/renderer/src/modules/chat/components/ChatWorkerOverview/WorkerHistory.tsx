import { memo, useMemo, useRef } from 'react';
import { requestOpenWorkerTerminal } from '../../../../shared/workerTerminalEvents';
import type { ToolCallStatus } from '../../../../types';
import {
  parseWorkerDispatchCard,
  parseWorkerResult,
  type WorkerDispatchCardData,
} from '../ChatMessage/ChatToolCalls/DelegationCards';
import type { ChatViewThread } from '../ChatView/types';
import { useReportWorkerCard } from './context';
import { useWorkerMonitor } from './useWorkerMonitor';

type History = Pick<
  ChatViewThread,
  'messages' | 'messageTools' | 'streamingTools' | 'workspaceId' | 'conversationKey'
>;
type Worker = WorkerDispatchCardData & { revision?: string };

function collectWorkers({ messages, messageTools, streamingTools, workspaceId }: History) {
  const workers = new Map<string, Worker>();
  const sends = new Map<string, string[]>();
  const seenInMessage = new Set<string>();

  function visit(tool: ToolCallStatus) {
    if (tool.name === 'worker_dispatch') {
      const card = parseWorkerDispatchCard(tool, tool.status);
      if (
        !card?.ptySessionId ||
        (workspaceId && card.workspaceId && card.workspaceId !== workspaceId) ||
        card.error ||
        tool.status === 'cancelled' ||
        tool.status === 'failed'
      )
        return;
      workers.set(card.ptySessionId, { ...card, workspaceId: card.workspaceId || workspaceId });
      return;
    }
    if (tool.name !== 'worker_send' || tool.status === 'cancelled' || tool.status === 'failed')
      return;
    const result = tool.result && parseWorkerResult(tool.result);
    if (result && (result.ok === false || result.sent === false || result.error)) return;
    const args = tool.args as { ptySessionId?: unknown } | undefined;
    const id = (result && result.ptySessionId) || args?.ptySessionId;
    if (typeof id !== 'string' || !id.trim()) return;
    const ptySessionId = id.trim();
    if (!workers.has(ptySessionId)) {
      workers.set(ptySessionId, {
        id: tool.id,
        status: tool.status,
        dispatchId: ptySessionId,
        ptySessionId,
        agentType: 'worker',
        title: ptySessionId,
        workspaceId,
      });
    }
    const revision = JSON.stringify([
      ptySessionId,
      tool.toolCallId ?? tool.id,
      tool.startedAt,
      tool.finishedAt,
      tool.status,
    ]);
    if (seenInMessage.has(revision)) return;
    seenInMessage.add(revision);
    const revisions = sends.get(ptySessionId) ?? [];
    revisions.push(revision);
    sends.set(ptySessionId, revisions);
  }

  messages.forEach((message, index) => {
    seenInMessage.clear();
    if (message.role !== 'assistant') return;
    message.toolCalls?.forEach(visit);
    messageTools.get(index)?.forEach(visit);
  });
  streamingTools.forEach(visit);
  const unique = new Map<string, Worker>();
  for (const worker of workers.values()) {
    worker.revision = sends.get(worker.ptySessionId)?.join('|');
    unique.set(worker.dispatchId, worker);
  }
  return Array.from(unique.values());
}

function WorkerMonitor({ worker, conversationKey }: { worker: Worker; conversationKey?: string }) {
  const { entry, sendInput, stop, refresh } = useWorkerMonitor(worker, {
    revision: worker.revision,
    conversationKey,
  });
  useReportWorkerCard(entry, {
    onRefresh: refresh,
    onSendInput: sendInput,
    onStop: stop,
    onOpenTerminal: () =>
      requestOpenWorkerTerminal({
        dispatchId: entry.dispatchId,
        ptySessionId: entry.ptySessionId,
        agentType: entry.agentType,
        title: entry.title,
        workspaceId: entry.workspaceId,
        cwd: entry.cwd,
        cliSessionId: worker.cliSessionId ?? entry.cliSessionId,
        codexSessionId: entry.codexSessionId,
        codexSessionMarker: worker.codexSessionMarker,
        attachMode:
          entry.mode === 'terminal' &&
          entry.finishedAt === undefined &&
          entry.state !== 'exited' &&
          entry.state !== 'stopped'
            ? 'attach'
            : 'spawn',
      }),
  });
  return null;
}

function toolCallsUnchanged(
  prevMessages: History['messages'],
  nextMessages: History['messages'],
): boolean {
  if (prevMessages === nextMessages) return true;
  if (prevMessages.length !== nextMessages.length) return false;
  for (let i = 0; i < prevMessages.length; i += 1) {
    const prev = prevMessages[i];
    const next = nextMessages[i];
    if (prev !== next && (prev.role !== next.role || prev.toolCalls !== next.toolCalls)) {
      return false;
    }
  }
  return true;
}

export const WorkerHistory = memo(function WorkerHistory({
  messages,
  messageTools,
  streamingTools,
  workspaceId,
  conversationKey,
}: History) {
  const cacheRef = useRef<{
    messages: History['messages'];
    messageTools: History['messageTools'];
    streamingTools: History['streamingTools'];
    workspaceId: string;
    workers: Worker[];
  } | null>(null);
  const workers = useMemo(() => {
    const prev = cacheRef.current;
    if (
      prev
      && prev.workspaceId === workspaceId
      && prev.messageTools === messageTools
      && prev.streamingTools === streamingTools
      && toolCallsUnchanged(prev.messages, messages)
    ) {
      prev.messages = messages;
      return prev.workers;
    }
    const nextWorkers = collectWorkers({ messages, messageTools, streamingTools, workspaceId });
    cacheRef.current = { messages, messageTools, streamingTools, workspaceId, workers: nextWorkers };
    return nextWorkers;
  }, [messages, messageTools, streamingTools, workspaceId]);
  return workers.map((worker) => (
    <WorkerMonitor key={worker.ptySessionId} worker={worker} conversationKey={conversationKey} />
  ));
});
