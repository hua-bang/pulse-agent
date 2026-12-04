import type { RemoteVpsChatRoomQueuedItem } from '../../../../../../shared/api/remote-vps';
import { useI18n } from '../../../../i18n';
import './PeerStreamBridge.css';

interface Props {
  active: boolean;
  typingPeers: readonly string[];
  queue?: readonly RemoteVpsChatRoomQueuedItem[];
  onCancelQueued?: (itemId: string) => void;
  noteOnly: boolean;
  onToggleNoteOnly: () => void;
}

/**
 * Compact strip rendered directly above the composer on shared VPS workspaces
 * when teammates are typing or messages are queued behind an active turn.
 */
export const SharedChatRoomBar = ({
  active,
  typingPeers,
  queue = [],
  onCancelQueued,
}: Props) => {
  const { t } = useI18n();
  if (!active || (typingPeers.length === 0 && queue.length === 0)) return null;

  return (
    <div className="chat-room-bar">
      {queue.length > 0 && (
        <div className="chat-room-bar__queue" role="status" aria-live="polite">
          <span className="chat-room-bar__queue-label">
            {t('chatRoom.queuedLabel', { count: queue.length })}
          </span>
          {queue.map((item) => (
            <span key={item.id} className="chat-room-bar__queue-item" title={item.message}>
              <span className="chat-room-bar__queue-text">
                {item.senderName ? `${item.senderName}: ` : ''}{item.message}
              </span>
              {item.self && onCancelQueued && (
                <button
                  type="button"
                  className="chat-room-bar__queue-cancel"
                  onClick={() => onCancelQueued(item.id)}
                >
                  {t('chatRoom.cancelQueued')}
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {typingPeers.length > 0 && (
        <span className="chat-room-bar__typing" role="status" aria-live="polite">
          <span className="chat-room-bar__typing-dot" aria-hidden="true" />
          <span>{t('chatRoom.typing', { names: typingPeers.join(', ') })}</span>
        </span>
      )}
    </div>
  );
};
