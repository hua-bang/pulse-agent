import { useEffect, useId, useMemo, useState } from 'react';
import { useI18n } from '../../../../../i18n';
import { SpinnerIcon } from '../../../../../components/icons';
import { Button } from '../../../../../components/ui';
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
} from '../../ChatWorkerOverview/workerStatusFormat';
import type { WorkerDispatchCardData } from './DelegationCards';
import { WorkerCardBody } from './WorkerCardBody';
import { WorkerCardFooter } from './WorkerCardFooter';
import { buildWorkerTimelineItems } from './workerCardSteps';
import { WorkerStepTimeline } from './WorkerStepTimeline';

interface Props {
  card: WorkerDispatchCardData;
  onOpenTerminal: (card: WorkerDispatchCardData) => void;
  onStateChange?: (dispatchId: string, state: WorkerOverviewState) => void;
}

const CHEVRON_SVG = (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M4.5 6.5L8 10l3.5-3.5"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

function formatShortSession(
  agentType: string,
  cliSessionId?: string,
  codexSessionId?: string,
): string | undefined {
  const id = agentType === 'codex' ? codexSessionId : cliSessionId;
  if (!id) return undefined;
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

export const WorkerDispatchCard = ({
  card,
  onOpenTerminal,
  onStateChange,
}: Props) => {
  const { language } = useI18n();
  const zh = language === 'zh';
  const overview = useChatWorkerOverview();
  const isDispatching = card.status === 'running' || card.status === 'queued';
  const isFailed = card.status === 'failed' || Boolean(card.error);
  const canInteract = Boolean(card.ptySessionId && !isFailed);
  const managed = overview?.historyManaged;
  const local = useWorkerMonitor(card, { enabled: !managed });
  const shared = managed && overview.entries.find((item) => item.ptySessionId === card.ptySessionId);
  const entry = shared || local.entry;
  const {
    agentLabel,
    title: detailText,
    logLines = [],
    progressLines = [],
    steps,
    summaryLine,
    deniedActions,
  } = entry;
  const structuredSnap = entry.mode ? entry : undefined;
  const liveState = isDispatching && !card.ptySessionId ? 'starting' : entry.state;
  const drawerId = useId();

  const [previewOpen, setPreviewOpen] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [confirmTakeover, setConfirmTakeover] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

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
    if (!WORKER_ACTIVE_STATES.has(liveState)) setConfirmTakeover(false);
  }, [liveState]);

  const pollOutput = () => (managed ? overview.refreshWorker(entry.dispatchId) : local.refresh());
  const handleStop = () => (managed ? overview.stopWorker(entry.dispatchId) : local.stop());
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
    setComposerOpen(false);
    void sendInput(trimmed, true);
  };

  const logText = useMemo(() => logLines.join('\n'), [logLines]);
  const isActivelyRunning = canInteract && WORKER_ACTIVE_STATES.has(liveState);
  const isLiveTerminal =
    structuredSnap?.mode === 'terminal' &&
    structuredSnap.finishedAt === undefined &&
    liveState !== 'exited' &&
    liveState !== 'stopped';
  const isResumable = Boolean(entry.resumable || entry.cliSessionId || entry.codexSessionId);
  const needsSessionBinding =
    structuredSnap?.mode === 'structured' &&
    isActivelyRunning &&
    !isResumable &&
    (entry.agentType === 'agy' || entry.agentType === 'codex');
  const needsTakeoverConfirm = isActivelyRunning && structuredSnap?.mode !== 'terminal';

  const timelineItems = useMemo(
    () => buildWorkerTimelineItems(steps, logLines, liveState === 'running', zh),
    [steps, logLines, liveState, zh],
  );

  const handleHeaderClick = () => {
    if (!canInteract) return;
    if (isMobileViewport && overview) {
      overview.openWorkerDetail(entry.dispatchId);
      return;
    }
    const next = !previewOpen;
    setPreviewOpen(next);
    if (next) void pollOutput();
  };

  const openTerminalNow = () => {
    setConfirmTakeover(false);
    onOpenTerminal({
      ...card,
      cliSessionId: entry.cliSessionId ?? card.cliSessionId,
      cwd: entry.cwd ?? card.cwd,
    });
  };

  const handleTerminalClick = () => {
    if (needsSessionBinding) return;
    if (needsTakeoverConfirm && !confirmTakeover) {
      setConfirmTakeover(true);
      return;
    }
    openTerminalNow();
  };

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
  const shortSession = formatShortSession(
    entry.agentType,
    entry.cliSessionId,
    entry.codexSessionId,
  );
  const metaParts = [
    agentLabel,
    structuredSnap?.model,
    durationLabel,
    shortSession ? `id:${shortSession}` : undefined,
  ].filter(Boolean);
  const failure =
    liveState === 'error' ? card.error || structuredSnap?.error || summaryLine : undefined;

  useReportWorkerCard(
    local.entry,
    {
      onOpenTerminal: () =>
        onOpenTerminal({
          ...card,
          cliSessionId: local.entry.cliSessionId ?? card.cliSessionId,
          cwd: local.entry.cwd ?? card.cwd,
        }),
      onSendInput: local.sendInput,
      onStop: local.stop,
      onRefresh: local.refresh,
    },
    !managed,
  );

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
        aria-controls={previewOpen && !isMobileViewport ? drawerId : undefined}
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
          <span className="chat-worker-card__name">{metaParts.join(' · ')}</span>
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
          <span
            className={`chat-worker-card__disclosure${previewOpen ? ' chat-worker-card__disclosure--open' : ''}`}
            aria-hidden="true"
          >
            {isMobileViewport && overview ? '›' : CHEVRON_SVG}
          </span>
        )}
      </Header>

      {entry.stopStatus && (
        <div className="chat-worker-stop-notice" role="status">
          {getWorkerStopNotice(entry.stopStatus, zh)}
        </div>
      )}

      <WorkerCardBody
        zh={zh}
        liveState={liveState}
        canInteract={canInteract}
        isMobileViewport={isMobileViewport}
        previewOpen={previewOpen}
        isLiveTerminal={isLiveTerminal}
        isResumable={isResumable}
        composerOpen={composerOpen}
        confirmTakeover={confirmTakeover}
        sending={sending}
        failure={failure}
        finalResult={structuredSnap?.finalResult}
        fallbackProgressLine={progressLines.at(-1)}
        latestStep={timelineItems.at(-1)}
        stepCount={entry.stepCount}
        deniedActions={deniedActions}
        logText={logText}
        onOpenComposer={() => {
          if (isMobileViewport && overview) overview.openWorkerDetail(entry.dispatchId);
          else setComposerOpen(true);
        }}
        onSendInput={sendInput}
        onCancelTakeover={() => setConfirmTakeover(false)}
        onConfirmTakeover={openTerminalNow}
      />

      {previewOpen && canInteract && !isMobileViewport && (
        <WorkerStepTimeline
          id={drawerId}
          zh={zh}
          items={timelineItems}
          logText={logText}
          promptPreview={entry.promptPreview ?? card.prompt}
          cwd={entry.cwd ?? card.cwd}
        />
      )}

      {canInteract && (
        <WorkerCardFooter
          zh={zh}
          dispatchId={card.dispatchId}
          ptySessionId={card.ptySessionId}
          liveState={liveState}
          stopStatus={entry.stopStatus}
          isMobileViewport={isMobileViewport}
          hasOverview={Boolean(overview)}
          progressCount={progressLines.length}
          isActivelyRunning={isActivelyRunning}
          isLiveTerminal={isLiveTerminal}
          isResumable={isResumable}
          canSendFollowUp={canSendFollowUp}
          needsSessionBinding={needsSessionBinding}
          composerOpen={composerOpen}
          replyText={replyText}
          sending={sending}
          onReplyTextChange={setReplyText}
          onToggleComposer={() => setComposerOpen((prev) => !prev)}
          onCloseComposer={() => setComposerOpen(false)}
          onSubmitReply={handleReplySubmit}
          onOpenDetails={handleHeaderClick}
          onOpenTerminal={handleTerminalClick}
          onStop={handleStop}
        />
      )}
    </div>
  );
};
