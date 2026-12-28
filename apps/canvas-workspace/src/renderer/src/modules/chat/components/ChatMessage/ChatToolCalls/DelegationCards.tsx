import { useCallback, useState } from 'react';
import type { WorkerOverviewState } from '../../ChatWorkerOverview/context';
import { useI18n } from '../../../../../i18n';
import { SpinnerIcon } from '../../../../../components/icons';
import { Button } from '../../../../../components/ui';
import { requestOpenWorkerTerminal } from '../../../../../shared/workerTerminalEvents';
import type { ToolCallStatus } from '../../../../../types';
import { WorkerDispatchCard } from './WorkerDispatchCard';

export interface DelegationCardData {
  id: number;
  status: ToolCallStatus['status'];
  nodeId: string;
  workspaceId: string;
  sessionId?: string;
  reused: boolean;
  dispatched: boolean;
  task?: string;
  error?: string;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const readString = (record: Record<string, unknown> | null, key: string): string | undefined => {
  const value = record?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
};

const parseDelegationResult = (raw: string): Record<string, unknown> | null => {
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    const out: Record<string, unknown> = {};
    for (const k of ['sessionId', 'workspaceId', 'nodeId', 'error']) {
      const v = new RegExp(`"${k}"\\s*:\\s*"([^"]*)"`).exec(raw)?.[1]?.trim();
      if (v) out[k] = v;
    }
    for (const k of ['reused', 'dispatched']) {
      const v = new RegExp(`"${k}"\\s*:\\s*(true|false)`).exec(raw)?.[1];
      if (v) out[k] = v === 'true';
    }
    return out.sessionId || out.workspaceId || out.nodeId ? out : null;
  }
};

export function parseDelegationCard(
  tool: ToolCallStatus,
  status: ToolCallStatus['status'],
): DelegationCardData | null {
  if (tool.name !== 'delegate_to_workspace') return null;

  const args = asRecord(tool.args);
  const parsedResult = tool.result ? parseDelegationResult(tool.result) : null;

  const workspaceId =
    readString(parsedResult, 'workspaceId') ?? readString(args, 'workspaceId') ?? '';
  const nodeId = readString(parsedResult, 'nodeId') ?? readString(args, 'nodeId') ?? 'local';
  const sessionId = readString(parsedResult, 'sessionId') ?? readString(args, 'sessionId');
  const task = readString(args, 'task');
  const reused = parsedResult?.reused === true;
  const dispatched = parsedResult?.dispatched === true;
  const error = readString(parsedResult, 'error') ?? (status === 'failed' ? tool.error : undefined);

  if (!workspaceId && !task && !sessionId) return null;

  return {
    id: tool.id,
    status,
    nodeId,
    workspaceId,
    sessionId,
    reused,
    dispatched,
    task,
    error,
  };
}

export interface WorkerDispatchCardData {
  id: number;
  status: ToolCallStatus['status'];
  dispatchId: string;
  ptySessionId: string;
  agentType: string;
  title: string;
  prompt?: string;
  cwd?: string;
  cliSessionId?: string;
  codexSessionId?: string;
  codexSessionMarker?: string;
  workspaceId?: string;
  attachMode?: 'attach' | 'spawn';
  error?: string;
}

export const parseWorkerResult = (raw: string): Record<string, unknown> | null => {
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    const out: Record<string, unknown> = {};
    for (const k of [
      'dispatchId',
      'ptySessionId',
      'agentType',
      'title',
      'cwd',
      'cliSessionId',
      'codexSessionMarker',
      'workspaceId',
      'error',
    ]) {
      const v = new RegExp(`"${k}"\\s*:\\s*"([^"]*)"`).exec(raw)?.[1]?.trim();
      if (v) out[k] = v;
    }
    return out.ptySessionId || out.dispatchId ? out : null;
  }
};

export function parseWorkerDispatchCard(
  tool: ToolCallStatus,
  status: ToolCallStatus['status'],
): WorkerDispatchCardData | null {
  if (tool.name !== 'worker_dispatch') return null;

  const args = asRecord(tool.args);
  const parsedResult = tool.result ? parseWorkerResult(tool.result) : null;

  const dispatchId = readString(parsedResult, 'dispatchId') ?? '';
  const ptySessionId = readString(parsedResult, 'ptySessionId') ?? '';
  const agentType =
    readString(parsedResult, 'agentType') ?? readString(args, 'agentType') ?? 'claude-code';
  const prompt = readString(args, 'prompt');
  const title =
    readString(parsedResult, 'title') ?? readString(args, 'title') ?? prompt ?? agentType;
  const cwd = readString(parsedResult, 'cwd') ?? readString(args, 'cwd');
  const cliSessionId = readString(parsedResult, 'cliSessionId');
  const codexSessionMarker = readString(parsedResult, 'codexSessionMarker');
  const workspaceId = readString(parsedResult, 'workspaceId');
  const error = readString(parsedResult, 'error') ?? (status === 'failed' ? tool.error : undefined);

  if (!ptySessionId && !title && !error) return null;

  return {
    id: tool.id,
    status,
    dispatchId: dispatchId || ptySessionId,
    ptySessionId,
    agentType,
    title,
    prompt: prompt ? prompt.slice(0, 400) : undefined,
    cwd,
    cliSessionId,
    codexSessionMarker,
    workspaceId,
    error,
  };
}

interface DelegationCardsProps {
  items: ReadonlyArray<{ tool: ToolCallStatus; status: ToolCallStatus['status'] }>;
}

export const DelegationCards = ({ items }: DelegationCardsProps) => {
  const { t, language } = useI18n();
  const zh = language === 'zh';
  const [workerStates, setWorkerStates] = useState<Record<string, WorkerOverviewState>>({});
  const handleWorkerStateChange = useCallback((dispatchId: string, state: WorkerOverviewState) => {
    setWorkerStates((prev) =>
      prev[dispatchId] === state ? prev : { ...prev, [dispatchId]: state },
    );
  }, []);

  const cards = items
    .map(({ tool, status }) => parseDelegationCard(tool, status))
    .filter((card): card is DelegationCardData => card !== null);
  const workerCards = items
    .map(({ tool, status }) => parseWorkerDispatchCard(tool, status))
    .filter((card): card is WorkerDispatchCardData => card !== null);

  if (cards.length === 0 && workerCards.length === 0) return null;

  const runningWorkers = workerCards.filter((c) => {
    const s = workerStates[c.dispatchId];
    return s === 'starting' || s === 'running' || s === 'needs_attention';
  }).length;
  const completedWorkers = workerCards.filter((c) => {
    const s = workerStates[c.dispatchId];
    return s === 'completed' || s === 'idle';
  }).length;
  const failedWorkers = workerCards.filter((c) => workerStates[c.dispatchId] === 'error').length;

  const handleOpenWorker = (card: WorkerDispatchCardData) => {
    if (!card.ptySessionId) return;
    requestOpenWorkerTerminal({
      dispatchId: card.dispatchId,
      ptySessionId: card.ptySessionId,
      agentType: card.agentType,
      title: card.title,
      cwd: card.cwd,
      cliSessionId: card.cliSessionId,
      codexSessionId: card.codexSessionId,
      codexSessionMarker: card.codexSessionMarker,
      workspaceId: card.workspaceId,
      attachMode: card.attachMode ?? 'attach',
    });
  };

  return (
    <div className="chat-delegation-cards">
      {cards.map((card) => {
        const isLive = card.status === 'running' || card.status === 'queued';
        const isRemote = card.nodeId !== 'local' && card.nodeId !== 'federated';
        const canJump = Boolean(card.sessionId && card.workspaceId && !isRemote);
        const detailText = card.error
          ? card.error
          : (card.task ?? (isLive ? t('chat.delegation.running') : undefined));

        return (
          <div
            key={card.id}
            className={`chat-delegation-card chat-delegation-card--${card.status}`}
          >
            <div className="chat-delegation-card__top">
              <span className="chat-delegation-card__status" aria-hidden="true">
                {isLive ? (
                  <SpinnerIcon size={12} className="chat-tool-call-spinner" />
                ) : card.status === 'failed' ? (
                  <span>!</span>
                ) : card.status === 'cancelled' ? (
                  <span>×</span>
                ) : (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                    <path
                      d="M3 6l2 2 4-4"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </span>
              <span className="chat-delegation-card__target" title={card.workspaceId}>
                {card.workspaceId || t('chat.delegation.failed')}
              </span>
              {isRemote && (
                <span className="chat-delegation-card__badge">
                  {t('chat.delegation.remoteNode', { nodeId: card.nodeId })}
                </span>
              )}
              {card.dispatched && (
                <span className="chat-delegation-card__badge">
                  {t('chat.delegation.dispatched')}
                </span>
              )}
              {card.reused && (
                <span className="chat-delegation-card__badge">{t('chat.delegation.reused')}</span>
              )}
              {canJump && (
                <Button
                  variant="secondary"
                  size="xs"
                  className="chat-delegation-card__jump"
                  data-action="session-jump"
                  data-session-id={card.sessionId}
                  data-workspace-id={card.workspaceId}
                >
                  <span>{t('chat.delegation.openSession')}</span>
                  <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <path
                      d="M4.5 3L7.5 6L4.5 9"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </Button>
              )}
            </div>
            {detailText && (
              <div
                className={`chat-delegation-card__detail${card.error ? ' chat-delegation-card__detail--error' : ''}`}
                title={detailText}
              >
                {detailText}
              </div>
            )}
          </div>
        );
      })}
      {workerCards.length >= 2 && (
        <div className="chat-worker-group-bar">
          <span className="chat-worker-group-bar__title">
            {zh ? `${workerCards.length} 个并行 Worker` : `${workerCards.length} Parallel Workers`}
          </span>
          <span className="chat-worker-group-bar__stats">
            {runningWorkers > 0 && (zh ? `${runningWorkers} 运行中` : `${runningWorkers} running`)}
            {runningWorkers > 0 && (completedWorkers > 0 || failedWorkers > 0) ? ' · ' : ''}
            {completedWorkers > 0 &&
              (zh ? `${completedWorkers} 已就绪` : `${completedWorkers} done`)}
            {completedWorkers > 0 && failedWorkers > 0 ? ' · ' : ''}
            {failedWorkers > 0 && (zh ? `${failedWorkers} 异常` : `${failedWorkers} error`)}
          </span>
        </div>
      )}
      {workerCards.length > 0 && (
        <div className="chat-worker-list">
          {workerCards.map((card) => (
            <WorkerDispatchCard
              key={`worker-${card.id}`}
              card={card}
              onOpenTerminal={handleOpenWorker}
              onStateChange={handleWorkerStateChange}
            />
          ))}
        </div>
      )}
    </div>
  );
};
