import { useCallback, useEffect, useRef, useState } from 'react';
import {
  decodeStructuredWorkerSnapshot,
  summarizeWorkerTerminalOutput,
  type StructuredWorkerSnapshot,
  type WorkerLiveState,
} from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import { useI18n } from '../../../../../i18n';
import { SpinnerIcon } from '../../../../../components/icons';
import { Button, TextField } from '../../../../../components/ui';
import { AgentIcon } from '../../../../coding-agent/icon';
import type { WorkerDispatchCardData } from './DelegationCards';

const WORKER_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
};

const POLL_INTERVAL_MS = 2000;
const RUNNING_STATES = new Set<WorkerLiveState>(['starting', 'running', 'needs_attention', 'idle']);

interface WorkerDispatchCardProps {
  card: WorkerDispatchCardData;
  onOpenTerminal: (card: WorkerDispatchCardData) => void;
}

function formatDuration(startedAt: number, finishedAt?: number): string {
  const sec = Math.max(1, Math.round(((finishedAt ?? Date.now()) - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

function getStatusLabel(
  state: WorkerLiveState,
  zh: boolean,
  stepCount: number,
  duration?: string,
): string {
  const steps = stepCount > 0 ? (zh ? ` · ${stepCount} 步` : ` · ${stepCount} steps`) : '';
  const dur = duration ? ` (${duration})` : '';
  switch (state) {
    case 'starting':
      return zh ? '启动中' : 'Starting';
    case 'running':
      return `${zh ? '运行中' : 'Running'}${steps}`;
    case 'needs_attention':
      return zh ? '需确认' : 'Needs input';
    case 'idle':
      return zh ? '等待输入' : 'Ready';
    case 'completed':
      return `${zh ? '已完成' : 'Completed'}${steps}${dur}`;
    case 'stopped':
      return zh ? '已停止' : 'Stopped';
    case 'exited':
      return zh ? '已结束' : 'Exited';
    case 'error':
      return zh ? '异常' : 'Error';
  }
}

export const WorkerDispatchCard = ({ card, onOpenTerminal }: WorkerDispatchCardProps) => {
  const { language } = useI18n();
  const zh = language === 'zh';
  const isDispatching = card.status === 'running' || card.status === 'queued';
  const isFailed = card.status === 'failed' || Boolean(card.error);
  const canInteract = Boolean(card.ptySessionId && !card.error);

  const [liveState, setLiveState] = useState<WorkerLiveState>(
    isFailed ? 'error' : isDispatching ? 'starting' : 'running',
  );
  const [structuredSnap, setStructuredSnap] = useState<StructuredWorkerSnapshot | null>(null);
  const [summaryLine, setSummaryLine] = useState('');
  const [tailLines, setTailLines] = useState<string[]>([]);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const stoppedRef = useRef(false);

  const pollOutput = useCallback(async () => {
    if (!canInteract || stoppedRef.current) return;
    const pty = window.canvasWorkspace?.pty;
    if (!pty?.getScrollback) return;
    try {
      const res = await pty.getScrollback(card.ptySessionId, 8000, card.workspaceId);
      if (stoppedRef.current) return;
      if (!res.ok) {
        setLiveState('exited');
        return;
      }
      const structured = decodeStructuredWorkerSnapshot(res.text);
      if (structured) {
        setStructuredSnap(structured);
        setLiveState(structured.state);
        setSummaryLine(structured.error || structured.summaryLine);
        setTailLines(structured.logLines.slice(-14));
        return;
      }
      setStructuredSnap(null);
      const parsed = summarizeWorkerTerminalOutput(res.text ?? '', true, 10);
      setLiveState(parsed.state);
      setSummaryLine(parsed.summaryLine);
      setTailLines(parsed.tailLines);
    } catch {
      // Transient polling errors should not kill the card state.
    }
  }, [canInteract, card.ptySessionId]);

  useEffect(() => {
    if (!canInteract || isFailed) {
      if (isFailed) setLiveState('error');
      return;
    }
    stoppedRef.current = false;
    void pollOutput();
    const timer = window.setInterval(() => {
      if (document.hidden || stoppedRef.current) return;
      void pollOutput();
    }, POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [canInteract, isFailed, pollOutput]);

  const sendInput = useCallback(
    async (text: string, submit = true) => {
      const pty = window.canvasWorkspace?.pty;
      if (!pty || !card.ptySessionId) return;
      setSending(true);
      try {
        stoppedRef.current = false;
        pty.write(card.ptySessionId, text);
        if (submit && !structuredSnap) {
          await new Promise((r) => window.setTimeout(r, 40));
          pty.write(card.ptySessionId, '\r');
        }
        if (structuredSnap) setLiveState('starting');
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

  const handleStop = () => {
    const pty = window.canvasWorkspace?.pty;
    if (!pty || !card.ptySessionId) return;
    stoppedRef.current = true;
    pty.kill(card.ptySessionId);
    setLiveState('stopped');
  };

  const agentLabel = WORKER_LABELS[card.agentType] ?? card.agentType;
  const detailText = card.error || card.title;
  const isRunning = canInteract && RUNNING_STATES.has(liveState);
  const canSendFollowUp =
    canInteract && (isRunning || Boolean(structuredSnap && liveState !== 'starting'));
  const stepCount = structuredSnap?.stepCount ?? 0;
  const durationLabel =
    structuredSnap && structuredSnap.finishedAt
      ? formatDuration(structuredSnap.startedAt, structuredSnap.finishedAt)
      : undefined;

  return (
    <div
      className={`chat-worker-card chat-worker-card--${liveState}${isFailed ? ' chat-worker-card--failed' : ''}`}
      data-worker-dispatch-id={card.dispatchId}
      data-pty-session-id={card.ptySessionId || undefined}
      data-worker-state={liveState}
      data-worker-mode={structuredSnap ? 'structured' : 'terminal'}
    >
      <div className="chat-worker-card__header">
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
          <span>{getStatusLabel(liveState, zh, stepCount, durationLabel)}</span>
        </span>
      </div>

      {summaryLine && !isFailed && liveState !== 'completed' && (
        <div className="chat-worker-card__summary" title={summaryLine}>
          {summaryLine}
        </div>
      )}

      {liveState === 'completed' && structuredSnap?.finalResult && (
        <div className="chat-worker-card__result">
          {structuredSnap.finalResult.length > 320
            ? `${structuredSnap.finalResult.slice(0, 318)}…`
            : structuredSnap.finalResult}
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

      {canInteract && (
        <div className="chat-worker-card__actions">
          <Button
            variant="secondary"
            size="xs"
            className="chat-worker-card__action-btn"
            onClick={() => {
              const next = !previewOpen;
              setPreviewOpen(next);
              if (next) void pollOutput();
            }}
          >
            {previewOpen ? (zh ? '收起日志' : 'Hide log') : (zh ? '实时日志' : 'Live log')}
          </Button>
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
          {isRunning && (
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

      {previewOpen && canInteract && (
        <div className="chat-worker-card__preview">
          <pre className="chat-worker-card__log">
            {tailLines.length > 0
              ? tailLines.join('\n')
              : (zh ? '正在等待 Worker 输出…' : 'Waiting for worker output…')}
          </pre>
          {canSendFollowUp && (
            <div className="chat-worker-card__reply">
              <TextField
                value={replyText}
                placeholder={
                  structuredSnap && !isRunning
                    ? (zh ? '继续追问此 Worker（自动 --resume 续跑）…' : 'Send follow-up (--resume session)…')
                    : (zh ? '直接给 Worker 发送指令，按 Enter 提交…' : 'Send follow-up to worker, press Enter…')
                }
                onChange={(e) => setReplyText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleReplySubmit();
                  }
                }}
              />
              <Button variant="primary" size="xs" disabled={!replyText.trim() || sending} onClick={handleReplySubmit}>
                {zh ? '发送' : 'Send'}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
