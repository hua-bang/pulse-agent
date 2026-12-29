import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../../../i18n';
import { SpinnerIcon } from '../../../../components/icons';
import { Button } from '../../../../components/ui';
import { AgentIcon } from '../../../coding-agent/icon';
import {
  useChatWorkerOverview,
  type WorkerOverviewEntry,
  type WorkerOverviewState,
} from './context';
import { WorkerDetailSheet } from './WorkerDetailSheet';
import { getWorkerStatusLabel, getWorkerStopNotice } from './workerStatusFormat';
import { hasWorkerViews, useWorkerLayout } from './useWorkerLayout';
import { H5WorkerDetail, type WorkerDraft } from './H5WorkerDetail';
import './index.css';

const ACTIVE_STATES = new Set<WorkerOverviewState>(['needs_attention', 'running', 'starting']);

function isActiveState(state: WorkerOverviewState): boolean {
  return ACTIVE_STATES.has(state);
}

function formatElapsed(startedAt: number | undefined, now: number, finishedAt?: number): string {
  if (!startedAt) return '';
  const sec = Math.max(1, Math.round(((finishedAt ?? now) - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

function stateRank(state: WorkerOverviewState): number {
  if (state === 'needs_attention') return 0;
  if (state === 'running') return 1;
  if (state === 'starting') return 2;
  if (state === 'unknown') return 4;
  return 3;
}

export const ChatWorkerOverview = memo(() => {
  const ctx = useChatWorkerOverview();
  const { language } = useI18n();
  const zh = language === 'zh';
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const touchStartYRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [confirmTakeoverId, setConfirmTakeoverId] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [drafts, setDrafts] = useState(() => new Map<string, WorkerDraft>());
  const layout = useWorkerLayout();
  const unified = hasWorkerViews();
  const isMobileSheet = layout !== 'desktop';

  const entries = ctx?.entries ?? [];

  const { activeEntries, completedEntries, waitingEntries, runningEntries } = useMemo(() => {
    const active: WorkerOverviewEntry[] = [];
    const completed: WorkerOverviewEntry[] = [];
    for (const entry of entries) {
      if (isActiveState(entry.state)) active.push(entry);
      else completed.push(entry);
    }
    active.sort(
      (a, b) => stateRank(a.state) - stateRank(b.state) || (a.startedAt ?? 0) - (b.startedAt ?? 0),
    );
    completed.sort(
      (a, b) => (b.finishedAt ?? b.startedAt ?? 0) - (a.finishedAt ?? a.startedAt ?? 0),
    );
    const waitingEntries = active.filter((e) => e.state === 'needs_attention');
    const runningEntries = active.filter((e) => e.state !== 'needs_attention');
    return { activeEntries: active, completedEntries: completed, waitingEntries, runningEntries };
  }, [entries]);

  const activeDetailEntry = useMemo(
    () =>
      ctx?.activeDetailId
        ? (entries.find((e) => e.dispatchId === ctx.activeDetailId) ?? null)
        : null,
    [ctx?.activeDetailId, entries],
  );

  // Tick 1s timer only while the overview panel is open and a worker is active.
  useEffect(() => {
    if (!open || activeEntries.length === 0) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, activeEntries.length]);

  // Hide mobile Jump-to-latest pill while the overview bottom sheet is open.
  useEffect(() => {
    if (!open || !isMobileSheet) return;
    document.documentElement.dataset.pulseH5WorkerSheet = 'true';
    return () => {
      if (!ctx?.activeDetailId) delete document.documentElement.dataset.pulseH5WorkerSheet;
    };
  }, [open, isMobileSheet, ctx?.activeDetailId]);

  // Close on Escape or outside click.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && !rootRef.current?.contains(target) && !panelRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [open]);

  const visibleCount = activeEntries.length + completedEntries.length;
  if (!ctx || visibleCount === 0) return null;

  const waitingCount = waitingEntries.length;
  const runningCount = runningEntries.length;
  const tone = waitingCount > 0 ? 'warning' : runningCount > 0 ? 'running' : 'done';
  const waitingLabel = zh ? `${waitingCount} 待确认` : `${waitingCount} needs input`;
  const runningLabel = zh ? `${runningCount} 运行中` : `${runningCount} Running`;
  const passiveGroups = (
    ['unknown', 'unavailable', 'error', 'idle', 'completed', 'stopped', 'exited'] as const
  )
    .map((state) => ({ state, items: completedEntries.filter((entry) => entry.state === state) }))
    .filter((group) => group.items.length > 0);
  const readyLabel =
    passiveGroups.length === 1
      ? getWorkerStatusLabel(passiveGroups[0].state, zh, 0)
      : zh
        ? '全部任务'
        : 'All tasks';
  const activeGroups = [
    {
      key: 'waiting',
      tone: 'warning',
      title: zh ? '待确认' : 'Needs input',
      items: waitingEntries,
    },
    {
      key: 'running',
      tone: 'running',
      title: zh ? '正在运行' : 'Running Workers',
      items: runningEntries,
    },
  ].filter((group) => group.items.length > 0);

  const showDetails = (entry: WorkerOverviewEntry) => {
    setOpen(false);
    setConfirmTakeoverId(null);
    ctx.openWorkerDetail(entry.dispatchId);
  };

  const detailsButton = (entry: WorkerOverviewEntry) =>
    !isMobileSheet && !unified && (
      <Button
        variant="secondary"
        size="xs"
        className="chat-worker-overview__details"
        aria-label={zh ? `查看详情 ${entry.title}` : `Details for ${entry.title}`}
        onClick={() => showDetails(entry)}
      >
        {zh ? '详情' : 'Details'}
      </Button>
    );

  const handleInspect = (entry: WorkerOverviewEntry) => {
    if (unified || isMobileSheet || entry.state === 'unavailable' || entry.state === 'unknown') {
      return showDetails(entry);
    }
    if (isActiveState(entry.state) && entry.mode !== 'terminal') {
      ctx.locateWorker(entry.dispatchId);
      setConfirmTakeoverId((prev) => (prev === entry.dispatchId ? null : entry.dispatchId));
      return;
    }
    setOpen(false);
    setConfirmTakeoverId(null);
    ctx.locateWorker(entry.dispatchId);
    ctx.openWorkerTerminal(entry.dispatchId);
  };

  const handleConfirmTakeover = (dispatchId: string) => {
    setOpen(false);
    setConfirmTakeoverId(null);
    ctx.locateWorker(dispatchId);
    ctx.openWorkerTerminal(dispatchId);
  };

  const overlayContent = open ? (
    <>
      <div
        className="chat-worker-overview__backdrop"
        aria-hidden="true"
        onClick={() => setOpen(false)}
      />
      <div
        ref={panelRef}
        id={panelId}
        className="chat-worker-overview__panel"
        role="dialog"
        aria-label={zh ? '当前对话 Worker 列表' : 'Conversation Workers'}
      >
        <div
          className="chat-worker-overview__handle-zone"
          onTouchStart={(e) => {
            if (e.touches.length === 1) touchStartYRef.current = e.touches[0].clientY;
          }}
          onTouchEnd={(e) => {
            if (touchStartYRef.current !== null && e.changedTouches.length === 1) {
              if (e.changedTouches[0].clientY - touchStartYRef.current > 60) setOpen(false);
            }
            touchStartYRef.current = null;
          }}
        >
          <div className="chat-worker-overview__handle" aria-hidden="true" />
        </div>
        <div className="chat-worker-overview__head">
          <span className="chat-worker-overview__head-title">
            {isMobileSheet
              ? zh
                ? 'Worker 列表 · 点击查看详情'
                : 'Workers · Tap for details'
              : zh
                ? 'Worker 列表 · 点击打开标签页'
                : 'Workers · Open in tab'}
          </span>
          <button
            type="button"
            className="chat-worker-overview__close"
            aria-label={zh ? '关闭概览' : 'Close overview'}
            onClick={() => setOpen(false)}
          >
            ×
          </button>
        </div>

        {activeGroups.map((group) => (
          <div key={group.key} className="chat-worker-overview__section">
            <div className="chat-worker-overview__section-head">
              <span
                className={`chat-worker-overview__section-title chat-worker-overview__section-title--${group.tone}`}
              >
                {group.title}
              </span>
              <span className="chat-worker-overview__count">{group.items.length}</span>
            </div>
            <div className="chat-worker-overview__list">
              {group.items.map((entry) => {
                const elapsed = formatElapsed(entry.startedAt, nowTick);
                const subText = entry.summaryLine
                  ? entry.summaryLine.replace(/^▶ /, '')
                  : entry.mode === 'terminal'
                    ? zh
                      ? '交互式终端运行中'
                      : 'Running in interactive terminal'
                    : '';
                const confirmingTakeover = !isMobileSheet && confirmTakeoverId === entry.dispatchId;
                return (
                  <div key={entry.dispatchId}>
                    <div
                      className={`chat-worker-overview__row-wrap${
                        entry.state === 'needs_attention'
                          ? ' chat-worker-overview__row-wrap--warning'
                          : ''
                      }`}
                    >
                      <button
                        type="button"
                        className="chat-worker-overview__row"
                        onClick={() => handleInspect(entry)}
                      >
                        <div className="chat-worker-overview__row-main">
                          <span className="chat-worker-overview__row-status" aria-hidden="true">
                            {entry.state === 'needs_attention' ? (
                              <span className="chat-worker-overview__dot chat-worker-overview__dot--warning" />
                            ) : (
                              <SpinnerIcon
                                size={12}
                                className="chat-spin chat-worker-overview__spinner"
                              />
                            )}
                          </span>
                          <AgentIcon id={entry.agentType} size={13} />
                          <span className="chat-worker-overview__row-agent">
                            {entry.agentLabel}
                          </span>
                          <span className="chat-worker-overview__row-title">{entry.title}</span>
                          <span
                            className={`chat-worker-overview__row-meta${
                              entry.state === 'needs_attention'
                                ? ' chat-worker-overview__row-meta--warning'
                                : ''
                            }`}
                          >
                            {getWorkerStatusLabel(entry.state, zh, 0, elapsed)}
                          </span>
                        </div>
                        {subText && (
                          <div className="chat-worker-overview__row-sub">
                            <span className="chat-worker-overview__row-sub-text">{subText}</span>
                          </div>
                        )}
                        {entry.stopStatus && (
                          <span className="chat-worker-stop-notice" role="status">
                            {getWorkerStopNotice(entry.stopStatus, zh)}
                          </span>
                        )}
                      </button>
                      {detailsButton(entry)}
                      {!unified && <button
                        type="button"
                        className="chat-worker-overview__row-stop"
                        disabled={entry.stopStatus === 'pending'}
                        aria-label={zh ? `停止 ${entry.title}` : `Stop ${entry.title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          ctx.stopWorker(entry.dispatchId);
                        }}
                      >
                        {zh ? '停止' : 'Stop'}
                      </button>}
                    </div>
                    {confirmingTakeover && (
                      <div className="chat-worker-overview__takeover-confirm">
                        <span>
                          {zh
                            ? '接管终端会中断当前无头轮次并切入交互终端'
                            : 'Opening terminal interrupts the active headless turn'}
                        </span>
                        <div className="chat-worker-overview__takeover-actions">
                          <button
                            type="button"
                            className="chat-worker-overview__takeover-btn chat-worker-overview__takeover-btn--primary"
                            onClick={() => handleConfirmTakeover(entry.dispatchId)}
                          >
                            {zh ? '接管终端' : 'Take over'}
                          </button>
                          <button
                            type="button"
                            className="chat-worker-overview__takeover-btn"
                            onClick={() => setConfirmTakeoverId(null)}
                          >
                            {zh ? '取消' : 'Cancel'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}

        {passiveGroups.map(({ state, items }) => (
          <div key={state} className="chat-worker-overview__section">
            <div className="chat-worker-overview__section-head">
              <span>{getWorkerStatusLabel(state, zh, 0)}</span>
              <span className="chat-worker-overview__count">{items.length}</span>
            </div>
            <div className="chat-worker-overview__list">
              {items.map((entry) => {
                const isError = entry.state === 'error';
                const statusText = getWorkerStatusLabel(entry.state, zh, 0, undefined, entry.mode);
                return (
                  <div key={entry.dispatchId} className="chat-worker-overview__row-wrap">
                    <button
                      type="button"
                      className="chat-worker-overview__row chat-worker-overview__row--done"
                      onClick={() => handleInspect(entry)}
                    >
                      <div className="chat-worker-overview__row-main">
                        <span className="chat-worker-overview__row-status" aria-hidden="true">
                          {entry.state === 'unknown' ? (
                            <SpinnerIcon
                              size={12}
                              className="chat-spin chat-worker-overview__spinner"
                            />
                          ) : (
                            <span
                              className={`chat-worker-overview__dot chat-worker-overview__dot--${isError ? 'error' : state === 'unavailable' ? 'unavailable' : 'done'}`}
                            />
                          )}
                        </span>
                        <AgentIcon id={entry.agentType} size={13} />
                        <span className="chat-worker-overview__row-agent">{entry.agentLabel}</span>
                        <span className="chat-worker-overview__row-title">{entry.title}</span>
                        <span className="chat-worker-overview__row-meta">{statusText}</span>
                      </div>
                      {entry.summaryLine && (
                        <div className="chat-worker-overview__row-sub">
                          <span className="chat-worker-overview__row-sub-text">
                            {entry.summaryLine.replace(/^▶ /, '')}
                          </span>
                        </div>
                      )}
                      {entry.stopStatus && (
                        <span className="chat-worker-stop-notice" role="status">
                          {getWorkerStopNotice(entry.stopStatus, zh)}
                        </span>
                      )}
                    </button>
                    {detailsButton(entry)}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </>
  ) : null;

  return (
    <div ref={rootRef} className={`chat-worker-overview chat-worker-overview--${tone}`}>
      <div className="chat-worker-overview__bar">
        <button
          type="button"
          className={`chat-worker-overview__trigger chat-worker-overview__trigger--${tone}`}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((prev) => !prev)}
        >
          <span className="chat-worker-overview__trigger-left">
            <strong>Worker {visibleCount}</strong>
            <span className="chat-worker-overview__divider" aria-hidden="true" />
            {waitingCount === 0 && runningCount === 0 ? (
              <span className="chat-worker-overview__summary">{readyLabel}</span>
            ) : (
              <>
                {waitingCount > 0 && (
                  <span className="chat-worker-overview__segment chat-worker-overview__segment--warning">
                    <span
                      className="chat-worker-overview__dot chat-worker-overview__dot--warning"
                      aria-hidden="true"
                    />
                    <span className="chat-worker-overview__summary">{waitingLabel}</span>
                  </span>
                )}
                {waitingCount > 0 && runningCount > 0 && (
                  <span className="chat-worker-overview__divider" aria-hidden="true" />
                )}
                {runningCount > 0 && (
                  <span className="chat-worker-overview__segment chat-worker-overview__segment--running">
                    <span
                      className="chat-worker-overview__dot chat-worker-overview__dot--running"
                      aria-hidden="true"
                    />
                    <span className="chat-worker-overview__summary">{runningLabel}</span>
                  </span>
                )}
              </>
            )}
          </span>
          <span className="chat-worker-overview__trigger-right" aria-hidden="true">
            {isMobileSheet && activeEntries.length > 0 && (
              <span className="chat-worker-overview__all">{zh ? '全部任务' : 'All tasks'}</span>
            )}
            <span className="chat-worker-overview__chevron">{open ? '▴' : '▾'}</span>
          </span>
        </button>
      </div>

      {overlayContent &&
        (isMobileSheet ? createPortal(overlayContent, document.body) : overlayContent)}

      {activeDetailEntry && (unified ? (
        <H5WorkerDetail
          key={activeDetailEntry.ptySessionId}
          entry={activeDetailEntry}
          draft={drafts.get(activeDetailEntry.ptySessionId)}
          update={next => setDrafts(prev => new Map(prev).set(activeDetailEntry.ptySessionId, next))}
        />
      ) : (
        <WorkerDetailSheet
          entry={activeDetailEntry}
          onClose={ctx.closeWorkerDetail}
          onLocate={() => ctx.locateWorker(activeDetailEntry.dispatchId)}
          onOpenTerminal={() => ctx.openWorkerTerminal(activeDetailEntry.dispatchId)}
          onStop={() => ctx.stopWorker(activeDetailEntry.dispatchId)}
          onSendInput={(text, submit) =>
            ctx.sendWorkerInput(activeDetailEntry.dispatchId, text, submit)
          }
          onRefresh={() => ctx.refreshWorker(activeDetailEntry.dispatchId)}
        />
      ))}
    </div>
  );
});
