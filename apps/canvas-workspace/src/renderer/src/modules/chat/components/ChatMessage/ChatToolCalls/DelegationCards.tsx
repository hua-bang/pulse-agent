import { useI18n } from '../../../../../i18n';
import { SpinnerIcon } from '../../../../../components/icons';
import { Button } from '../../../../../components/ui';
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
    // Long worker summaries may be truncated before the closing brace; recover
    // leading metadata fields so the session-jump button still works.
    const matchStr = (key: string): string | undefined => {
      const m = new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`).exec(raw);
      return m?.[1]?.trim() || undefined;
    };
    const matchBool = (key: string): boolean | undefined => {
      const m = new RegExp(`"${key}"\\s*:\\s*(true|false)`).exec(raw);
      return m ? m[1] === 'true' : undefined;
    };
    const sessionId = matchStr('sessionId');
    const workspaceId = matchStr('workspaceId');
    const nodeId = matchStr('nodeId');
    if (!sessionId && !workspaceId && !nodeId) return null;
    return {
      ...(sessionId ? { sessionId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(matchBool('reused') !== undefined ? { reused: matchBool('reused') } : {}),
      ...(matchBool('dispatched') !== undefined ? { dispatched: matchBool('dispatched') } : {}),
      ...(matchStr('error') ? { error: matchStr('error') } : {}),
    };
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

interface DelegationCardsProps {
  items: ReadonlyArray<{ tool: ToolCallStatus; status: ToolCallStatus['status'] }>;
}

export const DelegationCards = ({ items }: DelegationCardsProps) => {
  const { t } = useI18n();
  const cards = items
    .map(({ tool, status }) => parseDelegationCard(tool, status))
    .filter((card): card is DelegationCardData => card !== null);

  if (cards.length === 0) return null;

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
    </div>
  );
};
