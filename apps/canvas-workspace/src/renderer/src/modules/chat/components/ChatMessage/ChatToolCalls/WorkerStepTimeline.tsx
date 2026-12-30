import { useEffect, useRef, useState } from 'react';
import { SpinnerIcon } from '../../../../../components/icons';
import { Button } from '../../../../../components/ui';
import type { WorkerTimelineItem } from './workerCardSteps';

type DrawerTab = 'timeline' | 'prompt' | 'raw';

interface Props {
  id: string;
  zh: boolean;
  items: WorkerTimelineItem[];
  logText: string;
  promptPreview?: string;
  cwd?: string;
}

export const WORKER_CARD_CHEVRON = (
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

const STEP_CHECK_SVG = (
  <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path
      d="M2.5 6.3l2.2 2.2 4.8-5"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const renderStepBadge = (tone: WorkerTimelineItem['tone']) => {
  if (tone === 'active') {
    return (
      <span className="chat-worker-timeline__icon chat-worker-timeline__icon--active">
        <SpinnerIcon size={10} className="chat-tool-call-spinner" />
      </span>
    );
  }
  if (tone === 'error') {
    return (
      <span className="chat-worker-timeline__icon chat-worker-timeline__icon--error">!</span>
    );
  }
  if (tone === 'followup') {
    return (
      <span className="chat-worker-timeline__icon chat-worker-timeline__icon--followup">→</span>
    );
  }
  if (tone === 'note') {
    return (
      <span className="chat-worker-timeline__icon chat-worker-timeline__icon--note">·</span>
    );
  }
  return (
    <span className="chat-worker-timeline__icon chat-worker-timeline__icon--ok">
      {STEP_CHECK_SVG}
    </span>
  );
};

export const WorkerStepTimeline = ({
  id,
  zh,
  items,
  logText,
  promptPreview,
  cwd,
}: Props) => {
  const hasTimeline = items.length > 0;
  const hasPrompt = Boolean(promptPreview || cwd);
  const [tab, setTab] = useState<DrawerTab>(() => (hasTimeline ? 'timeline' : 'raw'));
  const [showCollapsedDone, setShowCollapsedDone] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const followScroll = useRef(true);

  const activeTab: DrawerTab =
    tab === 'prompt' && !hasPrompt
      ? hasTimeline
        ? 'timeline'
        : 'raw'
      : tab === 'timeline' && !hasTimeline && logText
        ? 'raw'
        : tab;

  // Fold leading completed steps when the timeline grows long (> 4 items),
  // keeping active, error, and recent steps immediately readable.
  let foldableCount = 0;
  if (items.length > 4) {
    const keepTail = 3;
    const maxFoldable = items.length - keepTail;
    while (foldableCount < maxFoldable && items[foldableCount]?.tone === 'ok') {
      foldableCount += 1;
    }
    if (foldableCount < 2) foldableCount = 0;
  }
  const hiddenDoneItems = foldableCount > 0 ? items.slice(0, foldableCount) : [];
  const visibleItems =
    foldableCount > 0 && !showCollapsedDone ? items.slice(foldableCount) : items;

  useEffect(() => {
    if (followScroll.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [items, logText, activeTab]);

  return (
    <div id={id} className="chat-worker-card__drawer">
      <div
        ref={scrollRef}
        className="chat-worker-card__drawer-body"
        onScroll={({ currentTarget }) => {
          const remaining =
            currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop;
          followScroll.current = remaining < 12;
        }}
      >
        {activeTab === 'timeline' && (
          items.length > 0 ? (
            <div className="chat-worker-timeline" aria-label={zh ? '执行时间线' : 'Execution timeline'}>
              {hiddenDoneItems.length > 0 && (
                <button
                  type="button"
                  className="chat-worker-timeline__fold"
                  aria-expanded={showCollapsedDone}
                  onClick={() => setShowCollapsedDone((current) => !current)}
                >
                  {renderStepBadge('ok')}
                  <span>
                    {showCollapsedDone
                      ? zh
                        ? '收起已完成步骤'
                        : 'Hide completed steps'
                      : zh
                        ? `${hiddenDoneItems.length} 个已完成步骤`
                        : `${hiddenDoneItems.length} completed steps`}
                  </span>
                </button>
              )}
              {visibleItems.map((item) => (
                <div
                  key={item.id}
                  className={`chat-worker-timeline__item chat-worker-timeline__item--${item.tone}`}
                >
                  {renderStepBadge(item.tone)}
                  <span className="chat-worker-timeline__label">{item.label}</span>
                  {item.detail && (
                    <span className="chat-worker-timeline__detail" title={item.detail}>
                      {item.detail}
                    </span>
                  )}
                  {item.durationLabel && (
                    <span className="chat-worker-timeline__dur">{item.durationLabel}</span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="chat-worker-card__empty">
              {zh ? '正在等待 Worker 输出…' : 'Waiting for worker output…'}
            </div>
          )
        )}

        {activeTab === 'prompt' && (
          <div className="chat-worker-card__prompt-panel">
            {cwd && (
              <div className="chat-worker-card__prompt-meta">
                <span>{zh ? '工作目录' : 'CWD'}:</span>
                <code>{cwd}</code>
              </div>
            )}
            {promptPreview && (
              <div className="chat-worker-card__prompt-text">{promptPreview}</div>
            )}
          </div>
        )}

        {activeTab === 'raw' && (
          <pre
            className="chat-worker-card__log"
            tabIndex={0}
            aria-label={zh ? '运行日志' : 'Worker log'}
          >
            {logText || (zh ? '正在等待 Worker 输出…' : 'Waiting for worker output…')}
          </pre>
        )}
      </div>

      <div className="chat-worker-card__tabs" data-worker-drawer-tabs="">
        <Button
          variant="secondary"
          size="xs"
          aria-pressed={activeTab === 'timeline'}
          className={`chat-worker-card__tab${activeTab === 'timeline' ? ' chat-worker-card__tab--active' : ''}`}
          onClick={() => {
            followScroll.current = true;
            setTab('timeline');
          }}
        >
          {zh ? `步骤 (${items.length})` : `Timeline (${items.length})`}
        </Button>
        {hasPrompt && (
          <Button
            variant="secondary"
            size="xs"
            aria-pressed={activeTab === 'prompt'}
            className={`chat-worker-card__tab${activeTab === 'prompt' ? ' chat-worker-card__tab--active' : ''}`}
            onClick={() => setTab('prompt')}
          >
            {zh ? '指令' : 'Prompt'}
          </Button>
        )}
        <Button
          variant="secondary"
          size="xs"
          aria-pressed={activeTab === 'raw'}
          className={`chat-worker-card__tab${activeTab === 'raw' ? ' chat-worker-card__tab--active' : ''}`}
          onClick={() => {
            followScroll.current = true;
            setTab('raw');
          }}
        >
          {zh ? '原始日志' : 'Raw log'}
        </Button>
      </div>
    </div>
  );
};
