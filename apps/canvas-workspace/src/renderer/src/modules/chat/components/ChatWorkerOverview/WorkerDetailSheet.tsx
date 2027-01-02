import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../../../i18n';
import { SpinnerIcon } from '../../../../components/icons';
import { Button, TextField } from '../../../../components/ui';
import { AgentIcon } from '../../../coding-agent/icon';
import { buildWorkerTimelineItems } from '../ChatMessage/ChatToolCalls/workerCardSteps';
import { MarkdownPreview } from '../ChatMessage/MarkdownContent/MarkdownPreview';
import type { WorkerOverviewEntry } from './context';
import { WorkerDetailTimeline } from './WorkerDetailTimeline';
import {
  formatWorkerDuration,
  getWorkerStatusLabel,
  getWorkerStopNotice,
  getWorkerTurnStartAt,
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
  entry: rawEntry,
  onClose,
  onLocate,
  onOpenTerminal,
  onStop,
  onSendInput,
  onRefresh,
}: WorkerDetailSheetProps) => {
  const { language } = useI18n();
  const zh = language === 'zh';
  const entry =
    rawEntry.state === 'unavailable' &&
    rawEntry.finishedAt === undefined &&
    rawEntry.ptySessionId.startsWith('worker:')
      ? { ...rawEntry, state: 'running' as const }
      : rawEntry;
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [confirmTakeover, setConfirmTakeover] = useState(false);
  const [promptOpen, setPromptOpen] = useState(false);
  const [stepsOpenWhenSettled, setStepsOpenWhenSettled] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const logRef = useRef<HTMLDivElement | null>(null);
  const followLogRef = useRef(true);
  const touchStartYRef = useRef<number | null>(null);

  const isActive = WORKER_ACTIVE_STATES.has(entry.state);
  const unavailable = entry.state === 'unavailable' && !entry.logLines?.length;
  const isResumable = Boolean(entry.resumable || entry.cliSessionId || entry.codexSessionId);
  const needsSessionBinding =
    entry.mode === 'structured' &&
    isActive &&
    !isResumable &&
    (entry.agentType === 'agy' || entry.agentType === 'codex');
  const needsTakeoverConfirm = isActive && entry.mode !== 'terminal';
  const durationLabel =
    isActive || entry.finishedAt
      ? formatWorkerDuration(getWorkerTurnStartAt(entry), entry.finishedAt, nowTick)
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
  }, [entry.steps, entry.progressLines, entry.logLines, entry.finalResult]);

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
    if (needsSessionBinding) return;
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
  const timelineItems = useMemo(() => {
    const parsed = buildWorkerTimelineItems(
      entry.steps,
      logLines.length > 0 ? logLines : progressLines,
      isRunning,
      zh,
    );
    if (parsed.length > 0) return parsed;
    return progressLines.map((line, index) => ({
      id: `progress-${index}`,
      tone: (isRunning && index === progressLines.length - 1 ? 'active' : 'ok') as
        | 'active'
        | 'ok',
      label: line.replace(/^▶\s*/, ''),
      detail: '',
    }));
  }, [entry.steps, logLines, progressLines, isRunning, zh]);
  const shortSession =
    entry.agentType === 'codex'
      ? entry.codexSessionId?.slice(0, 8)
      : entry.cliSessionId?.slice(0, 8);
  const hasDeniedActions = Boolean(entry.deniedActions && entry.deniedActions.length > 0);
  const showResumeHint =
    (entry.state === 'exited' || entry.state === 'stopped') && isResumable;
  const hasSettledResult =
    (entry.state === 'completed' || entry.state === 'exited') && Boolean(entry.finalResult);
  const showTimelineExpanded = !hasSettledResult || stepsOpenWhenSettled;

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
          <div className="chat-worker-detail__nav">
            <button
              type="button"
              className="chat-worker-detail__back"
              aria-label={zh ? '返回主对话' : 'Back to main chat'}
              onClick={onClose}
            >
              <span>← {zh ? '返回主对话' : 'Back'}</span>
              <kbd className="chat-worker-detail__esc">Esc</kbd>
            </button>
            <div className="chat-worker-detail__nav-actions">
              <Button
                variant="secondary"
                size="xs"
                className="chat-worker-detail__btn chat-worker-detail__btn--terminal"
                disabled={unavailable || needsSessionBinding}
                data-action="worker-terminal-open"
                data-worker-dispatch-id={entry.dispatchId}
                data-pty-session-id={entry.ptySessionId}
                onClick={handleTerminalClick}
              >
                {needsSessionBinding
                  ? zh
                    ? '初始化中…'
                    : 'Init…'
                  : zh
                    ? '在终端继续 ↗'
                    : 'Terminal ↗'}
              </Button>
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
              <button
                type="button"
                className="chat-worker-detail__icon-btn"
                title={zh ? '刷新状态' : 'Refresh'}
                aria-label={zh ? '刷新状态' : 'Refresh'}
                onClick={() => void onRefresh()}
              >
                ↻
              </button>
              <button
                type="button"
                className="chat-worker-detail__icon-btn"
                title={zh ? '定位消息' : 'Locate message'}
                aria-label={zh ? '定位消息' : 'Locate message'}
                onClick={() => {
                  onClose();
                  onLocate();
                }}
              >
                ⌖
              </button>
            </div>
          </div>

          <div className="chat-worker-detail__identity">
            <span
              className={`chat-worker-card__icon chat-worker-card__icon--${entry.state}`}
              aria-hidden="true"
            >
              <AgentIcon id={entry.agentType} size={14} />
              <span
                className={`chat-worker-card__corner-badge chat-worker-card__corner-badge--${entry.state}`}
              >
                {entry.state === 'starting' || entry.state === 'running' ? (
                  <SpinnerIcon size={8} className="chat-spin" />
                ) : entry.state === 'needs_attention' ? (
                  '?'
                ) : null}
              </span>
            </span>
            <div className="chat-worker-detail__meta-col">
              <div className="chat-worker-detail__title">{entry.title}</div>
              <div className="chat-worker-detail__submeta">
                <span className="chat-worker-detail__agent">{entry.agentLabel}</span>
                {entry.model && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="chat-worker-detail__model">{entry.model}</span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span
                  className={`chat-worker-detail__status-text chat-worker-detail__status--${entry.state}`}
                >
                  {statusLabel}
                </span>
                {durationLabel && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{durationLabel}</span>
                  </>
                )}
                {entry.promptPreview && (
                  <button
                    type="button"
                    className="chat-worker-detail__prompt-toggle"
                    aria-expanded={promptOpen}
                    onClick={() => setPromptOpen((prev) => !prev)}
                  >
                    {promptOpen
                      ? zh
                        ? '收起任务说明 ▴'
                        : 'Hide task ▴'
                      : zh
                        ? '任务说明 ▾'
                        : 'Task ▾'}
                  </button>
                )}
              </div>
            </div>
          </div>

          {promptOpen && entry.promptPreview && (
            <div className="chat-worker-detail__prompt-box">{entry.promptPreview}</div>
          )}

          {entry.stopStatus && (
            <div className="chat-worker-stop-notice" role="status">
              {getWorkerStopNotice(entry.stopStatus, zh)}
            </div>
          )}
          {confirmTakeover && (
            <div className="chat-worker-detail__confirm">
              <span>
                {zh
                  ? '接管终端会停止当前结构化流，并在交互终端中无损续接此会话。'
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
          {(entry.device || shortSession) && (
            <div className="chat-worker-detail__pair">
              <span>
                {[entry.device, shortSession ? `id:${shortSession}…` : undefined]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </div>
          )}
          {hasSettledResult && entry.finalResult && (
            <div className="chat-worker-detail__result">
              <div className="chat-worker-detail__result-label">
                {zh ? '最终结论' : 'Final result'}
              </div>
              <div className="chat-worker-detail__result-text">
                <MarkdownPreview content={entry.finalResult} />
              </div>
            </div>
          )}
          {timelineItems.length > 0 && (
            <div className="chat-worker-detail__steps-block">
              {hasSettledResult && (
                <button
                  type="button"
                  className="chat-worker-detail__steps-toggle"
                  aria-expanded={showTimelineExpanded}
                  onClick={() => setStepsOpenWhenSettled((prev) => !prev)}
                >
                  <span>{showTimelineExpanded ? '▾' : '▸'}</span>
                  <span>
                    {zh
                      ? `执行步骤 (${timelineItems.length})`
                      : `Execution steps (${timelineItems.length})`}
                  </span>
                </button>
              )}
              {showTimelineExpanded && <WorkerDetailTimeline zh={zh} items={timelineItems} />}
            </div>
          )}
          {timelineItems.length === 0 && logLines.length === 0 && !hasSettledResult && (
            <div className="chat-worker-detail__empty">
              {entry.state === 'unavailable'
                ? zh
                  ? '无法读取 Worker 状态，请刷新重试。'
                  : 'Worker status unavailable. Refresh to retry.'
                : entry.summaryLine || (zh ? '正在等待 Worker 输出…' : 'Waiting for worker output…')}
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
          {showResumeHint && (
            <div className="chat-worker-detail__resume-hint">
              {zh
                ? '会话上下文已保留，直接输入指令即可无损续跑'
                : 'Session context preserved · follow up to resume seamlessly'}
            </div>
          )}
          {entry.state === 'needs_attention' ? (
            <div className="chat-worker-detail__attention">
              <span className="chat-worker-detail__attention-label">
                {hasDeniedActions
                  ? zh
                    ? `权限策略已拦截：${entry.deniedActions?.slice(0, 2).join(', ')}`
                    : `Blocked by permission policy: ${entry.deniedActions?.slice(0, 2).join(', ')}`
                  : zh
                    ? 'Worker 正在等待确认'
                    : 'Worker is waiting for confirmation'}
              </span>
              {hasDeniedActions ? (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={unavailable || needsSessionBinding}
                  onClick={onOpenTerminal}
                >
                  {zh ? '切入终端处理' : 'Open terminal'}
                </Button>
              ) : (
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
              )}
            </div>
          ) : (
            <div className="chat-worker-detail__reply">
              <TextField
                disabled={unavailable}
                value={replyText}
                placeholder={
                  !isActive
                    ? zh
                      ? '输入指令，自动续接上下文继续执行…'
                      : 'Follow up (auto-resumes session)…'
                    : zh
                      ? '排队追加指令（当前轮完成后自动续跑）…'
                      : 'Queue follow-up instruction…'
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
