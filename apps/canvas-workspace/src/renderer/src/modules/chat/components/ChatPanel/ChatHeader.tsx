import { memo, useCallback, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { CopyIcon, ExternalLinkIcon, ListLinesIcon, PencilIcon, PlusIcon, SpinnerIcon } from '../../../../components/icons';
import type { OtherWorkspaceSession } from '../../../../types';
import { useI18n } from '../../../../i18n';
import { useMenuKeyboardNav } from '../../../../hooks/useMenuKeyboardNav';
import { useMobileChatHeader } from '../utils/useMobileChatHeader';
import { SessionTitle } from '../SessionTitle';
import { Button, TextField } from '../../../../components/ui';
import { ChatSessionRailItem } from '../ChatSessionsRail/ChatSessionRailItem';
import { useSessionContentSearch } from '../ChatSessionsRail/useSessionContentSearch';
import { recordRecentWorkspace } from '../../../../shared/workspaces';
import { useConversationSnapshots } from '../../runtime/conversationStore';
import { useConversationCompletions } from '../../runtime/conversationCompletionStore';
import { conversationKeyId } from '../../../../../../shared/conversation-runtime';

interface ChatHeaderProps {
  mobileTitle?: string;
  title: ReactNode;
  sessionMenuOpen: boolean;
  sessionMenuRef: RefObject<HTMLDivElement>;
  /** True while the session list is being (re)fetched. */
  sessionsLoading?: boolean;
  /** Blocks actions that write into the current chat, such as copying another chat into it. */
  disabled?: boolean;
  /**
   * New chat and switching chats stay available while a reply streams: the
   * run is anchored to its own conversation and keeps going in the background
   * (chat-sessions.md). Defaults to `disabled`.
   */
  switchDisabled?: boolean;
  sessions: Array<{
    sessionId: string;
    date: string;
    updatedAt?: number;
    messageCount: number;
    isCurrent: boolean;
    preview?: string;
    title?: string;
    isPinned?: boolean;
  }>;
  otherSessions: OtherWorkspaceSession[];
  /** User-facing owner label used to distinguish the current scope. */
  scopeLabel?: string;
  /** Shown beside the title so the reader knows what this chat works on. */
  scopeBadge?: string;
  scopeStoreId?: string;
  onToggleSessionMenu: () => Promise<void>;
  onCloseSessionMenu: () => void;
  onNewSession: () => Promise<void>;
  onLoadSession: (sessionId: string, sourceWorkspaceId?: string) => Promise<void>;
  onRenameSession?: (sessionId: string, title: string) => Promise<unknown>;
  onDeleteSession?: (sessionId: string) => Promise<unknown>;
  onToggleSessionPinned?: (sessionId: string, pinned: boolean) => Promise<unknown>;
  onOpenOriginalSession?: (session: OtherWorkspaceSession) => void;
  onCopyOtherSession?: (session: OtherWorkspaceSession) => Promise<void>;
  onOpenFullChat?: () => void;
  onOpenSettings: () => void;
  settingsLabel: string;
  onOpenPromptSettings: () => void;
  /** Opens the chat-roles Settings section (multi-role group chat personas). */
  onOpenRolesSettings?: () => void;
  onClose: () => void;
  /** Slot for the in-chat anchor / TOC control. */
  anchors?: ReactNode;
}

export const ChatHeader = memo(({
  mobileTitle,
  title,
  sessionMenuOpen,
  sessionMenuRef,
  sessionsLoading = false,
  disabled = false,
  switchDisabled = disabled,
  sessions,
  otherSessions,
  scopeLabel,
  scopeBadge,
  scopeStoreId = '',
  onToggleSessionMenu,
  onCloseSessionMenu,
  onNewSession,
  onLoadSession,
  onRenameSession,
  onDeleteSession,
  onToggleSessionPinned,
  onOpenOriginalSession,
  onCopyOtherSession,
  onOpenFullChat,
  onClose,
  anchors,
}: ChatHeaderProps) => {
  const { t } = useI18n();
  const menuId = useId();
  const [editingSessionIds, setEditingSessionIds] = useState<Set<string>>(() => new Set());
  const [sessionFilter, setSessionFilter] = useState('');
  const liveSnapshots = useConversationSnapshots(scopeStoreId || undefined);
  const completions = useConversationCompletions();
  const liveStatusBySession = useMemo(() => {
    const running = new Set<string>();
    const waiting = new Set<string>();
    for (const snapshot of liveSnapshots) {
      if (snapshot.status === 'running') running.add(snapshot.key.sessionId);
      if (snapshot.clarification !== null) waiting.add(snapshot.key.sessionId);
    }
    const done = new Map<string, (typeof completions)[number]['status']>();
    for (const item of completions) {
      if (!scopeStoreId || item.key.storeId === scopeStoreId) {
        done.set(conversationKeyId(item.key), item.status);
      }
    }
    return { running, waiting, done };
  }, [completions, liveSnapshots, scopeStoreId]);
  const showFilter = sessions.length + otherSessions.length > 4;
  const normalizedFilter = sessionFilter.trim().toLowerCase();
  const { ids: contentMatches, searching: contentSearching } = useSessionContentSearch(
    sessionMenuOpen ? sessionFilter : '',
  );
  const filteredSessions = useMemo(() => {
    if (!normalizedFilter) return sessions;
    return sessions.filter((s) => (
      `${s.title ?? ''} ${s.preview ?? ''} ${s.date}`.toLowerCase().includes(normalizedFilter)
      || contentMatches.has(s.sessionId)
    ));
  }, [contentMatches, normalizedFilter, sessions]);
  const filteredOtherSessions = useMemo(() => {
    const sorted = otherSessions.slice().sort((left, right) => (
      (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
      || right.date.localeCompare(left.date)
      || right.sessionId.localeCompare(left.sessionId)
    ));
    if (!normalizedFilter) return sorted;
    return sorted.filter((s) => (
      `${s.title ?? ''} ${s.preview ?? ''} ${s.workspaceName} ${s.date}`.toLowerCase().includes(normalizedFilter)
      || contentMatches.has(s.sessionId)
    ));
  }, [contentMatches, normalizedFilter, otherSessions]);
  const handleEditingChange = useCallback((sessionId: string, editing: boolean) => {
    setEditingSessionIds(current => {
      if (current.has(sessionId) === editing) return current;
      const next = new Set(current);
      if (editing) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  }, []);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const closeSessionMenuAndRestoreFocus = useCallback(() => {
    setSessionFilter('');
    onCloseSessionMenu();
    titleButtonRef.current?.focus();
  }, [onCloseSessionMenu]);

  useMenuKeyboardNav(menuRef, closeSessionMenuAndRestoreFocus, sessionMenuOpen && editingSessionIds.size === 0);

  const handleTitleButtonKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      event.stopPropagation();
      if (!sessionMenuOpen) {
        void onToggleSessionMenu();
        return;
      }
      const items = Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
      );
      const target = event.key === 'ArrowUp' ? items[items.length - 1] : items[0];
      target?.focus();
    },
    [onToggleSessionMenu, sessionMenuOpen],
  );

  const mobile = useMobileChatHeader('dock', mobileTitle ? scopeStoreId : undefined, mobileTitle, scopeLabel);

  return (
    <div className="chat-panel-header" {...mobile}>
      <div className="chat-panel-title-wrapper" ref={sessionMenuRef}>
        <button
          data-chat-action="history"
          ref={titleButtonRef}
          type="button"
          className="chat-panel-title-btn"
          onClick={() => void onToggleSessionMenu()}
          onKeyDown={handleTitleButtonKeyDown}
          disabled={switchDisabled}
          aria-haspopup="menu"
          aria-expanded={sessionMenuOpen}
          aria-controls={sessionMenuOpen ? menuId : undefined}
          aria-label={sessionMenuOpen ? t('chat.hideSessionList') : t('chat.showSessionList')}
        >
          <span className="chat-panel-title-text">{title}</span>
          {sessionsLoading ? (
            <SpinnerIcon size={12} className="chat-panel-title-chevron chat-spin" />
          ) : (
            <svg className="chat-panel-title-chevron" width="12" height="12" viewBox="0 0 12 12" fill="none">
              <path d="M3 4.5l3 3 3-3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          )}
        </button>
        {scopeBadge && <span className="chat-panel-scope-badge" title={scopeBadge}>{scopeBadge}</span>}
        {sessionMenuOpen && (
          <div
            ref={menuRef}
            id={menuId}
            className="chat-session-menu"
            role="menu"
            aria-label={t('chat.showSessionList')}
          >
            <button
              type="button"
              className="chat-session-menu-new"
              role="menuitem"
              onClick={() => void onNewSession()}
              disabled={switchDisabled}
            >
              <PlusIcon size={14} strokeWidth={1.3} />
              <span>{t('chat.newAiChat')}</span>
            </button>
            {showFilter && (
              <div className="chat-session-menu-search">
                <TextField
                  type="search"
                  className="chat-session-menu-search-input"
                  value={sessionFilter}
                  onChange={(event) => setSessionFilter(event.target.value)}
                  onKeyDown={(event) => event.stopPropagation()}
                  placeholder={t('chat.searchSessions')}
                  aria-label={t('chat.searchSessions')}
                />
              </div>
            )}
            {sessionsLoading && sessions.length === 0 && otherSessions.length === 0 && (
              <div className="chat-session-menu-loading">
                <SpinnerIcon size={14} className="chat-spin" />
                <span>{t('chat.loadingSessions')}</span>
              </div>
            )}
            {normalizedFilter && filteredSessions.length === 0 && filteredOtherSessions.length === 0 && (
              <div className="chat-session-menu-loading" role="status">
                {contentSearching ? (
                  <>
                    <SpinnerIcon size={14} className="chat-spin" />
                    <span>{t('chat.searchingSessions')}</span>
                  </>
                ) : (
                  <span>{t('chat.noMatchingSessions')}</span>
                )}
              </div>
            )}
            {filteredSessions.length > 0 && (
              <>
                <div className="chat-session-menu-divider" />
                <div className="chat-session-menu-label">
                  {t('chat.recent')}
                  {scopeLabel && <span className="chat-session-menu-label-detail"> · {scopeLabel}</span>}
                </div>
                <div className="chat-session-menu-list">
                  {filteredSessions.map(session => {
                    const convKey = scopeStoreId
                      ? conversationKeyId({ storeId: scopeStoreId, sessionId: session.sessionId })
                      : '';
                    return (
                      <ChatSessionRailItem
                        key={session.sessionId}
                        session={{
                          ...session,
                          preview: session.title || session.preview,
                          workspaceId: scopeStoreId ?? '',
                          workspaceName: scopeLabel ?? '',
                          running: !session.isCurrent && liveStatusBySession.running.has(session.sessionId),
                          waitingApproval: !session.isCurrent && liveStatusBySession.waiting.has(session.sessionId),
                          completionStatus: !session.isCurrent && convKey
                            ? liveStatusBySession.done.get(convKey)
                            : undefined,
                        }}
                        menuItem
                        disabled={switchDisabled}
                        onEditingChange={handleEditingChange}
                        onSelectSession={() => {
                          if (session.isCurrent) onCloseSessionMenu();
                          else void onLoadSession(session.sessionId);
                        }}
                        onRenameSession={onRenameSession
                          ? async (item, title) => { await onRenameSession(item.sessionId, title); }
                          : undefined}
                        onDeleteSession={onDeleteSession
                          ? async item => { await onDeleteSession(item.sessionId); }
                          : undefined}
                        onTogglePinSession={onToggleSessionPinned
                          ? async item => { await onToggleSessionPinned(item.sessionId, !item.isPinned); }
                          : undefined}
                      />
                    );
                  })}
                </div>
              </>
            )}
            {filteredOtherSessions.length > 0 && (onOpenOriginalSession || onCopyOtherSession) && (
              <>
                <div className="chat-session-menu-divider" />
                <div className="chat-session-menu-label">{t('chat.otherConversations')}</div>
                <div className="chat-session-menu-list">
                  {filteredOtherSessions.map(session => (
                    <div
                      key={session.sessionId}
                      className="chat-session-menu-item chat-session-menu-item--other-ws chat-session-menu-item--actions"
                      role="group"
                      aria-label={session.workspaceName}
                    >
                      <ListLinesIcon size={14} />
                      <span className="chat-session-menu-item-text">
                        {session.title || session.preview
                          ? <SessionTitle value={session.title ?? session.preview ?? ''} />
                          : session.date}
                      </span>
                      <span className="chat-session-menu-item-ws">{session.workspaceName}</span>
                      <span className="chat-session-menu-item-count">{session.messageCount}</span>
                      <span className="chat-session-menu-item-actions">
                        {onOpenOriginalSession && (
                          <Button
                            variant="icon"
                            size="xs"
                            role="menuitem"
                            title={t('chat.openInScope')}
                            aria-label={t('chat.openInScope')}
                            disabled={disabled}
                            onClick={() => {
                              if (session.sourceWorkspaceId && session.sourceWorkspaceId !== '__global_chat__') {
                                recordRecentWorkspace(session.sourceWorkspaceId);
                              }
                              onOpenOriginalSession(session);
                            }}
                          >
                            <ExternalLinkIcon size={13} />
                          </Button>
                        )}
                        {onCopyOtherSession && (
                          <Button
                            variant="icon"
                            size="xs"
                            role="menuitem"
                            title={t('chat.copyToCurrent')}
                            aria-label={t('chat.copyToCurrent')}
                            disabled={disabled}
                            onClick={() => void onCopyOtherSession(session)}
                          >
                            <CopyIcon size={13} />
                          </Button>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>
      <div className="chat-panel-actions">
        {anchors}
        {onOpenFullChat && (
          <button
            type="button"
            className="chat-panel-action-btn"
            onClick={onOpenFullChat}
            disabled={switchDisabled}
            title={t('chat.openInFullChat')}
            aria-label={t('chat.openInFullChat')}
          >
            <ExternalLinkIcon size={14} />
          </button>
        )}
        <button
          className="chat-panel-action-btn"
          data-chat-action="new"
          onClick={() => void onNewSession()}
          disabled={switchDisabled}
          title={t('chat.newAiChat')}
          aria-label={t('chat.newAiChat')}
        >
          {/* A compose mark, not "+": the dock strip right above already has
              a "+" that opens a new tab, and the two read as one action. */}
          <PencilIcon size={15} />
        </button>
        {/* Close hidden — this panel is now a persistent dock tab, and the
            dock's own collapse control (⇥) already closes it; a second,
            panel-local close button was redundant. `onClose` is left wired
            so this is a one-line revert if the tab strip ever stops
            covering that case. */}
      </div>
    </div>
  );
});
