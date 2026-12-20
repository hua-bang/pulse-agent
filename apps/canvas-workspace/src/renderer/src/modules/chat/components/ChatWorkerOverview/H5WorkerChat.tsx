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

/** Never infer speakers by parsing terminal screen text. Only show supplied results and local receipts. */
export function H5WorkerChat({ entry, sent, zh }: Props) {
  const { t } = useI18n();
  const steps = entry.steps ?? [];
  const active =
    entry.state === 'running' || entry.state === 'starting' || entry.state === 'needs_attention';
  const previous = sent.at(-1);
  const hasAssistant = steps.some(step => step.speaker === 'assistant');
  const messages = steps.filter((step) => step.speaker && step.detail);
  const items = buildWorkerTimelineItems(
    steps.filter((step) => !step.speaker),
    [],
    active,
    zh,
  );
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

  return (
    <>
      {entry.promptPreview && <p className="h5-worker-prompt">{entry.promptPreview}</p>}
      <div className={`h5-worker-progress h5-worker-progress--${phaseTone}`} role="status">
        {active && <SpinnerIcon size={12} className="chat-spin h5-worker-progress__spinner" />}
        <span className="h5-worker-progress__phase">{phase}</span>
        {items.length > 0 && (
          <span className="h5-worker-progress__count">
            {t('chat.worker.progress.steps', { count: items.length })}
          </span>
        )}
      </div>
      {items.length > 0 && (
        <details className="h5-worker-steps">
          <summary>{t('chat.worker.progress.tools', { count: items.length })}</summary>
          <WorkerDetailTimeline zh={zh} items={items} />
        </details>
      )}
      {messages.map((message) =>
        message.speaker === 'user' ? (
          <div className="h5-worker-prompt" key={message.id}>
            {message.detail}
          </div>
        ) : (
          <div className="h5-worker-result" key={message.id}>
            {speaker}
            <MarkdownPreview content={message.detail ?? ''} />
          </div>
        ),
      )}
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
      {(!hasAssistant || entry.error || !entry.interactive) && (
        <div className="h5-worker-result">
          {(!hasAssistant || entry.error) && speaker}
          {entry.error && <div role="alert">{entry.error}</div>}
          {entry.deniedActions?.length ? (
            <p>
              {zh ? '权限受限' : 'Blocked'} · {entry.deniedActions.join(', ')}
            </p>
          ) : null}
          {!entry.interactive &&
          entry.finalResult &&
          (!previous ||
            previous.previousResult !== entry.finalResult ||
            previous.afterStep !== steps.at(-1)?.id) ? (
            <MarkdownPreview content={entry.finalResult} />
          ) : entry.mode === 'terminal' ? (
            <small>{t('chat.worker.progress.noReportedReply')}</small>
          ) : (
            !entry.error && (
              <small>{entry.summaryLine || (zh ? '暂无新的回复' : 'No new reply available')}</small>
            )
          )}
        </div>
      )}
    </>
  );
}
