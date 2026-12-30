import type { StructuredWorkerStep } from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import { AgentIcon } from '../../../coding-agent/icon';
import { SpinnerIcon } from '../../../../components/icons';
import { MarkdownPreview } from '../ChatMessage/MarkdownContent/MarkdownPreview';
import { buildWorkerTimelineItems } from '../ChatMessage/ChatToolCalls/workerCardSteps';
import type { WorkerOverviewEntry } from './context';
import { WorkerDetailTimeline } from './WorkerDetailTimeline';
import { useI18n } from '../../../../i18n';

export interface LocalFollowUp {
  text: string;
  previousResult?: string;
  afterStep?: string;
}

interface Props {
  entry: WorkerOverviewEntry;
  sent: readonly LocalFollowUp[];
  zh: boolean;
}

type WorkerChatBlock =
  | { kind: 'thinking'; id: string; text: string; isLatest: boolean }
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; id: string; text: string }
  | { kind: 'tools'; id: string; steps: StructuredWorkerStep[] };

function firstLinePreview(text: string, maxChars = 72): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean) ?? '';
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars).trimEnd()}…`;
}

function buildInterleavedBlocks(steps: readonly StructuredWorkerStep[]): WorkerChatBlock[] {
  const blocks: WorkerChatBlock[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.kind === 'thinking') {
      const text = step.detail?.trim() ?? '';
      if (!text) continue;
      blocks.push({
        kind: 'thinking',
        id: step.id,
        text,
        isLatest: i === steps.length - 1,
      });
      continue;
    }
    if (step.speaker === 'user' && step.detail) {
      blocks.push({ kind: 'user', id: step.id, text: step.detail });
      continue;
    }
    if ((step.speaker === 'assistant' || step.kind === 'text') && step.detail?.trim()) {
      const text = step.detail.trim();
      const prev = blocks.at(-1);
      if (prev?.kind === 'assistant' && prev.text.trim() === text) {
        continue;
      }
      blocks.push({ kind: 'assistant', id: step.id, text: step.detail });
      continue;
    }
    const prev = blocks.at(-1);
    if (prev?.kind === 'tools') {
      prev.steps.push(step);
    } else {
      blocks.push({ kind: 'tools', id: step.id, steps: [step] });
    }
  }
  return blocks;
}

/** Never infer speakers by parsing terminal screen text. Only show supplied results and local receipts. */
export function H5WorkerChat({ entry, sent, zh }: Props) {
  const { t } = useI18n();
  const steps = entry.steps ?? [];
  const active =
    entry.state === 'running' || entry.state === 'starting' || entry.state === 'needs_attention';
  const previous = sent.at(-1);
  const blocks = buildInterleavedBlocks(steps);
  const totalToolItems = buildWorkerTimelineItems(
    steps.filter((step) => !step.speaker && step.kind !== 'thinking' && step.kind !== 'text'),
    [],
    active,
    zh,
  );
  const hasAssistant = blocks.some((block) => block.kind === 'assistant');
  const hasLiveNarrative = blocks.some(
    (block) => block.kind === 'assistant' || block.kind === 'thinking',
  );
  const lastAssistantText = [...blocks]
    .reverse()
    .find((block): block is Extract<WorkerChatBlock, { kind: 'assistant' }> => block.kind === 'assistant')
    ?.text.trim();
  const phase =
    entry.error || entry.state === 'error'
      ? t('chat.worker.progress.failed')
      : entry.state === 'starting'
        ? t('chat.worker.progress.starting')
        : entry.state === 'running' || entry.state === 'needs_attention'
          ? entry.state === 'needs_attention'
            ? t('chat.worker.progress.needsAttention')
            : t('chat.worker.progress.running')
          : entry.state === 'completed' || entry.state === 'idle'
            ? t('chat.worker.progress.completed')
            : entry.state === 'stopped'
              ? t('chat.worker.progress.stopped')
              : entry.state === 'exited'
                ? t('chat.worker.progress.exited')
                : t('chat.worker.progress.unknown');
  const phaseTone = active ? 'active' : entry.error || entry.state === 'error' ? 'error' : 'done';
  const speaker = (
    <strong className="h5-worker-speaker" aria-label={entry.agentLabel}>
      <AgentIcon id={entry.agentType} size={18} />
    </strong>
  );
  const showStructuredFinalResult =
    !entry.interactive &&
    Boolean(entry.finalResult) &&
    entry.finalResult?.trim() !== lastAssistantText &&
    (!previous ||
      previous.previousResult !== entry.finalResult ||
      previous.afterStep !== steps.at(-1)?.id);
  const showFallbackSection =
    Boolean(entry.error) ||
    Boolean(entry.deniedActions?.length) ||
    showStructuredFinalResult ||
    !hasLiveNarrative;

  return (
    <>
      {entry.promptPreview && <p className="h5-worker-prompt">{entry.promptPreview}</p>}
      <div className={`h5-worker-progress h5-worker-progress--${phaseTone}`} role="status">
        {active && <SpinnerIcon size={12} className="chat-spin h5-worker-progress__spinner" />}
        <span className="h5-worker-progress__phase">{phase}</span>
        {totalToolItems.length > 0 && (
          <span className="h5-worker-progress__count">
            {t('chat.worker.progress.steps', { count: totalToolItems.length })}
          </span>
        )}
      </div>
      {blocks.map((block, index) => {
        if (block.kind === 'thinking') {
          const isLiveThinking = active && block.isLatest;
          return (
            <details className="h5-worker-thinking" key={block.id}>
              <summary className="h5-worker-thinking__summary">
                {isLiveThinking ? (
                  <SpinnerIcon size={11} className="chat-spin h5-worker-thinking__spinner" />
                ) : (
                  <span className="h5-worker-thinking__glyph" aria-hidden="true">
                    ✦
                  </span>
                )}
                <span className="h5-worker-thinking__label">
                  {isLiveThinking
                    ? zh
                      ? '正在思考'
                      : 'Thinking'
                    : zh
                      ? '思考过程'
                      : 'Thought'}
                </span>
                <span className="h5-worker-thinking__preview">{firstLinePreview(block.text)}</span>
              </summary>
              <div className="h5-worker-thinking__body">{block.text}</div>
            </details>
          );
        }
        if (block.kind === 'user') {
          return (
            <div className="h5-worker-prompt" key={block.id}>
              {block.text}
            </div>
          );
        }
        if (block.kind === 'assistant') {
          return (
            <div className="h5-worker-result" key={block.id}>
              {speaker}
              <MarkdownPreview content={block.text} />
            </div>
          );
        }
        const items = buildWorkerTimelineItems(block.steps, [], active, zh);
        if (items.length === 0) return null;
        const isLastBlock = index === blocks.length - 1;
        const isActiveGroup =
          items.some((item) => item.tone === 'active') ||
          (entry.state === 'needs_attention' && isLastBlock);
        if (isActiveGroup) {
          return (
            <div
              className={`h5-worker-steps h5-worker-steps--active${entry.state === 'needs_attention' && isLastBlock ? ' h5-worker-steps--attention' : ''}`}
              key={block.id}
            >
              <WorkerDetailTimeline zh={zh} items={items} />
            </div>
          );
        }
        return (
          <details className="h5-worker-steps" key={block.id}>
            <summary>{t('chat.worker.progress.tools', { count: items.length })}</summary>
            <WorkerDetailTimeline zh={zh} items={items} />
          </details>
        );
      })}
      {!entry.interactive &&
        sent.map((message, index) => (
          <div key={index}>
            {message.previousResult && (
              <div className="h5-worker-result">
                {speaker}
                <MarkdownPreview content={message.previousResult} />
              </div>
            )}
            <div className="h5-worker-prompt">
              {message.text}
              <small>{zh ? '本机追问 · 主机已接收' : 'Local follow-up · received by host'}</small>
            </div>
          </div>
        ))}
      {showFallbackSection && (
        <div className="h5-worker-result">
          {(!hasAssistant || entry.error) && speaker}
          {entry.error && <div role="alert">{entry.error}</div>}
          {entry.deniedActions?.length ? (
            <p>
              {zh ? '权限受限' : 'Blocked'} · {entry.deniedActions.join(', ')}
            </p>
          ) : null}
          {showStructuredFinalResult && entry.finalResult ? (
            <MarkdownPreview content={entry.finalResult} />
          ) : !hasLiveNarrative && entry.mode === 'terminal' ? (
            <small>{t('chat.worker.progress.noReportedReply')}</small>
          ) : (
            !hasLiveNarrative &&
            !entry.error && (
              <small>{entry.summaryLine || (zh ? '暂无新的回复' : 'No new reply available')}</small>
            )
          )}
        </div>
      )}
    </>
  );
}
