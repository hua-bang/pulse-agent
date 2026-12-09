import { useI18n } from '../../../../i18n';
import { ListLinesIcon, SteerIcon, TrashIcon } from '../../../../components/icons';
import { Button } from '../../../../components/ui';
import type { QueuedInput } from '../../runtime/useChatRunQueue';
import { SessionTitle } from '../SessionTitle';

interface Props {
  inputs: QueuedInput[];
  steeringInputId?: number;
  onSteer: (id: number) => Promise<boolean>;
  onRemove: (id: number) => void;
  onEdit?: (id: number) => void;
  onReorder?: (id: number, direction: 'up' | 'down') => void;
}

export const ChatRunQueue = ({
  inputs,
  steeringInputId,
  onSteer,
  onRemove,
  onEdit,
  onReorder,
}: Props) => {
  const { t, language } = useI18n();
  if (inputs.length === 0) return null;

  return (
    <div className="chat-run-queue" aria-label={t('chat.queue.pending')}>
      {inputs.map((input, index) => (
        <div className="chat-run-queue-row" key={input.id}>
          <span className="chat-run-queue-icon" aria-hidden="true"><ListLinesIcon size={13} /></span>
          <span className="chat-run-queue-text"><SessionTitle value={input.text} /></span>
          <div className="chat-run-queue-actions">
            {onReorder && inputs.length > 1 && (
              <>
                <Button
                  variant="icon"
                  size="sm"
                  disabled={steeringInputId !== undefined || index === 0}
                  onClick={() => onReorder(input.id, 'up')}
                  aria-label={language === 'zh' ? '上移排队消息' : 'Move queued message up'}
                  title={language === 'zh' ? '上移' : 'Move up'}
                >
                  ↑
                </Button>
                <Button
                  variant="icon"
                  size="sm"
                  disabled={steeringInputId !== undefined || index === inputs.length - 1}
                  onClick={() => onReorder(input.id, 'down')}
                  aria-label={language === 'zh' ? '下移排队消息' : 'Move queued message down'}
                  title={language === 'zh' ? '下移' : 'Move down'}
                >
                  ↓
                </Button>
              </>
            )}
            {onEdit && (
              <Button
                variant="secondary"
                size="xs"
                disabled={steeringInputId !== undefined}
                onClick={() => onEdit(input.id)}
                aria-label={language === 'zh' ? '编辑排队消息' : 'Edit queued message'}
                title={language === 'zh' ? '编辑' : 'Edit'}
              >
                {language === 'zh' ? '编辑' : 'Edit'}
              </Button>
            )}
            <Button
              variant="secondary"
              size="xs"
              className="chat-run-queue-steer"
              disabled={steeringInputId !== undefined}
              onClick={() => void onSteer(input.id)}
              aria-label={t('chat.queue.steerAria')}
              title={t('chat.queue.steerAria')}
            >
              <SteerIcon size={13} />
              {t('chat.steer')}
            </Button>
            <Button
              variant="icon"
              size="sm"
              disabled={steeringInputId !== undefined}
              onClick={() => onRemove(input.id)}
              aria-label={t('chat.queue.removeAria')}
              title={t('chat.queue.removeAria')}
            >
              <TrashIcon size={13} />
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
};
