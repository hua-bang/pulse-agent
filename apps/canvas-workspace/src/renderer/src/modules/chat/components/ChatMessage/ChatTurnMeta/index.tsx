import './index.css';
import { ArrowClockwise, StopCircle, WarningCircle } from '@phosphor-icons/react';
import { useContext } from 'react';
import type { AgentChatMessage, AgentTurnContextSnapshot } from '../../../../../types';
import { useI18n } from '../../../../../i18n';
import { Button } from '../../../../../components/ui';
import { ChatTurnBusyContext } from '../../ChatMessages/ChatActivityStatus';

interface ChatTurnOutcomeProps {
  status?: AgentChatMessage['turnStatus'];
  errorDetails?: string;
  failureKind?: AgentChatMessage['failureKind'];
  retryable?: boolean;
  onRetry?: () => void;
}

export const ChatTurnOutcome = ({
  status,
  errorDetails,
  failureKind,
  retryable,
  onRetry,
}: ChatTurnOutcomeProps) => {
  const { t } = useI18n();
  const turnBusy = useContext(ChatTurnBusyContext);
  if (!status) return null;

  const retryAction = turnBusy ? undefined : onRetry;
  const stopped = status === 'stopped';
  const statusLabel = stopped
    ? t('chat.turn.stopped')
    : failureKind === 'interrupted' ? t('chat.turn.interrupted') : t('chat.turn.failed');
  const failureDescription = failureKind
    ? t(`chat.turn.failure.${failureKind}`)
    : undefined;

  return (
    <div
      className={`chat-turn-outcome chat-turn-outcome--${status}`}
      role="group"
      aria-label={statusLabel}
    >
      <span className="chat-turn-outcome__icon" aria-hidden="true">
        {stopped ? <StopCircle size={16} weight="fill" /> : <WarningCircle size={16} weight="fill" />}
      </span>
      <div className="chat-turn-outcome__body">
        <div className="chat-turn-outcome__row">
          <div className="chat-turn-outcome__copy">
            <span className="chat-turn-outcome__status">{statusLabel}</span>
            {!stopped && failureDescription && (
              <p className="chat-turn-outcome__description">{failureDescription}</p>
            )}
          </div>
          {retryable && retryAction && (
            <Button
              variant="secondary"
              size="xs"
              className="chat-turn-outcome__action"
              onClick={retryAction}
              title={stopped ? t('chat.turn.regenerateHint') : undefined}
            >
              <ArrowClockwise size={12} />
              {stopped ? t('chat.turn.regenerate') : t('chat.turn.tryAgain')}
            </Button>
          )}
        </div>
        {!stopped && errorDetails && (
          <details className="chat-turn-error-details">
            <summary>{t('chat.turn.technicalDetails')}</summary>
            <pre>{errorDetails}</pre>
          </details>
        )}
      </div>
    </div>
  );
};

const ContextReferences = ({
  label,
  values,
}: {
  label: string;
  values: string[];
}) => {
  if (values.length === 0) return null;
  return (
    <div className="chat-turn-context__references">
      <span className="chat-turn-context__reference-label">{label}</span>
      <span className="chat-turn-context__chips">
        {values.map((value, index) => (
          <span key={`${value}-${index}`} className="chat-turn-context__chip">{value}</span>
        ))}
      </span>
    </div>
  );
};

// Scope / model / execution are deliberately NOT shown here: all three restate
// what the composer already displays for the live turn, so every user message
// carried a row of redundant labels. Only the references — which the composer
// clears after sending and nothing else records — survive on the turn.
//
// Not currently rendered: ChatMessage.tsx no longer calls this — the row saw
// little user attention, so it's hidden for now without removing the logic.
/** @keep Hidden on purpose; see the note above. */
export const ChatTurnContext = ({
  snapshot,
}: {
  snapshot: AgentTurnContextSnapshot;
}) => {
  const { t } = useI18n();
  const references = [
    { key: 'nodes', label: t('chat.turn.nodes'), values: (snapshot.selectedNodes ?? []).map(node => node.title) },
    { key: 'tags', label: t('chat.turn.tags'), values: (snapshot.tags ?? []).map(tag => `#${tag.name}`) },
    { key: 'canvases', label: t('chat.turn.canvases'), values: (snapshot.canvases ?? []).map(canvas => canvas.name) },
    { key: 'elements', label: t('chat.turn.elements'), values: (snapshot.domSelections ?? []).map(selection => selection.label) },
    { key: 'tabs', label: t('chat.turn.tabs'), values: (snapshot.tabs ?? []).map(tab => tab.title) },
  ].filter(entry => entry.values.length > 0);

  if (references.length === 0) return null;

  return (
    <div
      className="chat-turn-context"
      role="group"
      aria-label={t('chat.turn.context')}
    >
      {references.map(entry => (
        <ContextReferences key={entry.key} label={entry.label} values={entry.values} />
      ))}
    </div>
  );
};

