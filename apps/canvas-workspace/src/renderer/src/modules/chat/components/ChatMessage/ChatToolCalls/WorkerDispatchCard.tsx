import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../../../../i18n';
import { SpinnerIcon } from '../../../../../components/icons';
import { Button, TextField } from '../../../../../components/ui';
import { AgentIcon } from '../../../../coding-agent/icon';
import {
  useChatWorkerOverview,
  useReportWorkerCard,
  type WorkerOverviewState,
} from '../../ChatWorkerOverview/context';
import { useWorkerMonitor } from '../../ChatWorkerOverview/useWorkerMonitor';
import {
  formatWorkerDuration,
  getWorkerStatusLabel,
  getWorkerStopNotice,
  WORKER_ACTIVE_STATES,
  WORKER_TERMINAL_STATES,
} from '../../ChatWorkerOverview/workerStatusFormat';
import { MarkdownPreview } from '../MarkdownContent/MarkdownPreview';
import type { WorkerDispatchCardData } from './DelegationCards';
import { extractCompactResultPreview, parseWorkerStepLine } from './workerCardSteps';

interface WorkerDispatchCardProps {
  card: WorkerDispatchCardData;
  onOpenTerminal: (card: WorkerDispatchCardData) => void;
  onStateChange?: (dispatchId: string, state: WorkerOverviewState) => void;
}

export const WorkerDispatchCard = ({
  card,
  onOpenTerminal,
  onStateChange,
}: WorkerDispatchCardProps) => {
  const { language } = useI18n();
  const zh = language === 'zh';
  const overview = useChatWorkerOverview();
  const isDispatching = card.status === 'running' || card.status === 'queued';
  const isFailed = card.status === 'failed' || Boolean(card.error);
  const canInteract = Boolean(card.ptySessionId && !isFailed);
  const managed = overview?.historyManaged;
  const local = useWorkerMonitor(card, { enabled: !managed });
  const shared = managed && overview.entries.find((entry) => entry.ptySessionId === card.ptySessionId);
  const entry = shared || local.entry;
  const { agentLabel, title: detailText, logLines = [], progressLines = [], summaryLine } = entry;
  const structuredSnap = entry.mode ? entry : undefined;
  const liveState = isDispatching && !card.ptySessionId ? 'starting' : entry.state;
  const logId = useId();

  const followLog = useRef(true);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [resultExpanded, setResultExpanded] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [copiedResult, setCopiedResult] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const logRef = useRef<HTMLPreElement | null>(null);

  const isMobileViewport =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 640px)').matches;

  useEffect(() => {
    if (card.dispatchId) onStateChange?.(card.dispatchId, liveState);
  }, [card.dispatchId, liveState, onStateChange]);

  useEffect(() => {
    if (!canInteract || !WORKER_ACTIVE_STATES.has(liveState) || !structuredSnap?.startedAt) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setNowTick(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [canInteract, liveState, structuredSnap?.startedAt]);

  useEffect(() => {
    if (previewOpen && followLog.current && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [previewOpen, logLines]);
  const pollOutput = () => managed ? overview.refreshWorker(entry.dispatchId) : local.refresh();
  const handleStop = () => managed ? overview.stopWorker(entry.dispatchId) : local.stop();
  const sendInput = async (text: string, submit: boolean) => {
    setSending(true);
    try {
      if (managed) await overview.sendWorkerInput(entry.dispatchId, text, submit);
      else await local.sendInput(text, submit);
    } finally {
      setSending(false);
    }
  };

  const handleReplySubmit = () => {
    const trimmed = replyText.trim();
    if (!trimmed || sending) return;
    setReplyText('');
    void sendInput(trimmed, true);
  };

  const logText = useMemo(() => logLines.join('\n'), [logLines]);

  const handleCopyResult = () => {
    const text = structuredSnap?.finalResult || logText;
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedResult(true);
      window.setTimeout(() => setCopiedResult(false), 1600);
    });
  };

  const handleHeaderClick = () => {
    if (!canInteract) return;
    if (isMobileViewport && overview) {
      overview.openWorkerDetail(entry.dispatchId);
      return;
    }
    const next = !previewOpen;
    followLog.current = true;
    setPreviewOpen(next);
    if (next) void pollOutput();
  };

  const isActivelyRunning = canInteract && WORKER_ACTIVE_STATES.has(liveState);
  const canSendFollowUp =
    canInteract &&
    (isActivelyRunning ||
      liveState === 'idle' ||
      Boolean(structuredSnap && liveState !== 'starting'));
  const effectiveStart = structuredSnap?.startedAt;
  const durationLabel = isActivelyRunning
    ? formatWorkerDuration(effectiveStart, undefined, nowTick)
    : structuredSnap?.finishedAt
      ? formatWorkerDuration(effectiveStart, structuredSnap.finishedAt)
      : undefined;

  const recentSteps = progressLines.slice(-3).map((line, index, list) => {
    const current = liveState === 'running' && index === list.length - 1;
    const step = parseWorkerStepLine(line, current);
    if (current && step.tone === 'note') step.tone = 'active';
    return step;
  });
  const failure = liveState === 'error' ? card.error || structuredSnap?.error || summaryLine : undefined;

  const compactResult = useMemo(
    () => extractCompactResultPreview(structuredSnap?.finalResult ?? ''),
    [structuredSnap?.finalResult],
  );

  useReportWorkerCard(local.entry, {
    onOpenTerminal: () => onOpenTerminal(card),
    onSendInput: local.sendInput,
    onStop: local.stop,
    onRefresh: local.refresh,
  }, !managed);

  const Header = canInteract ? Button : 'div';
  const statusText = getWorkerStatusLabel(liveState, zh, 0);

  return (
    <div
      className={`chat-worker-card chat-worker-card--${liveState}${isFailed ? ' chat-worker-card--failed' : ''}`}
      data-worker-dispatch-id={card.dispatchId}
      data-pty-session-id={card.ptySessionId || undefined}
      data-worker-state={liveState}
      data-worker-mode={structuredSnap?.mode ?? 'terminal'}
    >
      <Header
        className="chat-worker-card__header"
        aria-expanded={canInteract && !isMobileViewport ? previewOpen : undefined}
        aria-controls={previewOpen && !isMobileViewport ? logId : undefined}
        onClick={canInteract ? handleHeaderClick : undefined}
      >
        <span className="chat-worker-card__icon" aria-hidden="true">
          <AgentIcon id={card.agentType} size={15} />
        </span>
        <span className="chat-worker-card__title-col">
          <span
            className={`chat-worker-card__title${isFailed ? ' chat-worker-card__title--error' : ''}`}
            title={detailText}
          >
            {detailText}
          </span>
          <span className="chat-worker-card__name">{[agentLabel, structuredSnap?.model, durationLabel].filter(Boolean).join(' · ')}</span>
        </span>
        <span className={`chat-worker-card__status chat-worker-card__status--${liveState}`}>
          {liveState === 'starting' || liveState === 'running' ? (
            <SpinnerIcon size={10} className="chat-tool-call-spinner" />
          ) : (
            <span className="chat-worker-card__status-dot" aria-hidden="true" />
          )}
          <span>{statusText}</span>
        </span>
        {canInteract && (
          <span className="chat-worker-card__disclosure" aria-hidden="true">
            {isMobileViewport && overview ? '›' : previewOpen ? '▴' : '▾'}
          </span>
        )}
      </Header>
      {entry.stopStatus && (
        <div className="chat-worker-stop-notice" role="status">
          {getWorkerStopNotice(entry.stopStatus, zh)}
        </div>
      )}

      {!failure && !WORKER_TERMINAL_STATES.has(liveState) && !previewOpen && recentSteps.length > 0 && (
        <div
          className="chat-worker-card__steps"
          aria-label={zh ? '实时运行过程' : 'Live worker progress'}
        >
          {recentSteps.map((step, index) => (
            <div key={`${index}-${step.verb}-${step.detail.slice(0, 20)}`} className="chat-worker-card__step">
              <span className={`chat-worker-card__step-dot chat-worker-card__step-dot--${step.tone}`} aria-hidden="true" />
              {step.verb && <span className="chat-worker-card__step-verb">{step.verb}</span>}
              {step.detail && <span className="chat-worker-card__step-detail">{step.detail}</span>}
            </div>
          ))}
        </div>
      )}

      {failure && <div className="chat-worker-card__failure">{failure}</div>}
      {liveState === 'completed' && !structuredSnap?.finalResult && progressLines.length > 0 && (
        <div className="chat-worker-card__result-box">
          <span className="chat-worker-card__result-text">{progressLines.at(-1)}</span>
        </div>
      )}
      {liveState === 'completed' && structuredSnap?.finalResult && (
        <div className="chat-worker-card__result-box">
          {resultExpanded ? (
            <>
              <div className="chat-worker-card__result-full">
                <MarkdownPreview content={structuredSnap.finalResult} />
              </div>
              <div className="chat-worker-card__result-bar">
                <button
                  type="button"
                  className="chat-worker-card__inline-link"
                  onClick={() => setResultExpanded(false)}
                >
                  {zh ? '收起结论 ▴' : 'Collapse ▴'}
                </button>
                <button
                  type="button"
                  className="chat-worker-card__inline-link"
                  onClick={handleCopyResult}
                >
                  {copiedResult ? (zh ? '已复制' : 'Copied') : zh ? '复制' : 'Copy'}
                </button>
              </div>
            </>
          ) : (
            <div className="chat-worker-card__result-compact">
              <span className="chat-worker-card__result-text">{compactResult.preview}</span>
              {compactResult.truncated && (
                <button
                  type="button"
                  className="chat-worker-card__inline-link"
                  onClick={() => setResultExpanded(true)}
                >
                  {zh ? '展开' : 'More'}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {liveState === 'needs_attention' && canInteract && (
        <div className="chat-worker-card__attention">
          <span className="chat-worker-card__attention-label">
            {zh ? 'Worker 正在等待确认：' : 'Worker is waiting for confirmation:'}
          </span>
          <div className="chat-worker-card__attention-actions">
            <Button variant="primary" size="xs" disabled={sending} onClick={() => void sendInput('y', true)}>
              {zh ? '允许 (y)' : 'Allow (y)'}
            </Button>
            <Button variant="secondary" size="xs" disabled={sending} onClick={() => void sendInput('n', true)}>
              {zh ? '拒绝 (n)' : 'Deny (n)'}
            </Button>
            <Button variant="secondary" size="xs" disabled={sending} onClick={() => void sendInput('\r', false)}>
              Enter
            </Button>
          </div>
        </div>
      )}

      {previewOpen && canInteract && !isMobileViewport && (
        <div id={logId} className="chat-worker-card__preview">
          <pre
            ref={logRef}
            className="chat-worker-card__log"
            tabIndex={0}
            aria-label={zh ? '运行日志' : 'Worker log'}
            onScroll={({ currentTarget }) => {
              const remaining = currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop;
              followLog.current = remaining < 2;
            }}
          >
            {logText || (zh ? '正在等待 Worker 输出…' : 'Waiting for worker output…')}
          </pre>
        </div>
      )}

      {canInteract && isMobileViewport && !['completed', 'stopped', 'exited'].includes(liveState) && (
        <div className="chat-worker-card__mobile-actions">
          {overview && (
            <Button variant="secondary" size="sm" onClick={handleHeaderClick}>
              {progressLines.length > 0 && liveState !== 'error'
                ? zh ? `查看 ${progressLines.length} 条记录 ›` : `View activity (${progressLines.length}) ›`
                : zh ? '查看详情 ›' : 'View details ›'}
            </Button>
          )}
          {(!isActivelyRunning || structuredSnap?.mode === 'terminal') && (
          <Button variant="secondary" size="sm" data-action="worker-terminal-open" onClick={() => onOpenTerminal(card)}>
            {zh ? '打开终端 ↗' : 'Terminal ↗'}
          </Button>
          )}
        </div>
      )}
      {canInteract && !isMobileViewport && (
        <div className="chat-worker-card__footer">
          {canSendFollowUp && (
            <div className="chat-worker-card__reply">
              <TextField
                value={replyText}
                placeholder={
                  structuredSnap && structuredSnap.mode !== 'terminal'
                    ? isActivelyRunning
                      ? zh
                        ? '运行中可排队追加指令…'
                        : 'Queue follow-up…'
                      : zh
                        ? '继续追问此 Worker…'
                        : 'Follow up (--resume)…'
                    : zh
                      ? '发送指令给终端…'
                      : 'Send to terminal…'
                }
                onChange={(e) => setReplyText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleReplySubmit();
                  }
                }}
              />
              {replyText.trim() && (
                <Button variant="primary" size="xs" disabled={sending} onClick={handleReplySubmit}>
                  {zh ? '发送' : 'Send'}
                </Button>
              )}
            </div>
          )}
          <div className="chat-worker-card__footer-actions">
            <Button
              variant="secondary"
              size="xs"
              className="chat-worker-card__action-btn"
              data-action="worker-terminal-open"
              data-worker-dispatch-id={card.dispatchId}
              data-pty-session-id={card.ptySessionId}
              onClick={() => onOpenTerminal(card)}
            >
              {zh ? '终端' : 'Terminal'}
            </Button>
            {isActivelyRunning && (
              <Button
                variant="secondary"
                size="xs"
                className="chat-worker-card__action-btn chat-worker-card__stop-btn"
                disabled={entry.stopStatus === 'pending'}
                onClick={handleStop}
              >
                {zh ? '停止' : 'Stop'}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
