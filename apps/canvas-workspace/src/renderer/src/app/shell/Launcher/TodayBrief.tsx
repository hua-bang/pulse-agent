import { useCallback, useEffect, useState } from 'react';
import { Button } from '../../../components/ui';
import type { DutyInboxItem, DutyTrigger } from '../../../platform/web-host/mobile/dutyCenter';
import { WEB_HOST_STORAGE_KEY, type WebHostAuthSession } from '../../../platform/web-host/types';

export interface TodayBriefData {
  items: DutyInboxItem[];
  triggers: DutyTrigger[];
}

interface Props {
  active: boolean;
  initialData?: TodayBriefData;
  onOpenScheduled?: () => void;
  onOpenItemSession?: (workspaceId: string, sessionId: string, title: string) => void;
}

function readActiveVpsSession(): Pick<WebHostAuthSession, 'endpoint' | 'token' | 'role'> | null {
  try {
    const raw = window.localStorage.getItem(WEB_HOST_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WebHostAuthSession>;
    if (typeof parsed.endpoint !== 'string' || typeof parsed.token !== 'string') return null;
    return {
      endpoint: parsed.endpoint.replace(/\/+$/, ''),
      token: parsed.token,
      role: parsed.role ?? 'admin',
    };
  } catch {
    return null;
  }
}

/**
 * Minimal "Today" brief on the desktop Home (Launcher) page.
 * Renders above Recent workspaces only when active watches or pending items exist,
 * keeping the launcher pure and distraction-free otherwise.
 */
export const TodayBrief = ({ active, initialData, onOpenScheduled, onOpenItemSession }: Props) => {
  const [items, setItems] = useState<DutyInboxItem[]>(initialData?.items ?? []);
  const [triggers, setTriggers] = useState<DutyTrigger[]>(initialData?.triggers ?? []);
  const [localScheduledCount, setLocalScheduledCount] = useState<number>(0);

  const load = useCallback(async () => {
    if (initialData) return;
    const localSchedPromise = window.canvasWorkspace?.scheduled
      ?.list?.()
      .then((res) => (res?.ok && Array.isArray(res.tasks) ? res.tasks.filter((t) => t.enabled).length : 0))
      .catch(() => 0);

    const desktopProactive = window.canvasWorkspace?.proactive;
    if (desktopProactive) {
      const [inboxRes, trigRes, localCount] = await Promise.all([
        desktopProactive.listInbox().catch(() => null),
        desktopProactive.listTriggers().catch(() => null),
        localSchedPromise ?? Promise.resolve(0),
      ]);
      if (inboxRes?.ok) setItems(Array.isArray(inboxRes.items) ? inboxRes.items : []);
      if (trigRes?.ok) setTriggers(Array.isArray(trigRes.triggers) ? trigRes.triggers : []);
      setLocalScheduledCount(localCount ?? 0);
      return;
    }

    const session = readActiveVpsSession();
    if (!session || session.role !== 'admin') {
      const count = (await localSchedPromise) ?? 0;
      setLocalScheduledCount(count);
      return;
    }

    const headers = { Authorization: `Bearer ${session.token}` };
    const [inboxRes, trigRes, localCount] = await Promise.all([
      fetch(`${session.endpoint}/v1/inbox`, { headers })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch(`${session.endpoint}/v1/triggers`, { headers })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      localSchedPromise ?? Promise.resolve(0),
    ]);
    if (inboxRes?.ok) setItems(Array.isArray(inboxRes.items) ? inboxRes.items : []);
    if (trigRes?.ok) setTriggers(Array.isArray(trigRes.triggers) ? trigRes.triggers : []);
    setLocalScheduledCount(localCount ?? 0);
  }, [initialData]);

  useEffect(() => {
    if (!active) return;
    void load();
  }, [active, load]);

  const dismissItem = async (id: string, actionId?: string) => {
    const desktopProactive = window.canvasWorkspace?.proactive;
    if (desktopProactive) {
      await desktopProactive
        .resolveInbox(id, actionId ? { actionId } : { note: '已确认' })
        .catch(() => undefined);
      void load();
      return;
    }
    const session = readActiveVpsSession();
    if (!session) {
      setItems((prev) => prev.map((i) => (i.id === id ? { ...i, bucket: 'handled' } : i)));
      return;
    }
    await fetch(`${session.endpoint}/v1/inbox/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(actionId ? { actionId } : { note: '已确认' }),
    }).catch(() => undefined);
    void load();
  };

  const pending = items.filter((i) => i.bucket === 'needs-you').slice(0, 3);
  const activeWatches = triggers.filter((t) => t.enabled).length + localScheduledCount;

  if (pending.length === 0 && activeWatches === 0) return null;

  return (
    <section className="launcher__section launcher__section--today" aria-labelledby="launcher-today">
      <div className="launcher__section-header">
        <h2 id="launcher-today" className="launcher__section-title">Today</h2>
        {onOpenScheduled && (
          <Button size="xs" className="launcher__view-all" onClick={onOpenScheduled}>
            {activeWatches > 0 ? `${activeWatches} 在跟进 · 查看全部` : '查看全部'}
          </Button>
        )}
      </div>

      {pending.length === 0 ? (
        <button
          type="button"
          className="launcher__today-calm"
          onClick={onOpenScheduled}
        >
          <span className="launcher__today-dot is-calm" />
          <span className="launcher__today-calm-text">
            今天一切安静，Pulse 正在后台帮你盯着 {activeWatches} 件事
          </span>
          <span className="launcher__today-calm-link">查看在跟进 →</span>
        </button>
      ) : (
        <div className="launcher__today-list">
          {pending.map((item) => {
            const primaryAction = item.actions?.find((a) => a.primary) ?? item.actions?.[0];
            return (
              <article key={item.id} className="launcher__today-row">
                <div className="launcher__today-copy">
                  <div className="launcher__today-title-line">
                    <span className="launcher__today-dot" />
                    <span className="launcher__today-title">{item.title}</span>
                  </div>
                  {item.summary && <p className="launcher__today-summary">{item.summary}</p>}
                </div>
                <div className="launcher__today-actions">
                  {primaryAction ? (
                    <Button
                      variant="primary"
                      size="xs"
                      onClick={() => void dismissItem(item.id, primaryAction.id)}
                    >
                      {primaryAction.label}
                    </Button>
                  ) : null}
                  {item.sessionId && onOpenItemSession ? (
                    <Button
                      size="xs"
                      onClick={() => onOpenItemSession(item.workspaceId, item.sessionId!, item.title)}
                    >
                      继续聊
                    </Button>
                  ) : null}
                  <Button size="xs" onClick={() => void dismissItem(item.id)}>
                    知道了
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};
