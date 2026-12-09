import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { WorkerLiveState } from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import { useI18n } from '../../../../i18n';
import { SpinnerIcon } from '../../../../components/icons';
import { AgentIcon } from '../../../coding-agent/icon';
import { useChatWorkerOverview, type WorkerOverviewEntry } from './context';
import './index.css';

const ACTIVE_STATES = new Set<WorkerLiveState>(['needs_attention', 'running', 'starting']);

function isActiveState(state: WorkerLiveState): boolean {
  return ACTIVE_STATES.has(state);
}

function formatElapsed(startedAt: number, now: number, finishedAt?: number): string {
  const sec = Math.max(1, Math.round(((finishedAt ?? now) - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

function stateRank(state: WorkerLiveState): number {
  if (state === 'needs_attention') return 0;
  if (state === 'running') return 1;
  if (state === 'starting') return 2;
  return 3;
}

export const ChatWorkerOverview = () => {
  const ctx = useChatWorkerOverview();
  const { language } = useI18n();
  const zh = language === 'zh';
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const isMobileSheet =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 640px)').matches;

  const entries = ctx?.entries ?? [];

  const { activeEntries, completedEntries, waitingCount } = useMemo(() => {
    const active: WorkerOverviewEntry[] = [];
    const completed: WorkerOverviewEntry[] = [];
    for (const entry of entries) {
      if (isActiveState(entry.state)) active.push(entry);
      else completed.push(entry);
    }
    active.sort((a, b) => stateRank(a.state) - stateRank(b.state) || a.startedAt - b.startedAt);
    completed.sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
    const waiting = active.filter((e) => e.state === 'needs_attention').length;
    return { activeEntries: active, completedEntries: completed, waitingCount: waiting };
  }, [entries]);

  // Tick 1s timer only while the overview panel is open and a worker is active.
  useEffect(() => {
    if (!open || activeEntries.length === 0) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, activeEntries.length]);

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

  if (!ctx || entries.length === 0) return null;

  const tone = waitingCount > 0 ? 'warning' : activeEntries.length > 0 ? 'running' : 'done';

  const summaryLabel =
    waitingCount > 0
      ? zh
        ? `${activeEntries.length} 个运行中 · ${waitingCount} 待确认`
        : `${activeEntries.length} running · ${waitingCount} needs input`
      : activeEntries.length > 0
        ? zh
          ? `${activeEntries.length} 个 Agent 运行中`
          : `${activeEntries.length} Running`
        : zh
          ? `${entries.length} 个 Worker 已就绪`
          : `${entries.length} Workers ready`;

  const handleSelect = (dispatchId: string) => {
    ctx.locateWorker(dispatchId);
    setOpen(false);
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
        aria-label={zh ? '当前对话 Agent 概览' : 'Chat Agents Overview'}
      >
        <div className="chat-worker-overview__handle" aria-hidden="true" />
        <div className="chat-worker-overview__head">
          <span className="chat-worker-overview__head-title">
            {zh ? 'Overview · 点击打开终端' : 'Overview · Open terminal'}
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

        {activeEntries.length > 0 && (
          <div className="chat-worker-overview__section">
            <div className="chat-worker-overview__section-head">
              <span>{zh ? '正在运行' : 'Running Workers'}</span>
              <span className="chat-worker-overview__count">{activeEntries.length}</span>
            </div>
            <div className="chat-worker-overview__list">
              {activeEntries.map((entry) => (
                <button
                  key={entry.dispatchId}
                  type="button"
                  className={`chat-worker-overview__row${
                    entry.state === 'needs_attention' ? ' chat-worker-overview__row--warning' : ''
                  }`}
                  onClick={() => handleSelect(entry.dispatchId)}
                >
                  <span className="chat-worker-overview__row-status" aria-hidden="true">
                    {entry.state === 'needs_attention' ? (
                      <span className="chat-worker-overview__dot chat-worker-overview__dot--warning" />
                    ) : (
                      <SpinnerIcon size={12} className="chat-spin chat-worker-overview__spinner" />
                    )}
                  </span>
                  <AgentIcon id={entry.agentType} size={13} />
                  <span className="chat-worker-overview__row-agent">{entry.agentLabel}</span>
                  <span className="chat-worker-overview__row-title">{entry.title}</span>
                  <span
                    className={`chat-worker-overview__row-meta${
                      entry.state === 'needs_attention'
                        ? ' chat-worker-overview__row-meta--warning'
                        : ''
                    }`}
                  >
                    {entry.state === 'needs_attention'
                      ? zh
                        ? '待确认'
                        : 'Needs input'
                      : formatElapsed(entry.startedAt, nowTick)}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {completedEntries.length > 0 && (
          <div className="chat-worker-overview__section">
            <div className="chat-worker-overview__section-head">
              <span>{zh ? '已完成 / 就绪' : 'Completed'}</span>
              <span className="chat-worker-overview__count">{completedEntries.length}</span>
            </div>
            <div className="chat-worker-overview__list">
              {completedEntries.map((entry) => {
                const isError = entry.state === 'error';
                return (
                  <button
                    key={entry.dispatchId}
                    type="button"
                    className="chat-worker-overview__row chat-worker-overview__row--done"
                    onClick={() => handleSelect(entry.dispatchId)}
                  >
                    <span className="chat-worker-overview__row-status" aria-hidden="true">
                      <span
                        className={`chat-worker-overview__dot chat-worker-overview__dot--${isError ? 'error' : 'done'}`}
                      />
                    </span>
                    <AgentIcon id={entry.agentType} size={13} />
                    <span className="chat-worker-overview__row-agent">{entry.agentLabel}</span>
                    <span className="chat-worker-overview__row-title">{entry.title}</span>
                    <span className="chat-worker-overview__row-meta">
                      {isError
                        ? zh
                          ? '异常'
                          : 'Error'
                        : entry.state === 'idle'
                          ? zh
                            ? '就绪'
                            : 'Ready'
                          : zh
                            ? '完成'
                            : 'Done'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </>
  ) : null;

  return (
    <div ref={rootRef} className="chat-worker-overview">
      <div className="chat-worker-overview__bar">
        <button
          type="button"
          className={`chat-worker-overview__trigger chat-worker-overview__trigger--${tone}`}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((prev) => !prev)}
        >
          <span className="chat-worker-overview__trigger-left">
            <span
              className={`chat-worker-overview__dot chat-worker-overview__dot--${tone}`}
              aria-hidden="true"
            />
            <span className="chat-worker-overview__summary">{summaryLabel}</span>
          </span>
          <span className="chat-worker-overview__trigger-right" aria-hidden="true">
            <span className="chat-worker-overview__badge">{entries.length}</span>
            <span className="chat-worker-overview__chevron">{open ? '▴' : '▾'}</span>
          </span>
        </button>
      </div>

      {overlayContent &&
        (isMobileSheet ? createPortal(overlayContent, document.body) : overlayContent)}
    </div>
  );
};
