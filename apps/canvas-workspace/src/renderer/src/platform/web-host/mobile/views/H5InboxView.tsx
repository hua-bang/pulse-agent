import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GLOBAL_CHAT_STORE_ID } from '../../../../../../shared/agent-chat';
import { formatPrimaryHostLabel, readOwnedHosts } from '../../primaryHost';
import type { WebHostAuthSession } from '../../types';
import type { H5SessionState } from '../attention';
import type { MobileApi } from '../workspaceSwitch';
import { H5DeviceSheet } from './H5DeviceSheet';
import {
  cleanDisplayText,
  formatRelativeTime,
  H5InboxGroupList,
  type H5InboxGroup,
} from './H5InboxGroupList';
import { H5NewSessionModal, type H5WorkspaceOption } from './H5NewSessionModal';
import { H5SearchOverlay, type H5SearchSessionItem } from './H5SearchOverlay';
import { useH5EnglishUi } from './useH5ViewHooks';

export interface H5InboxProps {
  visible: boolean;
  api: MobileApi;
  session: WebHostAuthSession;
  workspaces: readonly H5WorkspaceOption[];
  activeWorkspaceId: string;
  usesGlobalChat: boolean;
  canEdit: boolean;
  refreshTick: number;
  sessionState: (workspaceId: string, sessionId: string) => H5SessionState | undefined;
  onOpenSession: (workspaceId: string, sessionId: string) => void;
  onStartNewSession: (workspaceId: string, prompt: string) => Promise<boolean | void>;
  onOpenCanvas: (workspaceId: string) => void;
  onOpenSettings: () => void;
  onOpenTodaySheet?: () => void;
  onConnectDevice: () => void;
}

function resolveDeviceLabel(session: WebHostAuthSession): string {
  const owned = readOwnedHosts();
  const match = owned.find(
    (h) => h.endpoint.replace(/\/+$/, '') === session.endpoint.replace(/\/+$/, ''),
  );
  return match?.label || formatPrimaryHostLabel(session.endpoint);
}

export function H5InboxView({
  visible,
  api,
  session,
  workspaces,
  activeWorkspaceId,
  usesGlobalChat,
  canEdit,
  refreshTick,
  sessionState,
  onOpenSession,
  onStartNewSession,
  onOpenCanvas,
  onOpenSettings,
  onOpenTodaySheet,
  onConnectDevice,
}: H5InboxProps) {
  const [groups, setGroups] = useState<H5InboxGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [todayOnly, setTodayOnly] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const loadSeqRef = useRef(0);
  const en = useH5EnglishUi();

  const deviceLabel = useMemo(() => resolveDeviceLabel(session), [session, devicesOpen]);
  const globalLabel = en ? 'Pulse Agent' : '全局会话';

  const loadAllSessions = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const targets: Array<{ id: string; name: string; isGlobal: boolean }> = [];
    if (usesGlobalChat) {
      targets.push({ id: GLOBAL_CHAT_STORE_ID, name: globalLabel, isGlobal: true });
    }
    for (const ws of workspaces) {
      if ((!session.workspaceId || ws.id === session.workspaceId) && !api.requiresSignIn?.(ws.id)) {
        targets.push({ id: ws.id, name: ws.name, isGlobal: false });
      }
    }
    if (targets.length === 0) {
      setGroups([]);
      setLoadFailed(false);
      return;
    }
    setLoading(true);
    setLoadFailed(false);
    try {
      let failedCount = 0;
      const results = await Promise.all(
        targets.map(async (target) => {
          const scope = target.isGlobal
            ? { kind: 'global' as const }
            : { kind: 'workspace' as const, workspaceId: target.id };
          const res = await api.agent?.listSessions?.({ scope }).catch(() => null);
          if (!res?.ok) failedCount += 1;
          return {
            ...target,
            sessions: res?.ok && Array.isArray(res.sessions) ? res.sessions : [],
          };
        }),
      );
      if (seq !== loadSeqRef.current) return;
      setGroups(results);
      setLoadFailed(failedCount === targets.length);
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [api, globalLabel, session.workspaceId, usesGlobalChat, workspaces]);

  useEffect(() => {
    if (!visible) return;
    void loadAllSessions();
  }, [visible, refreshTick, loadAllSessions]);

  const hasAttention = useMemo(
    () =>
      groups.some((g) =>
        g.sessions.some((s) => {
          const st = sessionState(g.id, s.sessionId);
          return st === 'running' || st === 'approval' || st === 'reply';
        }),
      ),
    [groups, sessionState],
  );

  const visibleGroups = useMemo(() => {
    if (!todayOnly) {
      return groups.filter((g) => g.sessions.length > 0 || !g.isGlobal);
    }
    return groups
      .map((g) => ({
        ...g,
        sessions: g.sessions.filter((s) => {
          const st = sessionState(g.id, s.sessionId);
          return st === 'running' || st === 'approval' || st === 'reply';
        }),
      }))
      .filter((g) => g.sessions.length > 0);
  }, [groups, sessionState, todayOnly]);

  const flatSearchItems = useMemo<H5SearchSessionItem[]>(() => {
    const out: H5SearchSessionItem[] = [];
    for (const g of groups) {
      for (const s of g.sessions) {
        const preview = cleanDisplayText(s.preview);
        const title =
          cleanDisplayText(s.title) || preview || (en ? 'Untitled conversation' : '未命名会话');
        out.push({
          workspaceId: g.id,
          workspaceName: g.name,
          sessionId: s.sessionId,
          title,
          preview,
          timeLabel: formatRelativeTime(s, en),
        });
      }
    }
    return out;
  }, [en, groups]);

  return (
    <>
      <div className="pulse-h5-inbox" data-h5-inbox hidden={!visible}>
        <header className="pulse-h5-inbox-topbar">
          <button
            type="button"
            className="pulse-h5-inbox-logo-btn"
            aria-label="Pulse Canvas"
            onClick={() => {
              scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
              void loadAllSessions();
            }}
          >
            <img
              src="/icon.png"
              alt="Pulse"
              className="pulse-h5-inbox-logo-img"
              draggable={false}
            />
          </button>

          <button
            type="button"
            className="pulse-h5-device-pill"
            data-h5-device-pill
            aria-haspopup="dialog"
            onClick={() => setDevicesOpen(true)}
          >
            <span className="pulse-h5-device-pill-icon" aria-hidden="true">
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="4" width="18" height="12" rx="2" />
                <path d="M2 20h20" />
              </svg>
              <span className="pulse-h5-device-status-dot" />
            </span>
            <span className="pulse-h5-device-pill-label">{deviceLabel}</span>
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>

          <div className="pulse-h5-inbox-twin">
            <button
              type="button"
              className={`pulse-h5-inbox-icon-btn${todayOnly ? ' is-active' : ''}`}
              data-h5-inbox-filter
              aria-pressed={todayOnly}
              aria-label={en ? 'Filter active tasks' : '筛选待关注任务'}
              onClick={() => setTodayOnly((prev) => !prev)}
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              >
                <path d="M4 6h16M7 12h10M10 18h4" />
              </svg>
              {hasAttention ? (
                <span className="pulse-h5-inbox-badge-dot" aria-hidden="true" />
              ) : null}
            </button>
            <button
              type="button"
              className="pulse-h5-inbox-icon-btn"
              data-h5-inbox-settings
              aria-label={en ? 'Settings' : '连接与设置'}
              onClick={onOpenSettings}
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>
          </div>
        </header>

        {todayOnly ? (
          <div className="pulse-h5-inbox-filter-banner">
            <span>{en ? 'Active & pending approvals' : '仅看进行中与待审批'}</span>
            <span className="pulse-h5-inbox-filter-actions">
              {onOpenTodaySheet ? (
                <button
                  type="button"
                  className="pulse-h5-inbox-link-btn"
                  onClick={onOpenTodaySheet}
                >
                  {en ? 'Today' : '今日动态'}
                </button>
              ) : null}
              <button
                type="button"
                className="pulse-h5-inbox-link-btn"
                onClick={() => setTodayOnly(false)}
              >
                {en ? 'Show all' : '显示全部'}
              </button>
            </span>
          </div>
        ) : null}

        <div className="pulse-h5-inbox-scroll" ref={scrollRef}>
          {loading && groups.length === 0 ? (
            <div className="pulse-h5-inbox-empty">
              {en ? 'Loading conversations…' : '正在加载会话…'}
            </div>
          ) : loadFailed && visibleGroups.length === 0 ? (
            <div className="pulse-h5-inbox-empty">
              <p>{en ? 'Could not load conversations.' : '会话加载失败，请检查网络连接'}</p>
              <button
                type="button"
                className="pulse-h5-inbox-canvas-chip"
                onClick={() => void loadAllSessions()}
              >
                {en ? 'Retry' : '重试'}
              </button>
            </div>
          ) : visibleGroups.length === 0 ? (
            <div className="pulse-h5-inbox-empty">
              {todayOnly
                ? en
                  ? 'No active tasks or pending approvals'
                  : '当前没有进行中或待审批任务'
                : en
                  ? 'No conversations yet. Tap + below to start.'
                  : '暂无会话，点击下方按钮开始新对话'}
            </div>
          ) : (
            <H5InboxGroupList
              groups={visibleGroups}
              collapsed={collapsed}
              en={en}
              sessionState={sessionState}
              onToggleGroup={(groupId) =>
                setCollapsed((prev) => ({ ...prev, [groupId]: !prev[groupId] }))
              }
              onOpenCanvas={onOpenCanvas}
              onOpenSession={onOpenSession}
            />
          )}
        </div>

        <div className="pulse-h5-inbox-bottom">
          {canEdit ? (
            <button
              type="button"
              className="pulse-h5-inbox-new-cta"
              data-h5-inbox-new
              onClick={() => setNewOpen(true)}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
              <span className="pulse-h5-inbox-new-label">
                {en ? `New on ${deviceLabel}` : `在 ${deviceLabel} 新建`}
              </span>
            </button>
          ) : null}
          <button
            type="button"
            className="pulse-h5-inbox-search-fab"
            data-h5-inbox-search
            aria-label={en ? 'Search conversations' : '搜索会话'}
            onClick={() => setSearchOpen(true)}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
          </button>
        </div>
      </div>

      <H5DeviceSheet
        open={devicesOpen}
        session={session}
        onClose={() => setDevicesOpen(false)}
        onConnectDevice={onConnectDevice}
      />

      <H5NewSessionModal
        open={newOpen}
        deviceLabel={deviceLabel}
        senderName={session.senderName}
        workspaces={workspaces}
        defaultWorkspaceId={activeWorkspaceId || GLOBAL_CHAT_STORE_ID}
        onClose={() => setNewOpen(false)}
        onOpenDevices={() => setDevicesOpen(true)}
        onOpenSettings={onOpenSettings}
        onSubmit={async (workspaceId, prompt) => {
          const ok = await onStartNewSession(workspaceId, prompt);
          if (ok !== false) setNewOpen(false);
        }}
      />

      <H5SearchOverlay
        open={searchOpen}
        items={flatSearchItems}
        onClose={() => setSearchOpen(false)}
        onSelect={onOpenSession}
      />
    </>
  );
}
