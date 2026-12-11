import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  decodeStructuredWorkerSnapshot,
  stripAnsiControlChars,
  summarizeWorkerTerminalOutput,
  type StructuredWorkerSnapshot,
  type WorkerLiveState,
} from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import { useI18n } from '../../../../../i18n';
import { SpinnerIcon } from '../../../../../components/icons';
import { Button, TextField } from '../../../../../components/ui';
import { AgentIcon } from '../../../../coding-agent/icon';
import {
  useChatWorkerOverview,
  useReportWorkerCard,
  type WorkerOverviewState,
} from '../../ChatWorkerOverview/context';
import {
  formatWorkerDuration,
  getWorkerStatusLabel,
  WORKER_ACTIVE_STATES,
  WORKER_TERMINAL_STATES,
} from '../../ChatWorkerOverview/workerStatusFormat';
import { MarkdownPreview } from '../MarkdownContent/MarkdownPreview';
import type { WorkerDispatchCardData } from './DelegationCards';

const WORKER_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity (agy)',
};

const ACTIVE_POLL_MS = 800;
const IDLE_POLL_MS = 6000;

interface WorkerDispatchCardProps {
  card: WorkerDispatchCardData;
  onOpenTerminal: (card: WorkerDispatchCardData) => void;
  onStateChange?: (dispatchId: string, state: WorkerLiveState) => void;
}

/** Strip redundant leading agent name (e.g. "Claude Code：...") from Router-generated titles. */
function cleanWorkerTitle(raw: string, agentLabel: string): string {
  const trimmed = raw.trim();
  const escaped = agentLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stripped = trimmed.replace(new RegExp(`^${escaped}\\s*[:：\\-·—]\\s*`, 'i'), '').trim();
  return stripped || trimmed;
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
  const canInteract = Boolean(card.ptySessionId && !card.error);

  // Never falsely assume historical cards are 'running' before host snapshot sync.
  const [liveState, setLiveState] = useState<WorkerOverviewState>(
    isFailed ? 'error' : isDispatching ? 'starting' : 'unknown',
  );
  const [structuredSnap, setStructuredSnap] = useState<StructuredWorkerSnapshot | null>(null);
  const [summaryLine, setSummaryLine] = useState('');
  const [logLines, setLogLines] = useState<string[]>([]);
  const logId = useId();
  const followLog = useRef(true);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [copiedResult, setCopiedResult] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const stoppedRef = useRef(false);
  const logRef = useRef<HTMLPreElement | null>(null);
  const liveStreamRef = useRef<HTMLDivElement | null>(null);

  const isMobileViewport =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 640px)').matches;

  useEffect(() => {
    if (liveState !== 'unknown') {
      onStateChange?.(card.dispatchId, liveState);
    }
  }, [card.dispatchId, liveState, onStateChange]);

  const pollOutput = useCallback(async () => {
    if (!canInteract) return;
    const pty = window.canvasWorkspace?.pty;
    if (!pty?.getScrollback) return;
    try {
      const res = await pty.getScrollback(card.ptySessionId, 8000, card.workspaceId);
      if (!res.ok) {
        if (!stoppedRef.current) setLiveState('exited');
        return;
      }
      const structured = decodeStructuredWorkerSnapshot(res.text);
      if (structured) {
        if (stoppedRef.current && structured.state !== 'stopped' && !WORKER_ACTIVE_STATES.has(structured.state)) {
          return;
        }
        if (WORKER_ACTIVE_STATES.has(structured.state)) stoppedRef.current = false;
        setStructuredSnap(structured);
        setLiveState(structured.state);
        setSummaryLine(structured.error || structured.summaryLine);
        setLogLines(structured.logLines);
        return;
      }
      setStructuredSnap(null);
      const parsed = summarizeWorkerTerminalOutput(res.text ?? '', true, 12);
      setLiveState(parsed.state);
      setSummaryLine(parsed.state === 'running' ? '' : parsed.summaryLine);
      const cleaned = stripAnsiControlChars(res.text ?? '');
      setLogLines(cleaned ? cleaned.split('\n') : []);
    } catch {
      // Transient polling errors should not kill the card state.
    }
  }, [canInteract, card.ptySessionId, card.workspaceId]);

  const isDetailOpen = overview?.activeDetailId === card.dispatchId;

  // Adaptive polling: fast while active or detail sheet is open, slow while idle,
  // and re-sync on window focus / visibilitychange so cross-device resumes never stall.
  useEffect(() => {
    if (!canInteract || isFailed) {
      if (isFailed) setLiveState('error');
      return;
    }
    void pollOutput();
    const onFocusSync = () => {
      if (!document.hidden) void pollOutput();
    };
    window.addEventListener('focus', onFocusSync);
    document.addEventListener('visibilitychange', onFocusSync);

    const shouldPoll = isDetailOpen || !WORKER_TERMINAL_STATES.has(liveState);
    let timer: number | undefined;
    if (shouldPoll) {
      const intervalMs = liveState === 'idle' && !isDetailOpen ? IDLE_POLL_MS : ACTIVE_POLL_MS;
      timer = window.setInterval(() => {
        if (document.hidden) return;
        void pollOutput();
      }, intervalMs);
    }
    return () => {
      window.removeEventListener('focus', onFocusSync);
      document.removeEventListener('visibilitychange', onFocusSync);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [canInteract, isFailed, liveState, isDetailOpen, pollOutput]);

  // Live 1s elapsed timer only when active and host provided a real startedAt timestamp.
  useEffect(() => {
    if (!canInteract || !WORKER_ACTIVE_STATES.has(liveState) || !structuredSnap?.startedAt) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setNowTick(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [canInteract, liveState, structuredSnap?.startedAt]);

  // Auto-scroll live log drawer and mini preview to the newest line.
  useEffect(() => {
    if (previewOpen && followLog.current && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
    if (!previewOpen && liveStreamRef.current) {
      liveStreamRef.current.scrollTop = liveStreamRef.current.scrollHeight;
    }
  }, [previewOpen, logLines, summaryLine]);

  const sendInput = useCallback(
    async (text: string, submit = true) => {
      const pty = window.canvasWorkspace?.pty;
      if (!pty || !card.ptySessionId) return;
      setSending(true);
      try {
        stoppedRef.current = false;
        pty.write(card.ptySessionId, text);
        if (submit && (!structuredSnap || structuredSnap.mode === 'terminal')) {
          await new Promise((r) => window.setTimeout(r, 40));
          pty.write(card.ptySessionId, '\r');
        }
        if (structuredSnap && structuredSnap.mode !== 'terminal') {
          setLiveState('starting');
        }
        window.setTimeout(() => void pollOutput(), 350);
      } finally {
        setSending(false);
      }
    },
    [card.ptySessionId, pollOutput, structuredSnap],
  );

  const handleReplySubmit = () => {
    const trimmed = replyText.trim();
    if (!trimmed || sending) return;
    setReplyText('');
    void sendInput(trimmed, true);
  };

  const handleStop = useCallback(() => {
    const pty = window.canvasWorkspace?.pty;
    if (!pty || !card.ptySessionId) return;
    stoppedRef.current = true;
    pty.kill(card.ptySessionId);
    setLiveState('stopped');
  }, [card.ptySessionId]);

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
      overview.openWorkerDetail(card.dispatchId);
      return;
    }
    const next = !previewOpen;
    followLog.current = true;
    setPreviewOpen(next);
    if (next) void pollOutput();
  };

  const agentLabel = WORKER_LABELS[card.agentType] ?? card.agentType;
  const detailText = card.error || cleanWorkerTitle(card.title, agentLabel);
  const isActivelyRunning = canInteract && WORKER_ACTIVE_STATES.has(liveState);
  const canSendFollowUp =
    canInteract &&
    (isActivelyRunning ||
      liveState === 'idle' ||
      Boolean(structuredSnap && liveState !== 'starting'));
  const stepCount = structuredSnap?.stepCount ?? 0;
  const effectiveStart = structuredSnap?.startedAt;
  const durationLabel = isActivelyRunning
    ? formatWorkerDuration(effectiveStart, undefined, nowTick)
    : structuredSnap?.finishedAt
      ? formatWorkerDuration(effectiveStart, structuredSnap.finishedAt)
      : undefined;

  useReportWorkerCard(
    {
      dispatchId: card.dispatchId,
      agentType: card.agentType,
      agentLabel,
      title: detailText,
      mode: structuredSnap?.mode,
      state: liveState,
      startedAt: effectiveStart,
      finishedAt: structuredSnap?.finishedAt,
      stepCount,
      summaryLine,
      finalResult: structuredSnap?.finalResult,
      error: card.error || structuredSnap?.error,
      logLines,
      ptySessionId: card.ptySessionId,
      cwd: card.cwd,
      workspaceId: card.workspaceId,
    },
    canInteract
      ? {
          onOpenTerminal: () => onOpenTerminal(card),
          onSendInput: sendInput,
          onStop: handleStop,
          onRefresh: pollOutput,
        }
      : undefined,
  );

  const Header = canInteract ? Button : 'div';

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
        <span className="chat-worker-card__name">{agentLabel}</span>
        <span
          className={`chat-worker-card__title${isFailed ? ' chat-worker-card__title--error' : ''}`}
          title={detailText}
        >
          {detailText}
        </span>
        <span className={`chat-worker-card__status chat-worker-card__status--${liveState}`}>
          {isDispatching || liveState === 'starting' || liveState === 'running' ? (
            <SpinnerIcon size={10} className="chat-tool-call-spinner" />
          ) : (
            <span className="chat-worker-card__status-dot" aria-hidden="true" />
          )}
          <span>{getWorkerStatusLabel(liveState, zh, stepCount, durationLabel, structuredSnap?.mode)}</span>
        </span>
        {canInteract && (
          <span className="chat-worker-card__disclosure">
            {isMobileViewport && overview ? (
              <>
                {zh ? '详情' : 'Details'} <span aria-hidden="true">›</span>
              </>
            ) : (
              <>
                {zh ? '日志' : 'Log'} <span aria-hidden="true">{previewOpen ? '▴' : '▾'}</span>
              </>
            )}
          </span>
        )}
      </Header>

      {!isFailed && liveState !== 'completed' && !previewOpen && !isMobileViewport && (logLines.length > 0 || summaryLine) ? (
        <div
          ref={liveStreamRef}
          className="chat-worker-card__live-stream"
          aria-label={zh ? '实时运行过程' : 'Live worker progress'}
        >
          {(logLines.length > 0 ? logLines.slice(-16) : [summaryLine]).map((line, index) => {
            const isTool = line.startsWith('▶ ') || line.startsWith('✓ ') || line.startsWith('✗ ');
            return (
              <div
                key={`${index}-${line.slice(0, 24)}`}
                className={
                  isTool ? 'chat-worker-card__stream-line chat-worker-card__stream-line--tool' : 'chat-worker-card__stream-line'
                }
              >
                {line}
              </div>
            );
          })}
        </div>
      ) : (
        summaryLine &&
        !isFailed &&
        liveState !== 'completed' && <div className="chat-worker-card__summary">{summaryLine}</div>
      )}

      {liveState === 'completed' && structuredSnap?.finalResult && (
        <div className="chat-worker-card__result">
          <MarkdownPreview content={structuredSnap.finalResult} />
        </div>
      )}

      {liveState === 'needs_attention' && canInteract && (
        <div className="chat-worker-card__attention">
          <span className="chat-worker-card__attention-label">
            {zh ? 'Worker 正在等待确认：' : 'Worker is waiting for confirmation:'}
          </span>
          <div className="chat-worker-card__attention-actions">
            <Button
              variant="primary"
              size="xs"
              disabled={sending}
              onClick={() => void sendInput('y', true)}
            >
              {zh ? '允许 (y)' : 'Allow (y)'}
            </Button>
            <Button
              variant="secondary"
              size="xs"
              disabled={sending}
              onClick={() => void sendInput('n', true)}
            >
              {zh ? '拒绝 (n)' : 'Deny (n)'}
            </Button>
            <Button
              variant="secondary"
              size="xs"
              disabled={sending}
              onClick={() => void sendInput('\r', false)}
            >
              Enter
            </Button>
          </div>
        </div>
      )}

      {canInteract && !isMobileViewport && (
        <div className="chat-worker-card__actions">
          <Button
            variant="secondary"
            size="xs"
            className="chat-worker-card__action-btn"
            data-action="worker-terminal-open"
            data-worker-dispatch-id={card.dispatchId}
            data-pty-session-id={card.ptySessionId}
            onClick={() => onOpenTerminal(card)}
          >
            {zh ? '接管终端' : 'Open terminal'}
          </Button>
          {liveState === 'completed' && (structuredSnap?.finalResult || logText) && (
            <Button
              variant="secondary"
              size="xs"
              className="chat-worker-card__action-btn"
              onClick={handleCopyResult}
            >
              {copiedResult ? (zh ? '已复制' : 'Copied') : zh ? '复制结论' : 'Copy result'}
            </Button>
          )}
          {WORKER_TERMINAL_STATES.has(liveState) && (
            <Button
              variant="secondary"
              size="xs"
              className="chat-worker-card__action-btn"
              onClick={() => {
                stoppedRef.current = false;
                void pollOutput();
              }}
            >
              {zh ? '刷新' : 'Refresh'}
            </Button>
          )}
          {isActivelyRunning && (
            <Button
              variant="secondary"
              size="xs"
              className="chat-worker-card__action-btn chat-worker-card__stop-btn"
              onClick={handleStop}
            >
              {zh ? '停止' : 'Stop'}
            </Button>
          )}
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
          {canSendFollowUp && (
            <div className="chat-worker-card__reply">
              <TextField
                value={replyText}
                placeholder={
                  structuredSnap && structuredSnap.mode !== 'terminal'
                    ? isActivelyRunning
                      ? zh
                        ? '运行中可排队追加指令（当前轮次结束后自动续跑）…'
                        : 'Queue follow-up (auto-resumes after current turn)…'
                      : zh
                        ? '继续追问此 Worker（自动 --resume 续跑）…'
                        : 'Send follow-up (--resume session)…'
                    : zh
                      ? '直接给 Worker 发送指令，按 Enter 提交…'
                      : 'Send follow-up to worker, press Enter…'
                }
                onChange={(e) => setReplyText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleReplySubmit();
                  }
                }}
              />
              <Button
                variant="primary"
                size="xs"
                disabled={!replyText.trim() || sending}
                onClick={handleReplySubmit}
              >
                {zh ? '发送' : 'Send'}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
