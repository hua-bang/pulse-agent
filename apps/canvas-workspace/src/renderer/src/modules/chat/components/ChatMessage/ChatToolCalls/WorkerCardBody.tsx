import { useMemo, useState } from 'react';
import { Button } from '../../../../../components/ui';
import type { WorkerOverviewState } from '../../ChatWorkerOverview/context';
import { WORKER_TERMINAL_STATES } from '../../ChatWorkerOverview/workerStatusFormat';
import { MarkdownPreview } from '../MarkdownContent/MarkdownPreview';
import {
  extractCompactResultPreview,
  type WorkerTimelineItem,
} from './workerCardSteps';

interface Props {
  zh: boolean;
  liveState: WorkerOverviewState;
  canInteract: boolean;
  isMobileViewport: boolean;
  previewOpen: boolean;
  isLiveTerminal: boolean;
  isResumable: boolean;
  composerOpen: boolean;
  confirmTakeover: boolean;
  sending: boolean;
  failure?: string;
  finalResult?: string;
  fallbackProgressLine?: string;
  latestStep?: WorkerTimelineItem;
  stepCount?: number;
  deniedActions?: string[];
  logText: string;
  onOpenComposer: () => void;
  onSendInput: (text: string, submit: boolean) => Promise<void>;
  onCancelTakeover: () => void;
  onConfirmTakeover: () => void;
}

export const WorkerCardBody = ({
  zh,
  liveState,
  canInteract,
  isMobileViewport,
  previewOpen,
  isLiveTerminal,
  isResumable,
  composerOpen,
  confirmTakeover,
  sending,
  failure,
  finalResult,
  fallbackProgressLine,
  latestStep,
  stepCount,
  deniedActions,
  logText,
  onOpenComposer,
  onSendInput,
  onCancelTakeover,
  onConfirmTakeover,
}: Props) => {
  const [resultExpanded, setResultExpanded] = useState(false);
  const [copiedResult, setCopiedResult] = useState(false);

  const compactResult = useMemo(
    () => extractCompactResultPreview(finalResult ?? ''),
    [finalResult],
  );

  const showResult =
    (liveState === 'completed' || liveState === 'exited') && Boolean(finalResult);
  const showResumeNotice =
    !previewOpen &&
    (liveState === 'exited' || liveState === 'stopped') &&
    isResumable &&
    !composerOpen;

  const handleCopyResult = () => {
    const text = finalResult || logText;
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedResult(true);
      window.setTimeout(() => setCopiedResult(false), 1600);
    });
  };

  return (
    <>
      {!failure &&
        liveState !== 'needs_attention' &&
        !WORKER_TERMINAL_STATES.has(liveState) &&
        !previewOpen &&
        latestStep && (
        <div
          className="chat-worker-card__live-strip"
          aria-label={zh ? '实时运行过程' : 'Live worker progress'}
        >
          <span
            className={`chat-worker-card__step-dot chat-worker-card__step-dot--${
              latestStep.tone === 'error' ? 'error' : liveState === 'running' ? 'active' : 'ok'
            }`}
            aria-hidden="true"
          />
          <span className="chat-worker-card__step-verb">{latestStep.label}</span>
          {latestStep.detail && (
            <span className="chat-worker-card__step-detail" title={latestStep.detail}>
              {latestStep.detail}
            </span>
          )}
          {(stepCount ?? 0) > 0 && (
            <span className="chat-worker-card__step-count">
              {zh ? `第 ${stepCount} 步` : `Step ${stepCount}`}
            </span>
          )}
        </div>
      )}

      {failure && <div className="chat-worker-card__failure">{failure}</div>}

      {liveState === 'completed' && !finalResult && fallbackProgressLine && (
        <div className="chat-worker-card__result-box">
          <span className="chat-worker-card__result-text">{fallbackProgressLine}</span>
        </div>
      )}

      {showResult && finalResult && (
        <div className="chat-worker-card__result-box">
          {resultExpanded ? (
            <>
              <div className="chat-worker-card__result-full">
                <MarkdownPreview content={finalResult} />
              </div>
              <div className="chat-worker-card__result-bar">
                <Button
                  variant="secondary"
                  size="xs"
                  className="chat-worker-card__inline-link"
                  onClick={() => setResultExpanded(false)}
                >
                  {zh ? '收起结论' : 'Collapse'}
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  className="chat-worker-card__inline-link"
                  onClick={handleCopyResult}
                >
                  {copiedResult ? (zh ? '已复制' : 'Copied') : zh ? '复制' : 'Copy'}
                </Button>
              </div>
            </>
          ) : (
            <div className="chat-worker-card__result-compact">
              <span className="chat-worker-card__result-text">{compactResult.preview}</span>
              {compactResult.truncated && (
                <Button
                  variant="secondary"
                  size="xs"
                  className="chat-worker-card__inline-link"
                  onClick={() => setResultExpanded(true)}
                >
                  {zh ? '展开' : 'More'}
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {showResumeNotice && (
        <div className="chat-worker-card__resume-bar">
          <span className="chat-worker-card__resume-text">
            {zh
              ? '会话上下文已保留，可无损继续未完任务'
              : 'Session context preserved · ready to resume'}
          </span>
          <Button
            variant="secondary"
            size="xs"
            className="chat-worker-card__inline-link"
            onClick={onOpenComposer}
          >
            {zh ? '继续执行 →' : 'Resume →'}
          </Button>
        </div>
      )}

      {liveState === 'needs_attention' && canInteract && (
        <div className="chat-worker-card__attention">
          <span className="chat-worker-card__attention-label">
            {deniedActions && deniedActions.length > 0
              ? zh
                ? `权限策略已拦截：${deniedActions.slice(0, 2).join(', ')}`
                : `Blocked by permission policy: ${deniedActions.slice(0, 2).join(', ')}`
              : zh
                ? 'Worker 正在等待确认：'
                : 'Worker is waiting for confirmation:'}
          </span>
          <div className="chat-worker-card__attention-actions">
            {isLiveTerminal ? (
              <>
                <Button
                  variant="primary"
                  size="xs"
                  disabled={sending}
                  onClick={() => void onSendInput('y', true)}
                >
                  {zh ? '允许 (y)' : 'Allow (y)'}
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={sending}
                  onClick={() => void onSendInput('n', true)}
                >
                  {zh ? '拒绝 (n)' : 'Deny (n)'}
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={sending}
                  onClick={() => void onSendInput('\r', false)}
                >
                  Enter
                </Button>
              </>
            ) : (
              <Button variant="primary" size="xs" onClick={onConfirmTakeover}>
                {zh ? '切入终端处理' : 'Open terminal'}
              </Button>
            )}
          </div>
        </div>
      )}

      {confirmTakeover && !isMobileViewport && (
        <div className="chat-worker-card__takeover-confirm">
          <span className="chat-worker-card__takeover-text">
            {zh
              ? '接管终端会暂停当前结构化流，并在右侧终端续接此会话。'
              : 'Taking over pauses the structured stream and resumes in an interactive terminal.'}
          </span>
          <div className="chat-worker-card__takeover-actions">
            <Button variant="secondary" size="xs" onClick={onCancelTakeover}>
              {zh ? '取消' : 'Cancel'}
            </Button>
            <Button variant="primary" size="xs" onClick={onConfirmTakeover}>
              {zh ? '确认接管' : 'Take over'}
            </Button>
          </div>
        </div>
      )}
    </>
  );
};
