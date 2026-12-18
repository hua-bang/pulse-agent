import { Button, TextField } from '../../../../../components/ui';
import type { WorkerOverviewState } from '../../ChatWorkerOverview/context';

interface Props {
  zh: boolean;
  dispatchId: string;
  ptySessionId: string;
  liveState: WorkerOverviewState;
  stopStatus?: 'pending' | 'failed' | 'unconfirmed';
  isMobileViewport: boolean;
  hasOverview: boolean;
  progressCount: number;
  isActivelyRunning: boolean;
  isLiveTerminal: boolean;
  isResumable: boolean;
  canSendFollowUp: boolean;
  needsSessionBinding: boolean;
  composerOpen: boolean;
  replyText: string;
  sending: boolean;
  onReplyTextChange: (value: string) => void;
  onToggleComposer: () => void;
  onCloseComposer: () => void;
  onSubmitReply: () => void;
  onOpenDetails: () => void;
  onOpenTerminal: () => void;
  onStop: () => void;
}

const TERMINAL_SVG = (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M3.5 5l3 3-3 3M8 11h4.5"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const REPLY_SVG = (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M6.5 4.5L3 8l3.5 3.5M3.5 8h6a3.5 3.5 0 013.5 3.5V12"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const WorkerCardFooter = ({
  zh,
  dispatchId,
  ptySessionId,
  liveState,
  stopStatus,
  isMobileViewport,
  hasOverview,
  progressCount,
  isActivelyRunning,
  isLiveTerminal,
  isResumable,
  canSendFollowUp,
  needsSessionBinding,
  composerOpen,
  replyText,
  sending,
  onReplyTextChange,
  onToggleComposer,
  onCloseComposer,
  onSubmitReply,
  onOpenDetails,
  onOpenTerminal,
  onStop,
}: Props) => {
  if (isMobileViewport) {
    const isTerminalState = ['completed', 'stopped', 'exited'].includes(liveState);
    if (isTerminalState && !canSendFollowUp && !hasOverview && needsSessionBinding) return null;
    return (
      <div className="chat-worker-card__mobile-actions">
        {isTerminalState && canSendFollowUp && (
          <Button variant="secondary" size="sm" onClick={onOpenDetails}>
            {liveState === 'exited' || liveState === 'stopped'
              ? zh
                ? '恢复续跑'
                : 'Resume'
              : zh
                ? '继续追问'
                : 'Follow up'}
          </Button>
        )}
        {hasOverview && (
          <Button variant="secondary" size="sm" onClick={onOpenDetails}>
            {!isTerminalState && progressCount > 0 && liveState !== 'error'
              ? zh
                ? `查看 ${progressCount} 条记录 ›`
                : `View activity (${progressCount}) ›`
              : zh
                ? '查看详情 ›'
                : 'View details ›'}
          </Button>
        )}
        {(!isActivelyRunning || isLiveTerminal) && (
          <Button
            variant="secondary"
            size="sm"
            disabled={needsSessionBinding}
            data-action="worker-terminal-open"
            data-worker-dispatch-id={dispatchId}
            data-pty-session-id={ptySessionId}
            onClick={onOpenTerminal}
          >
            {zh ? '打开终端 ↗' : 'Terminal ↗'}
          </Button>
        )}
      </div>
    );
  }

  const primaryFollowUpLabel = isLiveTerminal
    ? zh
      ? '发送终端输入'
      : 'Send input'
    : isActivelyRunning
      ? zh
        ? '排队追加指令'
        : 'Queue follow-up'
      : liveState === 'exited' || liveState === 'stopped'
        ? zh
          ? '恢复续跑'
          : 'Resume'
        : zh
          ? '继续追问'
          : 'Follow up';

  const composerPlaceholder = isLiveTerminal
    ? zh
      ? '发送指令给交互终端…'
      : 'Send to interactive terminal…'
    : isActivelyRunning
      ? zh
        ? '排队追加指令（当前轮完成后自动续跑）…'
        : 'Queue follow-up for next turn…'
      : isResumable
        ? zh
          ? '输入指令，自动续接上下文继续执行…'
          : 'Follow up (auto-resumes session)…'
        : zh
          ? '发送新指令继续执行…'
          : 'Send follow-up instruction…';

  const terminalBtnLabel = needsSessionBinding
    ? zh
      ? '初始化中…'
      : 'Init…'
    : isLiveTerminal
      ? zh
        ? '查看终端'
        : 'Terminal'
      : isActivelyRunning
        ? zh
          ? '接管终端'
          : 'Take over'
        : zh
          ? '终端'
          : 'Terminal';

  return (
    <div className="chat-worker-card__footer">
      {canSendFollowUp && composerOpen && (
        <div className="chat-worker-card__reply">
          <TextField
            autoFocus
            value={replyText}
            placeholder={composerPlaceholder}
            onChange={(e) => onReplyTextChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onSubmitReply();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                onCloseComposer();
              }
            }}
          />
          <Button
            variant="primary"
            size="xs"
            disabled={sending || !replyText.trim()}
            onClick={onSubmitReply}
          >
            {isActivelyRunning && !isLiveTerminal
              ? zh
                ? '排队'
                : 'Queue'
              : zh
                ? '发送'
                : 'Send'}
          </Button>
        </div>
      )}

      <div className="chat-worker-card__footer-bar">
        {canSendFollowUp && (
          <Button
            variant="secondary"
            size="xs"
            className="chat-worker-card__action-btn chat-worker-card__action-btn--primary"
            onClick={onToggleComposer}
          >
            {!composerOpen && REPLY_SVG}
            <span>{composerOpen ? (zh ? '收起输入' : 'Hide input') : primaryFollowUpLabel}</span>
          </Button>
        )}
        <div className="chat-worker-card__footer-actions">
          <Button
            variant="secondary"
            size="xs"
            className="chat-worker-card__action-btn"
            disabled={needsSessionBinding}
            title={
              needsSessionBinding
                ? zh
                  ? '正在等待会话 ID 返回，就绪后可无损接管'
                  : 'Waiting for session ID before takeover'
                : undefined
            }
            data-action="worker-terminal-open"
            data-worker-dispatch-id={dispatchId}
            data-pty-session-id={ptySessionId}
            onClick={onOpenTerminal}
          >
            {TERMINAL_SVG}
            <span>{terminalBtnLabel}</span>
          </Button>
          {isActivelyRunning && (
            <Button
              variant="secondary"
              size="xs"
              className="chat-worker-card__action-btn chat-worker-card__stop-btn"
              disabled={stopStatus === 'pending'}
              onClick={onStop}
            >
              {zh ? '停止' : 'Stop'}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
};
