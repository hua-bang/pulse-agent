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

  const useDetailSheet = Boolean(overview);

  const handleHeaderClick = () => {
    if (!canInteract) return;
    if (useDetailSheet && overview) {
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
  const [stepsOpenInCompleted, setStepsOpenInCompleted] = useState(false);
  const shortSession = formatShortSession(
    entry.agentType,
    entry.cliSessionId,
    entry.codexSessionId,
  );
  const metaParts = [agentLabel, durationLabel].filter(Boolean);
  const fullMetaTooltip = [
    agentLabel,
    structuredSnap?.model,
    durationLabel,
    shortSession ? `id:${shortSession}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
  const failure =
    liveState === 'error' ? card.error || structuredSnap?.error || summaryLine : undefined;

  const latestStep = timelineItems.at(-1);
  const inlineSummary = useMemo(() => {
    if (failure) return failure;
    if (liveState === 'needs_attention') {
      return deniedActions?.length
        ? zh
          ? `权限受限：${deniedActions.slice(0, 2).join(', ')}`
          : `Blocked: ${deniedActions.slice(0, 2).join(', ')}`
        : zh
          ? '等待你的确认后继续'
          : 'Waiting for your confirmation';
    }
    if (isActivelyRunning) {
      if (latestStep) {
        return latestStep.detail ? `${latestStep.label} ${latestStep.detail}` : latestStep.label;
      }
      const fallback = progressLines.at(-1)?.replace(/^▶\s*/, '').trim();
      return fallback || (zh ? '执行中…' : 'Running…');
    }
    if (structuredSnap?.finalResult) {
      const compact = structuredSnap.finalResult
        .replace(/[#*_`>\-\[\]()]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      return compact.length > 96 ? `${compact.slice(0, 96)}…` : compact;
    }
    if (liveState === 'stopped') return zh ? '已手动停止' : 'Stopped';
    return undefined;
  }, [
    deniedActions,
    failure,
    isActivelyRunning,
    latestStep,
    liveState,
    progressLines,
    structuredSnap?.finalResult,
    zh,
  ]);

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
  const hasCompletedResult =
    (liveState === 'completed' || liveState === 'exited') && Boolean(structuredSnap?.finalResult);
  const showInlineBody = !useDetailSheet || liveState === 'error';
  const cardExpanded =
    !useDetailSheet &&
    (previewOpen ||
      composerOpen ||
      confirmTakeover ||
      isActivelyRunning ||
      liveState === 'needs_attention' ||
      liveState === 'error');

  return (
    <div
      className={`chat-worker-card chat-worker-card--${liveState}${isFailed ? ' chat-worker-card--failed' : ''}${cardExpanded ? ' chat-worker-card--expanded' : ''}${useDetailSheet ? ' chat-worker-card--orca' : ''}`}
      data-worker-dispatch-id={card.dispatchId}
      data-pty-session-id={card.ptySessionId || undefined}
      data-worker-state={liveState}
      data-worker-mode={structuredSnap?.mode ?? 'terminal'}
    >
      <div className="chat-worker-card__row-shell">
        <Header
          className="chat-worker-card__header"
          aria-expanded={canInteract && !useDetailSheet ? previewOpen : undefined}
          aria-controls={previewOpen && !useDetailSheet ? drawerId : undefined}
          onClick={canInteract ? handleHeaderClick : undefined}
        >
          <span
            className={`chat-worker-card__icon chat-worker-card__icon--${liveState}`}
            aria-label={`${agentLabel} · ${statusText}`}
            title={fullMetaTooltip || `${agentLabel} · ${statusText}`}
          >
            <AgentIcon id={card.agentType} size={13} />
            <span
              className={`chat-worker-card__corner-badge chat-worker-card__corner-badge--${liveState}`}
              aria-hidden="true"
            >
              {liveState === 'starting' || liveState === 'running' ? (
                <SpinnerIcon size={8} className="chat-tool-call-spinner" />
              ) : liveState === 'needs_attention' ? (
                '?'
              ) : null}
            </span>
          </span>

          {useDetailSheet ? (
            <span className="chat-worker-card__main">
              <span className="chat-worker-card__line-top">
                <span
                  className={`chat-worker-card__title${isFailed ? ' chat-worker-card__title--error' : ''}`}
                  title={detailText}
                >
                  {detailText}
                </span>
                <span className="chat-worker-card__row-meta">
                  {durationLabel && (
                    <span className="chat-worker-card__name" title={fullMetaTooltip}>
                      {durationLabel}
                    </span>
                  )}
                  {canInteract && (
                    <span className="chat-worker-card__disclosure" aria-hidden="true">
                      ›
                    </span>
                  )}
                </span>
              </span>
              {inlineSummary && (
                <span className="chat-worker-card__line-sub">
                  <span
                    className={`chat-worker-card__inline-summary${liveState === 'needs_attention' ? ' chat-worker-card__inline-summary--attention' : ''}`}
                    title={inlineSummary}
                  >
                    {inlineSummary}
                  </span>
                </span>
              )}
            </span>
          ) : (
            <>
              <span className="chat-worker-card__title-col">
                <span
                  className={`chat-worker-card__title${isFailed ? ' chat-worker-card__title--error' : ''}`}
                  title={detailText}
                >
                  {detailText}
                </span>
                {metaParts.length > 0 && (
                  <span className="chat-worker-card__name" title={fullMetaTooltip}>
                    {metaParts.join(' · ')}
                  </span>
                )}
              </span>
              <span className="chat-worker-card__row-meta">
                {liveState !== 'completed' && (
                  <span className={`chat-worker-card__status chat-worker-card__status--${liveState}`}>
                    <span>{statusText}</span>
                  </span>
                )}
                {canInteract && (
                  <span
                    className={`chat-worker-card__disclosure${previewOpen ? ' chat-worker-card__disclosure--open' : ''}`}
                    aria-hidden="true"
                  >
                    {CHEVRON_SVG}
                  </span>
                )}
              </span>
            </>
          )}
        </Header>

        {useDetailSheet && liveState === 'needs_attention' && canInteract && (
          <Button
            variant="primary"
            size="xs"
            className="chat-worker-card__attn-cta"
            onClick={(event) => {
              event.stopPropagation();
              if (deniedActions?.length) handleTerminalClick();
              else handleHeaderClick();
            }}
          >
            {deniedActions?.length
              ? zh
                ? '切入终端'
                : 'Open terminal'
              : zh
                ? '去确认'
                : 'Review'}
          </Button>
        )}

        {useDetailSheet && isActivelyRunning && liveState !== 'needs_attention' && canInteract && (
          <Button
            variant="secondary"
            size="xs"
            className="chat-worker-card__hover-stop chat-worker-card__stop-btn"
            disabled={entry.stopStatus === 'pending'}
            onClick={(event) => {
              event.stopPropagation();
              handleStop();
            }}
          >
            {zh ? '停止' : 'Stop'}
          </Button>
        )}
      </div>

      {entry.stopStatus && (
        <div className="chat-worker-stop-notice" role="status">
          {getWorkerStopNotice(entry.stopStatus, zh)}
        </div>
      )}

      {showInlineBody && (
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
          finalResult={useDetailSheet ? undefined : structuredSnap?.finalResult}
          fallbackProgressLine={useDetailSheet ? undefined : progressLines.at(-1)}
          latestStep={useDetailSheet ? undefined : latestStep}
          stepCount={entry.stepCount}
          deniedActions={deniedActions}
          logText={logText}
          onToggleExpand={canInteract ? handleHeaderClick : undefined}
          onOpenComposer={() => {
            if (useDetailSheet && overview) overview.openWorkerDetail(entry.dispatchId);
            else setComposerOpen(true);
          }}
          onSendInput={sendInput}
          onCancelTakeover={() => setConfirmTakeover(false)}
          onConfirmTakeover={openTerminalNow}
        />
      )}

      {previewOpen && canInteract && !useDetailSheet && (
        hasCompletedResult ? (
          <div className="chat-worker-card__activity-section">
            <button
              type="button"
              className="chat-worker-card__activity-toggle"
              aria-expanded={stepsOpenInCompleted}
              onClick={() => setStepsOpenInCompleted((current) => !current)}
            >
              <span>
                {zh
                  ? `执行过程 (${timelineItems.length || entry.stepCount || 0})`
                  : `Activity (${timelineItems.length || entry.stepCount || 0})`}
              </span>
              <span
                className={`chat-worker-card__disclosure${stepsOpenInCompleted ? ' chat-worker-card__disclosure--open' : ''}`}
                aria-hidden="true"
              >
                {CHEVRON_SVG}
              </span>
            </button>
            {stepsOpenInCompleted && (
              <WorkerStepTimeline
                id={drawerId}
                zh={zh}
                items={timelineItems}
                logText={logText}
                promptPreview={entry.promptPreview ?? card.prompt}
                cwd={entry.cwd ?? card.cwd}
              />
            )}
          </div>
        ) : (
          <WorkerStepTimeline
            id={drawerId}
            zh={zh}
            items={timelineItems}
            logText={logText}
            promptPreview={entry.promptPreview ?? card.prompt}
            cwd={entry.cwd ?? card.cwd}
          />
        )
      )}

      {canInteract && !useDetailSheet && (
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
