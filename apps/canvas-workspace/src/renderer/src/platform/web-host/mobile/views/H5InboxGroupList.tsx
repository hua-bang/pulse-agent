import type { AgentSessionInfo } from '../../../../../../shared/agent-chat';
import type { H5SessionState } from '../attention';

export interface H5InboxGroup {
  id: string;
  name: string;
  isGlobal: boolean;
  sessions: AgentSessionInfo[];
}

export function cleanDisplayText(value = ''): string {
  return value
    .replace(/@\[([^\]]*)(\]|$)/g, (_, marker: string, end: string) => {
      const idx = marker.indexOf('|');
      return end && idx >= 0 ? marker.slice(idx + 1) : '…';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatRelativeTime(session: AgentSessionInfo, en: boolean): string {
  const ts = session.updatedAt ?? (Date.parse(session.date) || 0);
  if (!ts) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 5) return en ? 'now' : '刚刚';
  if (diffMin < 60) return en ? `${diffMin}m` : `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return en ? `${diffHr}h` : `${diffHr}小时前`;
  const diffDay = Math.floor(diffHr / 24);
  return en ? `${diffDay}d` : `${diffDay}天前`;
}

export interface H5InboxGroupListProps {
  groups: readonly H5InboxGroup[];
  collapsed: Readonly<Record<string, boolean>>;
  en: boolean;
  sessionState: (workspaceId: string, sessionId: string) => H5SessionState | undefined;
  onToggleGroup: (groupId: string) => void;
  onOpenCanvas: (workspaceId: string) => void;
  onOpenSession: (workspaceId: string, sessionId: string) => void;
}

export function H5InboxGroupList({
  groups,
  collapsed,
  en,
  sessionState,
  onToggleGroup,
  onOpenCanvas,
  onOpenSession,
}: H5InboxGroupListProps) {
  return (
    <>
      {groups.map((group) => {
        const isCollapsed = Boolean(collapsed[group.id]);
        return (
          <section key={group.id} className="pulse-h5-inbox-group" data-h5-inbox-group={group.id}>
            <div className="pulse-h5-inbox-group-head">
              <button
                type="button"
                className="pulse-h5-inbox-group-toggle"
                aria-expanded={!isCollapsed}
                onClick={() => onToggleGroup(group.id)}
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  {group.isGlobal ? (
                    <path d="M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2z" />
                  ) : (
                    <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                  )}
                </svg>
                <span className="pulse-h5-inbox-group-name">{group.name}</span>
              </button>

              <div className="pulse-h5-inbox-group-right">
                {!group.isGlobal ? (
                  <button
                    type="button"
                    className="pulse-h5-inbox-canvas-chip"
                    data-h5-inbox-canvas={group.id}
                    onClick={() => onOpenCanvas(group.id)}
                  >
                    {en ? 'Canvas' : '画布'}
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`pulse-h5-inbox-chevron${isCollapsed ? ' is-collapsed' : ''}`}
                  aria-label={isCollapsed ? (en ? 'Expand' : '展开') : en ? 'Collapse' : '收起'}
                  onClick={() => onToggleGroup(group.id)}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>
              </div>
            </div>

            {!isCollapsed
              ? group.sessions.map((item) => {
                  const st = sessionState(group.id, item.sessionId);
                  const isUnread = st === 'running' || st === 'approval' || st === 'reply';
                  const title =
                    cleanDisplayText(item.title) ||
                    cleanDisplayText(item.preview) ||
                    (en ? 'Untitled conversation' : '未命名会话');
                  return (
                    <button
                      key={item.sessionId}
                      type="button"
                      className={`pulse-h5-inbox-row${isUnread ? ' is-unread' : ''}`}
                      data-h5-inbox-session={item.sessionId}
                      onClick={() => onOpenSession(group.id, item.sessionId)}
                    >
                      <span className="pulse-h5-inbox-row-title">{title}</span>
                      {st === 'approval' ? (
                        <span className="pulse-h5-inbox-row-approval">
                          {en ? 'Approve' : '待审批'}
                        </span>
                      ) : st === 'running' || st === 'reply' ? (
                        <span
                          className="pulse-h5-inbox-row-dot"
                          aria-label={
                            st === 'reply'
                              ? en
                                ? 'Needs reply'
                                : '待回复'
                              : en
                                ? 'Active'
                                : '进行中'
                          }
                        />
                      ) : (
                        <span className="pulse-h5-inbox-row-time">
                          {formatRelativeTime(item, en)}
                        </span>
                      )}
                    </button>
                  );
                })
              : null}
          </section>
        );
      })}
    </>
  );
}
