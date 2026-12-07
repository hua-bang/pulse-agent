import { useI18n } from '../../../../../i18n';
import { SpinnerIcon } from '../../../../../components/icons';
import { Button } from '../../../../../components/ui';
import { AgentIcon } from '../../../../coding-agent/icon';
import { requestOpenWorkerTerminal } from '../../../../../shared/workerTerminalEvents';
import type { ToolCallStatus } from '../../../../../types';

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

  const workspaceId = readString(parsedResult, 'workspaceId') ?? readString(args, 'workspaceId') ?? '';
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
  cwd?: string;
  cliSessionId?: string;
  codexSessionMarker?: string;
  workspaceId?: string;
  error?: string;
}

const parseWorkerResult = (raw: string): Record<string, unknown> | null => {
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    const out: Record<string, unknown> = {};
    for (const k of ['dispatchId', 'ptySessionId', 'agentType', 'title', 'cwd', 'cliSessionId', 'codexSessionMarker', 'workspaceId', 'error']) {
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
  const agentType = readString(parsedResult, 'agentType') ?? readString(args, 'agentType') ?? 'claude-code';
  const title = readString(parsedResult, 'title') ?? readString(args, 'title') ?? readString(args, 'prompt') ?? agentType;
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
    cwd,
    cliSessionId,
    codexSessionMarker,
    workspaceId,
    error,
  };
}

const WORKER_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
};

interface DelegationCardsProps {
  items: ReadonlyArray<{ tool: ToolCallStatus; status: ToolCallStatus['status'] }>;
}

export const DelegationCards = ({ items }: DelegationCardsProps) => {
  const { t } = useI18n();
  const cards = items
    .map(({ tool, status }) => parseDelegationCard(tool, status))
    .filter((card): card is DelegationCardData => card !== null);
  const workerCards = items
    .map(({ tool, status }) => parseWorkerDispatchCard(tool, status))
    .filter((card): card is WorkerDispatchCardData => card !== null);

  if (cards.length === 0 && workerCards.length === 0) return null;

  const handleOpenWorker = (card: WorkerDispatchCardData) => {
    if (!card.ptySessionId) return;
    requestOpenWorkerTerminal({
      dispatchId: card.dispatchId,
      ptySessionId: card.ptySessionId,
      agentType: card.agentType,
      title: card.title,
      cwd: card.cwd,
      cliSessionId: card.cliSessionId,
      codexSessionMarker: card.codexSessionMarker,
      workspaceId: card.workspaceId,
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
          : card.task ?? (isLive ? t('chat.delegation.running') : undefined);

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
                <span className="chat-delegation-card__badge">
                  {t('chat.delegation.reused')}
                </span>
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
      {workerCards.map((card) => {
        const isLive = card.status === 'running' || card.status === 'queued';
        const isFailed = card.status === 'failed' || Boolean(card.error);
        const agentLabel = WORKER_LABELS[card.agentType] ?? card.agentType;
        const canOpen = Boolean(card.ptySessionId && !card.error);
        const detailText = card.error || card.title;

        return (
          <Button
            key={`worker-${card.id}`}
            variant="secondary"
            size="sm"
            disabled={!canOpen}
            className={`chat-worker-card${isFailed ? ' chat-worker-card--failed' : ''}`}
            data-worker-dispatch-id={card.dispatchId}
            data-action={canOpen ? 'worker-terminal-open' : undefined}
            data-pty-session-id={card.ptySessionId || undefined}
            title={`${agentLabel} · ${detailText} (${card.dispatchId})`}
            onClick={() => handleOpenWorker(card)}
          >
            <span className="chat-worker-card__icon" aria-hidden="true">
              <AgentIcon id={card.agentType} size={15} />
            </span>
            <span className="chat-worker-card__name">{agentLabel}</span>
            <span className={`chat-worker-card__title${isFailed ? ' chat-worker-card__title--error' : ''}`}>
              {detailText}
            </span>
            <span className="chat-worker-card__meta">
              {isLive ? (
                <SpinnerIcon size={11} className="chat-tool-call-spinner" />
              ) : canOpen ? (
                <svg className="chat-worker-card__chevron" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path
                    d="M4.5 3L7.5 6L4.5 9"
                    stroke="currentColor"
                    strokeWidth="1.3"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              ) : null}
            </span>
          </Button>
        );
      })}
    </div>
  );
};
