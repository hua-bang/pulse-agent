import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../../../i18n';
import { SpinnerIcon } from '../../../../components/icons';
import { Button, TextField } from '../../../../components/ui';
import { AgentIcon } from '../../../coding-agent/icon';
import type { WorkerOverviewEntry } from './context';
import {
  formatWorkerDuration,
  getWorkerStatusLabel,
  getWorkerStopNotice,
  WORKER_ACTIVE_STATES,
} from './workerStatusFormat';

interface WorkerDetailSheetProps {
  entry: WorkerOverviewEntry;
  onClose: () => void;
  onLocate: () => void;
  onOpenTerminal: () => void;
  onStop: () => void;
  onSendInput: (text: string, submit?: boolean) => Promise<void>;
  onRefresh: () => Promise<void>;
}

export const WorkerDetailSheet = ({
  entry,
  onClose,
  onLocate,
  onOpenTerminal,
  onStop,
  onSendInput,
  onRefresh,
}: WorkerDetailSheetProps) => {
  const { language } = useI18n();
  const zh = language === 'zh';
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [confirmTakeover, setConfirmTakeover] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const logRef = useRef<HTMLDivElement | null>(null);
  const followLogRef = useRef(true);
  const touchStartYRef = useRef<number | null>(null);

  const isActive = WORKER_ACTIVE_STATES.has(entry.state);
  const unavailable = entry.state === 'unavailable' && !entry.logLines?.length;
  const needsTakeoverConfirm = isActive && entry.mode !== 'terminal';
  const durationLabel =
    isActive || entry.finishedAt
      ? formatWorkerDuration(entry.startedAt, entry.finishedAt, nowTick)
      : undefined;
  const statusLabel = getWorkerStatusLabel(entry.state, zh, 0, undefined, entry.mode);

  // Sync dataset flag so mobile scroll-to-bottom pill hides behind the sheet.
  useEffect(() => {
    document.documentElement.dataset.pulseH5WorkerSheet = 'true';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      delete document.documentElement.dataset.pulseH5WorkerSheet;
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  useEffect(() => {
    if (!isActive) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isActive]);

  useEffect(() => {
    if (followLogRef.current && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [entry.progressLines, entry.logLines, entry.finalResult]);

  const handleSubmitFollowUp = async () => {
    const trimmed = replyText.trim();
    if (!trimmed || sending) return;
    setReplyText('');
    setSending(true);
    try {
      await onSendInput(trimmed, true);
    } finally {
      setSending(false);
    }
  };

  const handleQuickAction = async (data: string, submit: boolean) => {
    if (sending) return;
    setSending(true);
    try {
      await onSendInput(data, submit);
    } finally {
      setSending(false);
    }
  };

  const handleTerminalClick = () => {
    if (needsTakeoverConfirm && !confirmTakeover) {
      setConfirmTakeover(true);
      return;
    }
    setConfirmTakeover(false);
    onOpenTerminal();
  };

  const logLines = entry.logLines ?? [];
  const progressLines = entry.progressLines ?? [];
  const isRunning = entry.state === 'running';

  return createPortal(
    <>
      <div className="chat-worker-detail__backdrop" aria-hidden="true" onClick={onClose} />
      <div
        className="chat-worker-detail__sheet"
        role="dialog"
        aria-modal="true"
        aria-label={entry.title}
        data-worker-detail-id={entry.dispatchId}
      >
        <div
          className="chat-worker-detail__handle-zone"
          onTouchStart={(e) => {
            if (e.touches.length === 1) touchStartYRef.current = e.touches[0].clientY;
          }}
          onTouchEnd={(e) => {
            if (touchStartYRef.current !== null && e.changedTouches.length === 1) {
              if (e.changedTouches[0].clientY - touchStartYRef.current > 64) onClose();
            }
            touchStartYRef.current = null;
          }}
        >
          <div className="chat-worker-overview__handle" aria-hidden="true" />
        </div>

        <div className="chat-worker-detail__header">
          <div className="chat-worker-detail__header-top">
            <div className="chat-worker-detail__meta-col">
              <div
                className={`chat-worker-detail__status chat-worker-detail__status--${entry.state}`}
              >
                {entry.state === 'unknown' ||
                entry.state === 'starting' ||
                entry.state === 'running' ? (
                  <SpinnerIcon size={11} className="chat-spin" />
                ) : (
                  <span
                    className={`chat-worker-overview__dot chat-worker-overview__dot--${entry.state === 'needs_attention' ? 'warning' : entry.state === 'error' ? 'error' : entry.state === 'unavailable' ? 'unavailable' : 'done'}`}
                  />
                )}
                <AgentIcon id={entry.agentType} size={13} />
                <span className="chat-worker-detail__agent">{entry.agentLabel}</span>
                <span aria-hidden="true">·</span>
                {entry.model && (
                  <>
                    <span className="chat-worker-detail__model">{entry.model}</span>
                    <span aria-hidden="true">·</span>
                  </>
                )}
                <span>{statusLabel}</span>
              </div>
              <div className="chat-worker-detail__title">{entry.title}</div>
            </div>
            <button
              type="button"
              className="chat-worker-overview__close"
              aria-label={zh ? '关闭详情' : 'Close details'}
              onClick={onClose}
            >
              ×
            </button>
          </div>

          <div className="chat-worker-detail__actions">
            {isActive && (
              <Button
                variant="secondary"
                size="xs"
                className="chat-worker-detail__btn chat-worker-detail__btn--stop"
                disabled={entry.stopStatus === 'pending'}
                onClick={onStop}
              >
                {zh ? '停止' : 'Stop'}
              </Button>
            )}
            <Button
              variant="secondary"
              size="xs"
              className="chat-worker-detail__btn"
              onClick={() => {
                onClose();
                onLocate();
              }}
            >
              {zh ? '定位消息' : 'Locate'}
            </Button>
            <Button
              variant="secondary"
              size="xs"
              className="chat-worker-detail__btn"
              onClick={() => void onRefresh()}
            >
              {zh ? '刷新' : 'Refresh'}
            </Button>
            <Button
              variant="secondary"
              size="xs"
              className="chat-worker-detail__btn chat-worker-detail__btn--terminal"
              disabled={unavailable}
              data-action="worker-terminal-open"
              data-worker-dispatch-id={entry.dispatchId}
              data-pty-session-id={entry.ptySessionId}
              onClick={handleTerminalClick}
            >
              {zh ? '接管终端' : 'Open terminal'}
            </Button>
          </div>

          {entry.stopStatus && (
            <div className="chat-worker-stop-notice" role="status">
              {getWorkerStopNotice(entry.stopStatus, zh)}
            </div>
          )}
          {confirmTakeover && (
            <div className="chat-worker-detail__confirm">
              <span>
                {zh
                  ? '接管终端会停止当前结构化流，并通过 --resume 切入 PTY 终端。'
                  : 'Taking over stops the structured stream and resumes in an interactive PTY.'}
              </span>
              <div className="chat-worker-detail__confirm-actions">
                <Button variant="secondary" size="xs" onClick={() => setConfirmTakeover(false)}>
                  {zh ? '取消' : 'Cancel'}
                </Button>
                <Button variant="primary" size="xs" onClick={handleTerminalClick}>
                  {zh ? '确认接管' : 'Take over'}
                </Button>
              </div>
            </div>
          )}
        </div>

        <div
          ref={logRef}
          className="chat-worker-detail__body"
          onScroll={({ currentTarget }) => {
            const remaining =
              currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop;
            followLogRef.current = remaining < 16;
          }}
        >
          {entry.error && <div className="chat-worker-detail__error">{entry.error}</div>}
          {(entry.device || durationLabel) && (
            <div className="chat-worker-detail__pair">
              <span>{entry.device ?? ''}</span>
              {durationLabel && (
                <span>{zh ? `已运行 ${durationLabel}` : `Elapsed ${durationLabel}`}</span>
              )}
            </div>
          )}
          {progressLines.length > 0 && (
            <div className="chat-worker-detail__section">
              <div className="chat-worker-detail__section-label">
                {zh ? '执行进度' : 'Progress'}
              </div>
              <div className="chat-worker-detail__timeline">
                {progressLines.map((line, i) => {
                  const active = isRunning && i === progressLines.length - 1;
                  return (
                    <div
                      key={`${i}-${line.slice(0, 24)}`}
                      className={`chat-worker-detail__event${active ? ' chat-worker-detail__event--active' : ''}`}
                    >
                      {active ? (
                        <SpinnerIcon size={12} className="chat-spin" />
                      ) : (
                        <span
                          className="chat-worker-overview__dot chat-worker-overview__dot--done"
                          aria-hidden="true"
                        />
                      )}
                      <span className="chat-worker-detail__event-text">
                        {line.replace(/^▶ /, '')}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {progressLines.length === 0 && logLines.length === 0 && (
            <div className="chat-worker-detail__empty">
              {entry.state === 'unavailable'
                ? zh ? '无法读取 Worker 状态，请刷新重试。' : 'Worker status unavailable. Refresh to retry.'
                : entry.summaryLine || (zh ? '正在等待 Worker 输出…' : 'Waiting for worker output…')}
            </div>
          )}
          {entry.state === 'completed' && entry.finalResult && (
            <div className="chat-worker-detail__result">
              <div className="chat-worker-detail__result-label">
                {zh ? '最终结论' : 'Final result'}
              </div>
              <div className="chat-worker-detail__result-text">{entry.finalResult}</div>
            </div>
          )}
          {logLines.length > 0 && (
            <details className="chat-worker-detail__raw">
              <summary>{zh ? '原始日志' : 'Raw log'}</summary>
              <div className="chat-worker-detail__logs">
                {logLines.map((line, i) => (
                  <div key={`${i}-${line.slice(0, 24)}`} className="chat-worker-detail__log-line">
                    {line}
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>

        <div className="chat-worker-detail__footer">
          {entry.state === 'needs_attention' ? (
            <div className="chat-worker-detail__attention">
              <span className="chat-worker-detail__attention-label">
                {zh ? 'Worker 正在等待确认' : 'Worker is waiting for confirmation'}
              </span>
              <div className="chat-worker-detail__attention-btns">
                <Button
                  variant="primary"
                  size="xs"
                  disabled={sending}
                  onClick={() => void handleQuickAction('y', true)}
                >
                  {zh ? '允许 (y)' : 'Allow (y)'}
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={sending}
                  onClick={() => void handleQuickAction('n', true)}
                >
                  {zh ? '拒绝 (n)' : 'Deny (n)'}
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={sending}
                  onClick={() => void handleQuickAction('\r', false)}
                >
                  Enter
                </Button>
              </div>
            </div>
          ) : (
            <div className="chat-worker-detail__reply">
              <TextField
                disabled={unavailable}
                value={replyText}
                placeholder={
                  !isActive
                    ? zh
                      ? '继续追问（自动 --resume 续跑）…'
                      : 'Send follow-up (--resume session)…'
                    : zh
                      ? '给 Worker 发送补充指令…'
                      : 'Send instruction to worker…'
                }
                onChange={(e) => setReplyText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSubmitFollowUp();
                  }
                }}
              />
              <Button
                variant="primary"
                size="xs"
                disabled={unavailable || !replyText.trim() || sending}
                onClick={() => void handleSubmitFollowUp()}
              >
                {zh ? '发送' : 'Send'}
              </Button>
            </div>
          )}
        </div>
      </div>
    </>,
    document.body,
  );
};
