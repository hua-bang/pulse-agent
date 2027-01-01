import type { RemoteVpsChatRoomQueuedItem } from '../../../../../../shared/api/remote-vps';
import { Button } from '../../../../components/ui/Button';
import { useI18n } from '../../../../i18n';
import './PeerStreamBridge.css';

interface Props {
  active: boolean;
  typingPeers: readonly string[];
  queue?: readonly RemoteVpsChatRoomQueuedItem[];
  onCancelQueued?: (itemId: string) => void;
}

export const SharedChatRoomBar = ({ active, typingPeers, queue = [], onCancelQueued }: Props) => {
  const { t } = useI18n();
  if (!active || (typingPeers.length === 0 && queue.length === 0)) return null;
  return (
    <div className="chat-room-bar">
      {queue.length > 0 && (
        <div className="chat-room-bar__queue" role="status" aria-live="polite">
          <div className="chat-room-bar__queue-header">
            <span className="chat-room-bar__queue-label">
              {t('chatRoom.queuedLabel', { count: queue.length })}
            </span>
          </div>
          {queue.map((item) => (
            <div key={item.id} className="chat-room-bar__queue-item" title={item.message}>
              <div className="chat-room-bar__queue-body">
                {!item.self && item.senderName && (
                  <span className="chat-room-bar__queue-sender">{item.senderName}</span>
                )}
                <span className="chat-room-bar__queue-text">{item.message}</span>
              </div>
              {item.self && onCancelQueued && (
                <Button
                  size="xs"
                  variant="secondary"
                  className="chat-room-bar__queue-cancel"
                  onClick={() => onCancelQueued(item.id)}
                >
                  {t('chatRoom.cancelQueued')}
                </Button>
              )}
            </div>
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
