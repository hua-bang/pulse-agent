import { memo, useState } from 'react';
import { useI18n } from '../../../../i18n';
import { TrashIcon } from '../../../../components/icons';
import { Button, TextField } from '../../../../components/ui';
import type { QueuedInput } from '../../runtime/useChatRunQueue';

interface Props {
  inputs: QueuedInput[];
  steeringInputId?: number;
  onSteer: (id: number) => Promise<boolean>;
  onRemove: (id: number) => void;
  onEdit?: (id: number) => void;
  onReorder?: (id: number, direction: 'up' | 'down') => void;
  disabled?: boolean;
}

function QueueRow({
  input, index, inputs, steeringInputId, onSteer, onRemove, onEdit, onReorder, disabled,
}: Props & { input: QueuedInput; index: number }) {
  const { t } = useI18n();
  const [edit, setEdit] = useState<string>();
  const [checked, setChecked] = useState(false);
  const status = input.status ?? 'pending';
  const pending = status === 'pending' || status === 'blocked';
  const busy = disabled || steeringInputId !== undefined || status === 'sending' || status === 'checking';
  const editable = Boolean(input.retry || (pending && onEdit));
  const canRetry = status === 'failed' || status === 'held';
  const text = edit ?? input.text;

  return (
    <div
      className="chat-run-queue-row"
      data-queue-state={status}
      data-queue-editing={edit !== undefined ? 'true' : undefined}
    >
      <div className="chat-run-queue-text">
        {!pending && <span className="chat-run-queue-status">{t(`chat.queue.${status}`)}</span>}
        {edit === undefined ? (
          <details>
            <summary>{input.text}</summary>
          </details>
        ) : (
          <TextField
            multiline
            rows={3}
            value={edit}
            aria-label={t('chat.queue.editLabel')}
            disabled={busy}
            onChange={event => setEdit(event.target.value)}
          />
        )}
        {checked && status === 'unknown' && <div role="status">{t('chat.queue.unverified')}</div>}
      </div>
      <div className="chat-run-queue-actions">
        {pending && onReorder && inputs.length > 1 && (['up', 'down'] as const).map(direction => (
          <Button
            key={direction}
            variant="icon"
            size="sm"
            disabled={busy || index === (direction === 'up' ? 0 : inputs.length - 1)}
            onClick={() => onReorder(input.id, direction)}
            aria-label={t(`chat.queue.${direction}`)}
          >
            {direction === 'up' ? '↑' : '↓'}
          </Button>
        ))}
        {(editable || edit !== undefined) && (
          <Button
            size="xs"
            disabled={busy}
            data-queue-action="edit"
            onClick={() => {
              if (pending) onEdit?.(input.id);
              else setEdit(edit === undefined ? input.text : undefined);
            }}
          >
            {t(edit === undefined ? 'chat.queue.edit' : 'chat.queue.cancel')}
          </Button>
        )}
        {pending && (
          <Button
            size="xs"
            className="chat-run-queue-steer"
            data-queue-action="steer"
            disabled={busy || status === 'blocked'}
            onClick={() => void onSteer(input.id)}
            aria-label={t('chat.queue.steerAria')}
            title={t('chat.queue.interrupt')}
          >
            {t('chat.queue.steerShort')}
          </Button>
        )}
        {canRetry && (
          <Button
            size="xs"
            data-queue-action="retry"
            disabled={busy || !input.retry || !text.trim()}
            onClick={() => {
              setEdit(undefined);
              void input.retry?.(text);
            }}
          >
            {t(status === 'failed' ? 'chat.queue.retry' : 'chat.queue.send')}
          </Button>
        )}
        {status === 'unknown' && (
          <Button
            size="xs"
            data-queue-action="verify"
            disabled={busy || !input.verify}
            onClick={async () => {
              await input.verify?.();
              setChecked(true);
            }}
          >
            {t('chat.queue.check')}
          </Button>
        )}
        <Button
          variant="icon"
          size="sm"
          data-queue-action="remove"
          disabled={busy}
          onClick={() => onRemove(input.id)}
          aria-label={t('chat.queue.removeAria')}
          title={t('chat.queue.removeAria')}
        >
          <TrashIcon size={13} />
        </Button>
      </div>
    </div>
  );
}

export const ChatRunQueue = memo((props: Props) => {
  const { t } = useI18n();
  const { inputs } = props;
  if (!inputs.length) return null;
  const pending = inputs.filter(item => !item.status || item.status === 'pending' || item.status === 'blocked').length;
  const held = inputs.filter(item => item.status === 'held' || item.status === 'failed').length;
  return (
    <div className="chat-run-queue" role="group" aria-label={t('chat.queue.pending')}>
      <div className="chat-run-queue-summary" role="status">
        {pending > 0 && <span>{t('chat.queue.count', { count: pending })}</span>}
        {held > 0 && <span>{t('chat.queue.heldCount', { count: held })}</span>}
      </div>
      {inputs.map((input, index) => <QueueRow key={input.id} input={input} index={index} {...props} />)}
    </div>
  );
});
