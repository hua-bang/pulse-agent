import { useEffect, useId, useMemo, useRef, useState } from 'react';
import './index.css';
import {
  ChevronRightIcon,
  PlusIcon,
  SpinnerIcon,
} from '../../../../components/icons';
import { Button, TextField } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import {
  readRecentWorkspaceTimestamps,
  recordRecentWorkspace,
  subscribeRecentWorkspaces,
} from '../../../../shared/workspaces';
import { ChatSessionRailItem } from './ChatSessionRailItem';
import { useSessionContentSearch } from './useSessionContentSearch';
import type { WorkspaceOption } from '../../../../types';
import type { ChatSessionsRailProps, UnifiedSession } from './types';
export type { ChatSessionsRailProps, UnifiedSession } from './types';

const SESSION_PREVIEW_LIMIT = 10;
const GLOBAL_SESSION_PREVIEW_LIMIT = 4;
const WORKSPACE_PREVIEW_LIMIT = 6;
const GLOBAL_CHAT_ID = '__global_chat__';
const EMPTY_WORKSPACES: WorkspaceOption[] = [];

/**
 * Always-visible sessions rail for ChatPage. Shows global chats in a
 * collapsible top section followed by workspace folders sorted by urgency and
 * recent activity/visits so active work stays at the top of the rail.
 *
 * Layout: "New chat" and search stay pinned at the top while the list scrolls.
 */
export const ChatSessionsRail = ({
  allSessions,
  workspaces,
  loading = false,
  disabled = false,
  newSessionDisabled = disabled,
  pendingSessionKey = null,
  onNewSession,
  onNewSessionInWorkspace,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onTogglePinSession,
}: ChatSessionsRailProps) => {
  const { t } = useI18n();
  const railId = useId().replace(/:/g, '');
  const [searchQuery, setSearchQuery] = useState('');
  const [globalCollapsed, setGlobalCollapsed] = useState(false);
  const [showAllWorkspaces, setShowAllWorkspaces] = useState(false);
  const [expandedSessionGroupIds, setExpandedSessionGroupIds] = useState<Set<string>>(new Set());
  const [workspaceVisits, setWorkspaceVisits] = useState<Record<string, number>>(readRecentWorkspaceTimestamps);

  useEffect(() => (
    subscribeRecentWorkspaces(() => {
      setWorkspaceVisits(readRecentWorkspaceTimestamps());
    })
  ), []);

  const recordWorkspaceVisit = (workspaceId: string) => {
    if (!workspaceId || workspaceId === GLOBAL_CHAT_ID) return;
    recordRecentWorkspace(workspaceId);
  };

  const handleSelectSession = (session: UnifiedSession) => {
    recordWorkspaceVisit(session.workspaceId);
    onSelectSession(session);
  };

  const handleNewSessionInWorkspace = (workspaceId: string, trigger: Element | null) => {
    recordWorkspaceVisit(workspaceId);
    onNewSessionInWorkspace?.(workspaceId, trigger);
  };

  const allSessionGroups = useMemo(() => {
    const groups = new Map<string, {
      id: string;
      name: string;
      sessions: UnifiedSession[];
      canCreateDraft: boolean;
    }>();
    for (const workspace of workspaces ?? EMPTY_WORKSPACES) {
      groups.set(workspace.id, {
        id: workspace.id,
        name: workspace.name,
        sessions: [],
        canCreateDraft: true,
      });
    }
    for (const session of allSessions) {
      const group = groups.get(session.workspaceId);
      if (group) group.sessions.push(session);
      // A supplied workspace list is authoritative; history must not restore
      // removed/filtered workspaces. Global chat is independent of that list.
      else if (workspaces === undefined || session.workspaceId === GLOBAL_CHAT_ID) groups.set(session.workspaceId, {
        id: session.workspaceId,
        name: session.workspaceName,
        sessions: [session],
        canCreateDraft: false,
      });
    }
    return Array.from(groups.values())
      .map((group) => {
        const sortedSessions = group.sessions.slice().sort((left, right) => (
          Number(Boolean(right.isPinned)) - Number(Boolean(left.isPinned))
          || (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
          || right.date.localeCompare(left.date)
          || right.sessionId.localeCompare(left.sessionId)
        ));
        let latestUpdatedAt = 0;
        let latestDate = '';
        let hasWaiting = false;
        let hasRunning = false;
        for (const session of sortedSessions) {
          if ((session.updatedAt ?? 0) > latestUpdatedAt) latestUpdatedAt = session.updatedAt ?? 0;
          if (session.date > latestDate) latestDate = session.date;
          if (session.waitingApproval) hasWaiting = true;
          if (session.running) hasRunning = true;
        }
        const lastVisitedAt = workspaceVisits[group.id] ?? 0;
        const activityAt = Math.max(latestUpdatedAt, lastVisitedAt);
        const urgencyRank = hasWaiting ? 0 : hasRunning ? 1 : 2;
        return {
          ...group,
          sessions: sortedSessions,
          activityAt,
          latestDate,
          urgencyRank,
        };
      })
      .sort((left, right) => {
        const globalRank = (group: { id: string }) => group.id === GLOBAL_CHAT_ID ? 0 : 1;
        return globalRank(left) - globalRank(right)
          || left.urgencyRank - right.urgencyRank
          || right.activityAt - left.activityAt
          || right.latestDate.localeCompare(left.latestDate)
          || left.name.localeCompare(right.name)
          || left.id.localeCompare(right.id);
      });
  }, [allSessions, workspaces, workspaceVisits]);
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const { ids: contentMatches, searching: contentSearching } = useSessionContentSearch(searchQuery);
  const sessionGroups = useMemo(() => {
    if (!normalizedQuery) return allSessionGroups;
    return allSessionGroups.flatMap((group) => {
      const groupMatches = group.name.toLocaleLowerCase().includes(normalizedQuery);
      const sessions = groupMatches
        ? group.sessions
        : group.sessions.filter((session) => (
            session.preview?.toLocaleLowerCase().includes(normalizedQuery)
            || session.date.toLocaleLowerCase().includes(normalizedQuery)
            || contentMatches.has(session.sessionId)
          ));
      return sessions.length > 0 || groupMatches ? [{ ...group, sessions }] : [];
    });
  }, [allSessionGroups, contentMatches, normalizedQuery]);
  const activeGroupId = allSessionGroups.find((group) => group.sessions.some((session) => session.isCurrent))?.id;
  const openGroupId = activeGroupId ?? allSessionGroups[0]?.id;
  const allGroupIds = useMemo(() => allSessionGroups.map((group) => group.id), [allSessionGroups]);
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<Set<string>>(() => new Set(
    allGroupIds.filter((groupId) => groupId !== openGroupId),
  ));
  const knownGroupIdsRef = useRef(new Set(allGroupIds));
  const manuallyCollapsedGroupIdsRef = useRef(new Set<string>());
  useEffect(() => {
    const knownGroupIds = knownGroupIdsRef.current;
    const nextGroupIds = new Set(allGroupIds);
    manuallyCollapsedGroupIdsRef.current = new Set(
      [...manuallyCollapsedGroupIdsRef.current].filter((groupId) => nextGroupIds.has(groupId)),
    );
    setCollapsedGroupIds((current) => {
      const next = new Set([...current].filter((groupId) => nextGroupIds.has(groupId)));
      for (const groupId of allGroupIds) {
        if (!knownGroupIds.has(groupId) && groupId !== openGroupId) next.add(groupId);
      }
      if (openGroupId && !manuallyCollapsedGroupIdsRef.current.has(openGroupId)) {
        next.delete(openGroupId);
      }
      return next;
    });
    knownGroupIdsRef.current = nextGroupIds;
  }, [allGroupIds, openGroupId]);
  const toggleGroup = (groupId: string) => {
    if (collapsedGroupIds.has(groupId)) manuallyCollapsedGroupIdsRef.current.delete(groupId);
    else manuallyCollapsedGroupIdsRef.current.add(groupId);
    setCollapsedGroupIds((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const globalGroup = sessionGroups.find((group) => group.id === GLOBAL_CHAT_ID) ?? null;
  const workspaceGroups = sessionGroups.filter((group) => group.id !== GLOBAL_CHAT_ID);
  const showsAllWorkspaces = Boolean(normalizedQuery) || showAllWorkspaces;
  const workspacePreview = workspaceGroups.slice(0, WORKSPACE_PREVIEW_LIMIT);
  const activeWorkspaceGroup = workspaceGroups.find((group) => group.id === activeGroupId);
  const visibleWorkspaceGroups = showsAllWorkspaces
    ? workspaceGroups
    : activeWorkspaceGroup && !workspacePreview.includes(activeWorkspaceGroup)
      ? [...workspacePreview.slice(0, -1), activeWorkspaceGroup]
      : workspacePreview;
  const hiddenWorkspaceCount = workspaceGroups.length - visibleWorkspaceGroups.length;

  const railBusy = disabled || Boolean(pendingSessionKey);

  const renderGroupSection = (group: (typeof sessionGroups)[number], groupIndex: number) => {
    const listId = `${railId}-sessions-${groupIndex}`;
    const isGlobalGroup = group.id === GLOBAL_CHAT_ID;
    const isActiveGroup = group.id === activeGroupId;
    const collapsed = isGlobalGroup
      ? !normalizedQuery && globalCollapsed
      : !normalizedQuery && collapsedGroupIds.has(group.id);
    const previewLimit = isGlobalGroup ? GLOBAL_SESSION_PREVIEW_LIMIT : SESSION_PREVIEW_LIMIT;
    const showsAllSessions = Boolean(normalizedQuery) || expandedSessionGroupIds.has(group.id);
    const sessionPreview = group.sessions.slice(0, previewLimit);
    const currentSession = group.sessions.find((session) => session.isCurrent);
    const visibleSessions = showsAllSessions
      ? group.sessions
      : currentSession && !sessionPreview.includes(currentSession)
        ? [...sessionPreview.slice(0, -1), currentSession]
        : sessionPreview;
    const hiddenSessionCount = group.sessions.length - visibleSessions.length;
    const folderHasWaiting = collapsed && group.sessions.some((session) => session.waitingApproval);
    const folderHasRunning = collapsed && !folderHasWaiting && group.sessions.some((session) => session.running);

    return (
      <section
        className={`chat-page-rail-group${isGlobalGroup ? ' chat-page-rail-group--global' : ''}`}
        key={group.id}
      >
        {isGlobalGroup ? (
          <div className="chat-page-rail-global-row">
            <Button
              variant="secondary"
              size="xs"
              className={`chat-page-rail-global-toggle${isActiveGroup ? ' chat-page-rail-global-toggle--active' : ''}`}
              onClick={() => setGlobalCollapsed((current) => !current)}
              aria-expanded={!collapsed}
              aria-controls={listId}
            >
              <ChevronRightIcon
                size={11}
                className={`chat-page-rail-folder-chevron${collapsed ? '' : ' chat-page-rail-folder-chevron--expanded'}`}
              />
              <span className="chat-page-rail-global-title">{t('chat.globalSessions')}</span>
              {(folderHasWaiting || folderHasRunning) && (
                <span
                  className={`chat-page-rail-folder-status chat-page-rail-folder-status--${folderHasWaiting ? 'waiting' : 'running'}`}
                  title={t(folderHasWaiting ? 'chat.session.waitingApproval' : 'chat.sessionRunning')}
                  aria-label={t(folderHasWaiting ? 'chat.session.waitingApproval' : 'chat.sessionRunning')}
                />
              )}
            </Button>
            {group.sessions.length > 0 && (
              <span className="chat-page-rail-global-count">{group.sessions.length}</span>
            )}
          </div>
        ) : (
          <div className={`chat-page-rail-folder-row${group.canCreateDraft && onNewSessionInWorkspace ? ' chat-page-rail-folder-row--actionable' : ''}`}>
            <Button
              variant="secondary"
              size="xs"
              className={`chat-page-rail-folder${isActiveGroup ? ' chat-page-rail-folder--active' : ''}`}
              onClick={() => toggleGroup(group.id)}
              aria-expanded={!collapsed}
              aria-controls={listId}
            >
              <ChevronRightIcon
                size={11}
                className={`chat-page-rail-folder-chevron${collapsed ? '' : ' chat-page-rail-folder-chevron--expanded'}`}
              />
              <span className="chat-page-rail-folder-name">{group.name}</span>
              {(folderHasWaiting || folderHasRunning) && (
                <span
                  className={`chat-page-rail-folder-status chat-page-rail-folder-status--${folderHasWaiting ? 'waiting' : 'running'}`}
                  title={t(folderHasWaiting ? 'chat.session.waitingApproval' : 'chat.sessionRunning')}
                  aria-label={t(folderHasWaiting ? 'chat.session.waitingApproval' : 'chat.sessionRunning')}
                />
              )}
            </Button>
            <span className="chat-page-rail-folder-action-slot">
              {group.sessions.length > 0 && (
                <span className="chat-page-rail-folder-count">{group.sessions.length}</span>
              )}
              {group.canCreateDraft && onNewSessionInWorkspace && (
                <Button
                  variant="icon"
                  size="xs"
                  className="chat-page-rail-folder-new"
                  disabled={newSessionDisabled}
                  onClick={(event) => handleNewSessionInWorkspace(group.id, event.currentTarget)}
                  title={t('chat.newChatInWorkspace', { name: group.name })}
                  aria-label={t('chat.newChatInWorkspace', { name: group.name })}
                >
                  <PlusIcon size={13} strokeWidth={1.4} />
                </Button>
              )}
            </span>
          </div>
        )}
        <div id={listId} className="chat-page-rail-list" role="list">
          {!collapsed && visibleSessions.map((session) => (
            <div
              key={`${session.workspaceId}:${session.sessionId}`}
              className="chat-page-rail-item-row"
              role="listitem"
            >
              <ChatSessionRailItem
                session={session}
                onSelectSession={handleSelectSession}
                onRenameSession={onRenameSession}
                onDeleteSession={onDeleteSession}
                onTogglePinSession={onTogglePinSession}
                disabled={disabled}
                pending={pendingSessionKey === `${session.workspaceId}:${session.sessionId}`}
              />
            </div>
          ))}
          {!collapsed && !normalizedQuery && group.sessions.length > previewLimit && (
            <Button
              variant="secondary"
              size="xs"
              className="chat-page-rail-more"
              onClick={() => setExpandedSessionGroupIds((current) => {
                const next = new Set(current);
                if (next.has(group.id)) next.delete(group.id);
                else next.add(group.id);
                return next;
              })}
            >
              {showsAllSessions
                ? t('chat.showFewerSessions')
                : t('chat.showMoreSessions', { count: hiddenSessionCount })}
            </Button>
          )}
        </div>
      </section>
    );
  };

  return (
    <aside
      className={`chat-page-rail${disabled ? ' chat-page-rail--interaction-paused' : ''}`}
      aria-label={t('chat.sessionList')}
      aria-busy={railBusy ? true : undefined}
    >
      <button
        type="button"
        className="chat-page-rail-new"
        onClick={() => {
          if (newSessionDisabled) return;
          void onNewSession();
        }}
        aria-disabled={newSessionDisabled ? true : undefined}
      >
        <PlusIcon size={14} strokeWidth={1.3} />
        <span>{t('chat.newChat')}</span>
      </button>

      <TextField
        type="search"
        className="chat-page-rail-search"
        value={searchQuery}
        onChange={(event) => setSearchQuery(event.target.value)}
        aria-label={t('chat.searchSessions')}
        placeholder={t('chat.searchSessions')}
      />

      <div className="chat-page-rail-scroll">
        {loading && allSessions.length === 0 ? (
          <div className="chat-page-rail-loading" role="status">
            <SpinnerIcon size={14} className="chat-spin" />
            <span>{t('chat.loadingSessions')}</span>
          </div>
        ) : allSessionGroups.length === 0 ? (
          <div className="chat-page-rail-empty" role="status">{t('chat.noPreviousChats')}</div>
        ) : sessionGroups.length === 0 ? (
          contentSearching ? (
            <div className="chat-page-rail-loading" role="status">
              <SpinnerIcon size={14} className="chat-spin" />
              <span>{t('chat.searchingSessions')}</span>
            </div>
          ) : (
            <div className="chat-page-rail-empty" role="status">{t('chat.noMatchingSessions')}</div>
          )
        ) : (
          <>
            {globalGroup && renderGroupSection(globalGroup, 0)}
            {visibleWorkspaceGroups.length > 0 && (
              <div className={`chat-page-rail-workspaces${globalGroup ? ' chat-page-rail-workspaces--divided' : ''}`}>
                <div className="chat-page-rail-section-label">{t('chat.recentWorkspaces')}</div>
                {visibleWorkspaceGroups.map((group, index) => renderGroupSection(group, index + 1))}
                {!normalizedQuery && workspaceGroups.length > WORKSPACE_PREVIEW_LIMIT && (
                  <Button
                    variant="secondary"
                    size="xs"
                    className="chat-page-rail-more chat-page-rail-more-workspaces"
                    onClick={() => setShowAllWorkspaces((current) => !current)}
                  >
                    {showsAllWorkspaces
                      ? t('chat.showFewerWorkspaces')
                      : t('chat.showMoreWorkspaces', { count: hiddenWorkspaceCount })}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
};
