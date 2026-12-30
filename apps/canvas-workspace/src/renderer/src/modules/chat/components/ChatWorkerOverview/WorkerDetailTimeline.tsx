import { SpinnerIcon } from '../../../../components/icons';
import type { WorkerTimelineItem } from '../ChatMessage/ChatToolCalls/workerCardSteps';

interface Props {
  zh: boolean;
  items: WorkerTimelineItem[];
  hideHeader?: boolean;
}

function StepToneIcon({ tone }: { tone: WorkerTimelineItem['tone'] }) {
  if (tone === 'active') return <SpinnerIcon size={10} className="chat-spin" />;
  if (tone === 'error') {
    return (
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path
          d="M6 3v3.5M6 8.8v.2"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (tone === 'followup') {
    return (
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path
          d="M4.5 3.5L2 6l2.5 2.5M2.5 6H7a2.5 2.5 0 012.5 2.5V9"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
      <path
        d="M2.5 6.2L5 8.5L9.5 3.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export const WorkerDetailTimeline = ({ zh, items, hideHeader = false }: Props) => (
  <div className="chat-worker-detail__section">
    {!hideHeader && (
      <div className="chat-worker-detail__section-label">
        {zh ? `执行时间线 (${items.length})` : `Timeline (${items.length})`}
      </div>
    )}
    <div className="chat-worker-detail__timeline">
      {items.map((item) => (
        <div
          key={item.id}
          className={`chat-worker-detail__event chat-worker-detail__event--${item.tone}`}
        >
          <span
            className={`chat-worker-detail__event-icon chat-worker-detail__event-icon--${item.tone}`}
            aria-hidden="true"
          >
            <StepToneIcon tone={item.tone} />
          </span>
          <div className="chat-worker-detail__event-content">
            <div className="chat-worker-detail__event-row">
              <span className="chat-worker-detail__event-text">{item.label}</span>
              {item.durationLabel && (
                <span className="chat-worker-detail__event-dur">{item.durationLabel}</span>
              )}
            </div>
            {item.detail && (
              <span className="chat-worker-detail__event-detail">{item.detail}</span>
            )}
          </div>
        </div>
      ))}
    </div>
  </div>
);
