import { useEffect, useState } from 'react';
import {
  CheckIcon,
  CloseIcon,
  PencilIcon,
  SpinnerIcon,
  TrashIcon,
} from '../../../../../components/icons';
import { Button, TextField } from '../../../../../components/ui';
import { useI18n } from '../../../../../i18n';
import { SessionTitle } from '../../SessionTitle';
import type { ChatSessionsRailProps, UnifiedSession } from '../types';
import { sessionTitleText } from '../../utils/sessionTitle';
import { isImeComposing } from '../../../../../utils/ime';
import { ChatSessionRailMenu } from './ChatSessionRailMenu';
import './index.css';

interface Props {
  session: UnifiedSession;
  onSelectSession: (session: UnifiedSession) => void;
  onRenameSession?: ChatSessionsRailProps['onRenameSession'];
  onDeleteSession?: ChatSessionsRailProps['onDeleteSession'];
  onTogglePinSession?: ChatSessionsRailProps['onTogglePinSession'];
  disabled?: boolean;
  pending?: boolean;
  menuItem?: boolean;
  onEditingChange?: (sessionId: string, editing: boolean) => void;
}

const PinIcon = ({ filled = false }: { filled?: boolean }) => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill={filled ? 'currentColor' : 'none'} aria-hidden="true">
    <path
      d="M5.2 2.4h5.6l-.9 3.3 2.1 2.1v1H8.7V14L8 14.8 7.3 14V8.8H4v-1l2.1-2.1-.9-3.3Z"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
    />
  </svg>
);

export const ChatSessionRailItem = ({
  session,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onTogglePinSession,
  disabled = false,
  pending = false,
  menuItem = false,
  onEditingChange,
}: Props) => {
  const { t } = useI18n();
  const title = session.preview ? sessionTitleText(session.preview) : session.date;
  const [mode, setMode] = useState<'idle' | 'rename' | 'delete'>('idle');
  const [renameValue, setRenameValue] = useState(title);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const changeMode = (next: typeof mode) => {
    setMode(next);
    onEditingChange?.(session.sessionId, next !== 'idle');
  };
  useEffect(() => () => onEditingChange?.(session.sessionId, false), [onEditingChange, session.sessionId]);
  const hasActions = Boolean(onRenameSession || onDeleteSession || onTogglePinSession);
  const startRename = () => {
    setRenameValue(title);
    changeMode('rename');
  };

  const submitRename = async () => {
    const nextTitle = renameValue.trim();
    if (!onRenameSession || !nextTitle || busy || disabled) return;
    setBusy(true);
    try {
      await onRenameSession(session, nextTitle);
      changeMode('idle');
    } catch {
      // The owner reports persistence failures; keep the draft available.
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!onDeleteSession || busy || disabled) return;
    setBusy(true);
    try {
      await onDeleteSession(session);
      changeMode('idle');
    } catch {
      // The owner reports persistence failures; keep confirmation available.
    } finally {
      setBusy(false);
    }
  };

  const togglePin = async () => {
    if (!onTogglePinSession || busy || disabled) return;
    setBusy(true);
    try {
      await onTogglePinSession(session);
    } catch {
      // The owner reports persistence failures; retain the current pin state.
    } finally {
      setBusy(false);
    }
  };

  if (mode === 'rename') {
    return (
      <form
        className="chat-page-rail-item-editor"
        onSubmit={(event) => {
          event.preventDefault();
          void submitRename();
        }}
      >
        <TextField
          value={renameValue}
          onChange={(event) => setRenameValue(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) {
              if (event.key === 'Enter') event.preventDefault();
              return;
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              changeMode('idle');
            }
          }}
          aria-label={t('chat.renameSession', { title })}
          autoFocus
          disabled={busy || disabled}
        />
        <Button
          variant="icon"
          size="sm"
          type="submit"
          aria-label={t('chat.saveSessionRename')}
          disabled={!renameValue.trim() || busy || disabled}
        >
          <CheckIcon size={13} />
        </Button>
        <Button
          variant="icon"
          size="sm"
          aria-label={t('chat.cancelSessionRename')}
          onClick={() => changeMode('idle')}
          disabled={busy || disabled}
        >
          <CloseIcon size={13} />
        </Button>
      </form>
    );
  }

  if (mode === 'delete') {
    return (
      <div
        className="chat-page-rail-item-confirm"
        role="group"
        aria-label={t('chat.deleteSession', { title })}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            changeMode('idle');
          }
        }}
      >
        <span>{t('chat.deleteSessionPrompt')}</span>
        <Button
          variant="secondary"
          size="xs"
          onClick={() => changeMode('idle')}
          disabled={busy || disabled}
          aria-label={t('chat.cancelDeleteSession', { title })}
          autoFocus
        >
          {t('shell.cancel')}
        </Button>
        <Button
          variant="danger"
          size="xs"
          onClick={() => void confirmDelete()}
          disabled={busy || disabled}
          aria-label={t('chat.confirmDeleteSession', { title })}
        >
          {t('chat.deleteSessionAction')}
        </Button>
      </div>
    );
  }

  return (
    <div
      className={[
        'chat-page-rail-item-shell',
        session.isPinned && 'chat-page-rail-item-shell--pinned',
        hasActions && 'chat-page-rail-item-shell--actions',
      ].filter(Boolean).join(' ')}
      onContextMenu={(event) => {
        // Rows inside a dropdown menu keep their inline actions only.
        if (!hasActions || menuItem || disabled) return;
        event.preventDefault();
        setMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      <button
        type="button"
        className={`chat-page-rail-item${session.isCurrent ? ' chat-page-rail-item--active' : ''}`}
        onClick={() => {
          if (disabled) return;
          onSelectSession(session);
        }}
        role={menuItem ? 'menuitem' : undefined}
        data-menu-autofocus={menuItem && session.isCurrent ? 'true' : undefined}
        title={title}
        aria-current={session.isCurrent ? 'page' : undefined}
        aria-busy={pending ? true : undefined}
        aria-disabled={disabled ? true : undefined}
      >
        <span className="chat-page-rail-item-content">
          <span className="chat-page-rail-item-text">
            {session.preview ? <SessionTitle value={session.preview} /> : session.date}
          </span>
          {session.waitingApproval && (
            <span
              className="chat-page-rail-item-waiting"
              title={t('chat.session.waitingApproval')}
              aria-label={t('chat.session.waitingApproval')}
              role="status"
            >
              <span className="chat-page-rail-item-waiting-dot" aria-hidden="true" />
              {t('chat.session.waitingApproval')}
            </span>
          )}
          {!session.waitingApproval && session.running && (
            <span
              className="chat-page-rail-item-running"
              title={t('chat.sessionRunning')}
              aria-label={t('chat.sessionRunning')}
              role="status"
            >
              <SpinnerIcon size={11} className="chat-page-rail-item-running-spinner" />
            </span>
          )}
          {!session.waitingApproval && !session.running && session.completionStatus && (
            <span
              className={`chat-page-rail-item-completion chat-page-rail-item-completion--${session.completionStatus}`}
              title={t(`chat.session.${session.completionStatus}`)}
            >
              <span className="chat-page-rail-item-completion-dot" aria-hidden="true" />
              {t(`chat.session.${session.completionStatus}`)}
            </span>
          )}
        </span>
      </button>
      {hasActions && (
        <div className="chat-page-rail-item-actions">
          {onTogglePinSession && (
            <Button
              variant="icon"
              role={menuItem ? 'menuitem' : undefined}
              size="sm"
              className="chat-page-rail-item-action"
              aria-label={t(session.isPinned ? 'chat.unpinSession' : 'chat.pinSession', { title })}
              aria-pressed={session.isPinned ?? false}
              onClick={() => void togglePin()}
              disabled={busy || disabled}
            >
              <PinIcon filled={session.isPinned} />
            </Button>
          )}
          {onRenameSession && (
            <Button
              variant="icon"
              role={menuItem ? 'menuitem' : undefined}
              size="sm"
              className="chat-page-rail-item-action"
              aria-label={t('chat.renameSession', { title })}
              onClick={startRename}
              disabled={busy || disabled}
            >
              <PencilIcon size={13} />
            </Button>
          )}
          {onDeleteSession && (
            <Button
              variant="icon"
              role={menuItem ? 'menuitem' : undefined}
              size="sm"
              className="chat-page-rail-item-action chat-page-rail-item-action--danger"
              aria-label={t('chat.deleteSession', { title })}
              onClick={() => changeMode('delete')}
              disabled={busy || disabled}
            >
              <TrashIcon size={13} />
            </Button>
          )}
        </div>
      )}
      {menu && (
        <ChatSessionRailMenu
          x={menu.x}
          y={menu.y}
          title={title}
          pinned={session.isPinned ?? false}
          onClose={() => setMenu(null)}
          onTogglePin={onTogglePinSession ? () => void togglePin() : undefined}
          onRename={onRenameSession ? startRename : undefined}
          onDelete={onDeleteSession ? () => changeMode('delete') : undefined}
        />
      )}
    </div>
  );
};
