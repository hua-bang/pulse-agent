import { GitBranch, NotePencil } from '@phosphor-icons/react';
import { useContext, useRef, useState } from 'react';
import { MoreIcon, PencilIcon, RefreshIcon } from '../../../../components/icons';
import { Button } from '../../../../components/ui';
import { useClickOutside } from '../../../../hooks/useClickOutside';
import { useI18n } from '../../../../i18n';
import { ChatTurnBusyContext } from '../ChatMessages/ChatActivityStatus';
import { CopyMessageButton } from './ChatMessageActions';

interface Props {
  content: string;
  timestamp: number;
  relativeTime: string;
  absoluteTime: string;
  isStreaming: boolean;
  showCopy: boolean;
  onEdit?: () => void;
  onRegenerate?: () => void;
  onFork?: () => Promise<boolean> | void;
  /** Keep this reply on the canvas as a note. */
  onAddToCanvas?: () => void;
}

export const ChatMessageToolbar = ({
  content,
  timestamp,
  relativeTime,
  absoluteTime,
  isStreaming,
  showCopy,
  onEdit,
  onRegenerate,
  onFork,
  onAddToCanvas,
}: Props) => {
  const { t } = useI18n();
  const turnBusy = useContext(ChatTurnBusyContext);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  useClickOutside(toolbarRef, () => setExpanded(false), expanded);
  const editAction = turnBusy ? undefined : onEdit;
  const regenerateAction = turnBusy ? undefined : onRegenerate;
  const forkAction = turnBusy ? undefined : onFork;
  const hasAction = showCopy || editAction || regenerateAction || forkAction || onAddToCanvas;
  if (!hasAction && (isStreaming || !relativeTime)) return null;
  return (
    <div
      ref={toolbarRef}
      className="chat-message-toolbar"
      data-expanded={expanded}
      onKeyDown={(event) => {
        if (expanded && event.key === 'Escape') {
          event.stopPropagation();
          setExpanded(false);
          triggerRef.current?.focus();
        }
      }}
    >
      {hasAction && (
        <Button
          ref={triggerRef}
          variant="icon"
          size="xs"
          className="chat-message-toolbar-trigger"
          aria-label={t('chat.messageActions')}
          aria-expanded={expanded}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setExpanded((open) => !open)}
        >
          <MoreIcon size={12} />
        </Button>
      )}
      {!isStreaming && relativeTime && (
        <time className="chat-message-timestamp" dateTime={new Date(timestamp).toISOString()} title={absoluteTime}>
          {relativeTime}
        </time>
      )}
      {editAction && (
        <button
          type="button"
          className="chat-message-toolbar-btn chat-message-toolbar-btn--icon"
          title={t('chat.recovery.editTitle')}
          aria-label={t('chat.recovery.editAction')}
          onClick={() => {
            setExpanded(false);
            editAction();
          }}
        >
          <PencilIcon size={12} />
        </button>
      )}
      {regenerateAction && (
        <button
          type="button"
          className="chat-message-toolbar-btn chat-message-toolbar-btn--icon"
          title={t('chat.recovery.regenerateAction')}
          aria-label={t('chat.recovery.regenerateAction')}
          onClick={() => {
            setExpanded(false);
            regenerateAction();
          }}
        >
          <RefreshIcon size={12} />
        </button>
      )}
      {forkAction && (
        <Button
          variant="icon"
          size="sm"
          className="chat-message-toolbar-btn chat-message-toolbar-btn--icon"
          title={t('chat.forkMessage')}
          aria-label={t('chat.forkMessage')}
          onClick={() => {
            setExpanded(false);
            void forkAction();
          }}
        >
          <GitBranch size={12} />
        </Button>
      )}
      {onAddToCanvas && (
        <Button
          variant="icon"
          size="sm"
          className="chat-message-toolbar-btn chat-message-toolbar-btn--icon"
          title={t('chat.addToCanvas')}
          aria-label={t('chat.addToCanvas')}
          // Keep a text selection in the reply; the click saves only that text.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setExpanded(false);
            onAddToCanvas();
          }}
        >
          <NotePencil size={12} />
        </Button>
      )}
      {showCopy && <CopyMessageButton content={content} />}
    </div>
  );
};
