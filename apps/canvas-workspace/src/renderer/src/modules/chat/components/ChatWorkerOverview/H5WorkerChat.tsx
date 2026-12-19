import { AgentIcon } from '../../../coding-agent/icon';
import { MarkdownPreview } from '../ChatMessage/MarkdownContent/MarkdownPreview';
import { buildWorkerTimelineItems } from '../ChatMessage/ChatToolCalls/workerCardSteps';
import type { WorkerOverviewEntry } from './context';
import { WorkerDetailTimeline } from './WorkerDetailTimeline';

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
  const steps = entry.steps ?? [];
  const active = entry.state === 'running' || entry.state === 'starting';
  const previous = sent.at(-1);
  const hasAssistant = steps.some(step => step.speaker === 'assistant');
  const messages = steps.filter((step) => step.speaker && step.detail);
  const items = buildWorkerTimelineItems(
    steps.filter((step) => !step.speaker),
    [],
    active,
    zh,
  );
  const speaker = (
    <strong className="h5-worker-speaker" aria-label={entry.agentLabel}>
      <AgentIcon id={entry.agentType} size={18} />
    </strong>
  );

  return (
    <>
      {entry.promptPreview && <p className="h5-worker-prompt">{entry.promptPreview}</p>}
      {items.length > 0 && (
        <details className="h5-worker-steps">
          <summary>
            {zh ? '执行步骤' : 'Steps'} · {items.length}
          </summary>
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
            <small>
              {zh
                ? '暂未收到可显示的回复，可到终端查看实时输出。'
                : 'Only reported messages appear here. See Terminal for live output.'}
            </small>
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
