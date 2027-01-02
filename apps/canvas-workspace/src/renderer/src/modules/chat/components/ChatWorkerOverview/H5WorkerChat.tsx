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
  afterStepSeq?: number;
}

interface Props {
  entry: WorkerOverviewEntry;
  sent: readonly LocalFollowUp[];
  zh: boolean;
}

type WorkerTurnBlock =
  | { kind: 'thinking'; id: string; text: string; isLatest: boolean }
  | { kind: 'assistant'; id: string; text: string }
  | { kind: 'tools'; id: string; steps: StructuredWorkerStep[] };

type WorkerTurn =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'agent'; id: string; blocks: WorkerTurnBlock[] };

function firstLinePreview(text: string, maxChars = 64): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean) ?? '';
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars).trimEnd()}…`;
}

function buildWorkerTurns(steps: readonly StructuredWorkerStep[]): WorkerTurn[] {
  const turns: WorkerTurn[] = [];
  const ensureAgentTurn = (id: string): Extract<WorkerTurn, { kind: 'agent' }> => {
    const last = turns.at(-1);
    if (last?.kind === 'agent') return last;
    const created: Extract<WorkerTurn, { kind: 'agent' }> = { kind: 'agent', id, blocks: [] };
    turns.push(created);
    return created;
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.speaker === 'user' && step.detail) {
      turns.push({ kind: 'user', id: step.id, text: step.detail });
      continue;
    }
    if (step.kind === 'thinking') {
      const text = step.detail?.trim() ?? '';
      if (!text) continue;
      ensureAgentTurn(step.id).blocks.push({
        kind: 'thinking',
        id: step.id,
        text,
        isLatest: i === steps.length - 1,
      });
      continue;
    }
    if ((step.speaker === 'assistant' || step.kind === 'text') && step.detail?.trim()) {
      const text = step.detail.trim();
      const agentTurn = ensureAgentTurn(step.id);
      const dupIndex = agentTurn.blocks.findIndex(
        (block) => block.kind === 'assistant' && block.text.trim() === text,
      );
      if (dupIndex !== -1) {
        if (dupIndex === agentTurn.blocks.length - 1) continue;
        agentTurn.blocks.splice(dupIndex, 1);
      }
      agentTurn.blocks.push({ kind: 'assistant', id: step.id, text: step.detail });
      continue;
    }
    const agentTurn = ensureAgentTurn(step.id);
    const prev = agentTurn.blocks.at(-1);
    if (prev?.kind === 'tools') {
      prev.steps.push(step);
    } else {
      agentTurn.blocks.push({ kind: 'tools', id: step.id, steps: [step] });
    }
  }
  return turns;
}

/** Never infer speakers by parsing terminal screen text. Only show supplied results and local receipts. */
export function H5WorkerChat({ entry, sent, zh }: Props) {
  const { t } = useI18n();
  const steps = entry.steps ?? [];
  const active =
    entry.state === 'running' || entry.state === 'starting' || entry.state === 'needs_attention';
  const previous = sent.at(-1);
  const turns = buildWorkerTurns(steps);
  const allBlocks = turns.flatMap((turn) => (turn.kind === 'agent' ? turn.blocks : []));
  const hasLiveNarrative = allBlocks.some(
    (block) => block.kind === 'assistant' || block.kind === 'thinking',
  );
  const hasLiveActivity = hasLiveNarrative || (active && allBlocks.length > 0);
  const lastAssistantText = [...allBlocks]
    .reverse()
    .find((block): block is Extract<WorkerTurnBlock, { kind: 'assistant' }> => block.kind === 'assistant')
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
  const phaseTone = active
    ? entry.state === 'needs_attention'
      ? 'attention'
      : 'active'
    : entry.error || entry.state === 'error'
      ? 'error'
      : 'done';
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
  const hasStandaloneFallback =
    Boolean(entry.error) ||
    Boolean(entry.deniedActions?.length) ||
    showStructuredFinalResult ||
    !hasLiveActivity;
  const hasPendingSent = !entry.interactive && sent.length > 0;
  const lastTurn = turns.at(-1);
  const lastTurnIsAgent = lastTurn?.kind === 'agent';
  const lastAgentTurnId = lastTurnIsAgent && !hasPendingSent ? lastTurn.id : undefined;
  const showTrailingProgress =
    turns.length > 0 &&
    (!lastTurnIsAgent || hasPendingSent) &&
    (active ||
      entry.state === 'stopped' ||
      entry.state === 'exited' ||
      Boolean(entry.error) ||
      Boolean(entry.deniedActions?.length) ||
      showStructuredFinalResult);

  const renderFallbackInline = () => (
    <>
      {entry.error && <div role="alert">{entry.error}</div>}
      {entry.deniedActions?.length ? (
        <p className="h5-worker-blocked">
          {zh ? '权限受限' : 'Blocked'} · {entry.deniedActions.join(', ')}
        </p>
      ) : null}
      {showStructuredFinalResult && entry.finalResult ? (
        <div className="h5-worker-prose">
          <MarkdownPreview content={entry.finalResult} />
        </div>
      ) : !hasLiveActivity && entry.mode === 'terminal' ? (
        <small className="h5-worker-empty-note">{t('chat.worker.progress.noReportedReply')}</small>
      ) : (
        !hasLiveActivity &&
        !entry.error && (
          <small className="h5-worker-empty-note">
            {entry.summaryLine || (zh ? '暂无新的回复' : 'No new reply available')}
          </small>
        )
      )}
    </>
  );

  return (
    <>
      {entry.promptPreview && <p className="h5-worker-prompt">{entry.promptPreview}</p>}
      {turns.length === 0 && (
        <div className="h5-worker-result">
          {speaker}
          <div className={`h5-worker-progress h5-worker-progress--${phaseTone}`} role="status">
            {active && <SpinnerIcon size={11} className="chat-spin h5-worker-progress__spinner" />}
            <span className="h5-worker-progress__phase">{phase}</span>
          </div>
          {renderFallbackInline()}
        </div>
      )}
      {turns.map((turn) => {
        if (turn.kind === 'user') {
          return (
            <div className="h5-worker-prompt" key={turn.id}>
              {turn.text}
            </div>
          );
        }
        const isLastAgentTurn = turn.id === lastAgentTurnId;
        return (
          <div className="h5-worker-result" key={turn.id}>
            {speaker}
            {isLastAgentTurn && (
              <div className={`h5-worker-progress h5-worker-progress--${phaseTone}`} role="status">
                {active && (
                  <SpinnerIcon size={11} className="chat-spin h5-worker-progress__spinner" />
                )}
                <span className="h5-worker-progress__phase">{phase}</span>
              </div>
            )}
            {turn.blocks.map((block, index) => {
              if (block.kind === 'thinking') {
                const isLiveThinking = active && isLastAgentTurn && block.isLatest;
                return (
                  <details className="h5-worker-thinking" key={block.id}>
                    <summary className="h5-worker-thinking__summary">
                      <span
                        className={`h5-worker-thinking__dot${isLiveThinking ? ' h5-worker-thinking__dot--live' : ''}`}
                        aria-hidden="true"
                      />
                      <span className="h5-worker-thinking__label">
                        {isLiveThinking
                          ? zh
                            ? '正在思考'
                            : 'Thinking'
                          : zh
                            ? '思考过程'
                            : 'Thought'}
                      </span>
                      <span className="h5-worker-thinking__preview">
                        {firstLinePreview(block.text)}
                      </span>
                      <span className="h5-worker-thinking__chev" aria-hidden="true">
                        ›
                      </span>
                    </summary>
                    <div className="h5-worker-thinking__body">{block.text}</div>
                  </details>
                );
              }
              if (block.kind === 'assistant') {
                return (
                  <div className="h5-worker-prose" key={block.id}>
                    <MarkdownPreview content={block.text} />
                  </div>
                );
              }
              const items = buildWorkerTimelineItems(block.steps, [], active, zh);
              if (items.length === 0) return null;
              const isLastBlock = isLastAgentTurn && index === turn.blocks.length - 1;
              const isAttentionGroup = entry.state === 'needs_attention' && isLastBlock;
              const isActiveGroup = items.some((item) => item.tone === 'active') || isAttentionGroup;
              if (isActiveGroup) {
                return (
                  <div
                    className={`h5-worker-steps h5-worker-steps--active${isAttentionGroup ? ' h5-worker-steps--attention' : ''}`}
                    key={block.id}
                  >
                    <WorkerDetailTimeline zh={zh} items={items} hideHeader />
                  </div>
                );
              }
              return (
                <details className="h5-worker-steps" key={block.id}>
                  <summary>{t('chat.worker.progress.tools', { count: items.length })}</summary>
                  <div className="h5-worker-steps__body">
                    <WorkerDetailTimeline zh={zh} items={items} hideHeader />
                  </div>
                </details>
              );
            })}
            {isLastAgentTurn && hasStandaloneFallback && renderFallbackInline()}
          </div>
        );
      })}
      {!entry.interactive &&
        sent.map((message, index) => (
          <div key={index}>
            {message.previousResult && (
              <div className="h5-worker-result">
                {speaker}
                <div className="h5-worker-prose">
                  <MarkdownPreview content={message.previousResult} />
                </div>
              </div>
            )}
            <div className="h5-worker-prompt">
              {message.text}
              <small>{zh ? '本机追问 · 主机已接收' : 'Local follow-up · received by host'}</small>
            </div>
          </div>
        ))}
      {showTrailingProgress && (
        <div className="h5-worker-result">
          {speaker}
          <div className={`h5-worker-progress h5-worker-progress--${phaseTone}`} role="status">
            {active && <SpinnerIcon size={11} className="chat-spin h5-worker-progress__spinner" />}
            <span className="h5-worker-progress__phase">{phase}</span>
          </div>
          {hasStandaloneFallback && renderFallbackInline()}
        </div>
      )}
    </>
  );
}
