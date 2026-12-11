import {
  ArrowSquareOut,
  CheckCircle,
  Pause,
  Play,
  Trash,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '../../../components/ui';
import {
  formatTriggerCadence,
  type DutyInboxItem,
  type DutyQuietLog,
  type DutyTrigger,
} from '../../../platform/web-host/mobile/dutyCenter';
import { WEB_HOST_STORAGE_KEY, type WebHostAuthSession } from '../../../platform/web-host/types';

export interface ActivityInboxPanelData {
  items: DutyInboxItem[];
  quietCountToday: number;
  quietLogs: DutyQuietLog[];
  triggers: DutyTrigger[];
}

interface Props {
  /** Optional preloaded data (for tests or preview harnesses). */
  initialData?: ActivityInboxPanelData;
  onOpenSession?: (workspaceId: string, sessionId: string, title?: string) => void;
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

function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export const ActivityInboxPanel = ({ initialData, onOpenSession }: Props) => {
  const [items, setItems] = useState<DutyInboxItem[]>(initialData?.items ?? []);
  const [triggers, setTriggers] = useState<DutyTrigger[]>(initialData?.triggers ?? []);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [techIds, setTechIds] = useState<Set<string>>(() => new Set());

  const load = useCallback(async () => {
    if (initialData) return;
    const desktopProactive = window.canvasWorkspace?.proactive;
    if (desktopProactive) {
      const [inboxRes, trigRes] = await Promise.all([
        desktopProactive.listInbox().catch(() => null),
        desktopProactive.listTriggers().catch(() => null),
      ]);
      if (inboxRes?.ok) setItems(Array.isArray(inboxRes.items) ? inboxRes.items : []);
      if (trigRes?.ok) setTriggers(Array.isArray(trigRes.triggers) ? trigRes.triggers : []);
      return;
    }
    const session = readActiveVpsSession();
    if (!session || session.role !== 'admin') return;
    const headers = { Authorization: `Bearer ${session.token}` };
    const [inboxRes, trigRes] = await Promise.all([
      fetch(`${session.endpoint}/v1/inbox`, { headers })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch(`${session.endpoint}/v1/triggers`, { headers })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);
    if (inboxRes?.ok) {
      setItems(Array.isArray(inboxRes.items) ? inboxRes.items : []);
    }
    if (trigRes?.ok) {
      setTriggers(Array.isArray(trigRes.triggers) ? trigRes.triggers : []);
    }
  }, [initialData]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleTech = (id: string) => {
    setTechIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const resolveItem = async (id: string, actionId?: string) => {
    const desktopProactive = window.canvasWorkspace?.proactive;
    if (desktopProactive) {
      await desktopProactive.resolveInbox(id, actionId ? { actionId } : { note: '已确认' }).catch(() => undefined);
      void load();
      return;
    }
    const session = readActiveVpsSession();
    if (!session) {
      setItems((prev) =>
        prev.map((i) =>
          i.id === id ? { ...i, bucket: 'handled', resolvedNote: '已处理', actions: undefined } : i,
        ),
      );
      return;
    }
    await fetch(`${session.endpoint}/v1/inbox/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(actionId ? { actionId } : { note: '已确认' }),
    }).catch(() => undefined);
    void load();
  };

  const runTrigger = async (id: string) => {
    const desktopProactive = window.canvasWorkspace?.proactive;
    if (desktopProactive) {
      await desktopProactive.runTrigger(id).catch(() => undefined);
      void load();
      return;
    }
    const session = readActiveVpsSession();
    if (!session) return;
    await fetch(`${session.endpoint}/v1/triggers/${encodeURIComponent(id)}/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}` },
    }).catch(() => undefined);
    void load();
  };

  const toggleTrigger = async (t: DutyTrigger) => {
    const desktopProactive = window.canvasWorkspace?.proactive;
    if (desktopProactive) {
      await desktopProactive.patchTrigger(t.id, { enabled: !t.enabled }).catch(() => undefined);
      void load();
      return;
    }
    const session = readActiveVpsSession();
    if (!session) {
      setTriggers((prev) => prev.map((x) => (x.id === t.id ? { ...x, enabled: !x.enabled } : x)));
      return;
    }
    await fetch(`${session.endpoint}/v1/triggers/${encodeURIComponent(t.id)}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !t.enabled }),
    }).catch(() => undefined);
    void load();
  };

  const deleteTrigger = async (id: string) => {
    const desktopProactive = window.canvasWorkspace?.proactive;
    if (desktopProactive) {
      await desktopProactive.deleteTrigger(id).catch(() => undefined);
      void load();
      return;
    }
    const session = readActiveVpsSession();
    if (!session) {
      setTriggers((prev) => prev.filter((x) => x.id !== id));
      return;
    }
    await fetch(`${session.endpoint}/v1/triggers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${session.token}` },
    }).catch(() => undefined);
    void load();
  };

  if (items.length === 0 && triggers.length === 0) {
    return null;
  }

  const needs = items.filter((i) => i.bucket === 'needs-you');
  const handled = items.filter((i) => i.bucket === 'handled').slice(0, 5);

  return (
    <section className="scheduled-activity">
      {(needs.length > 0 || handled.length > 0) && (
        <div className="scheduled-activity__block">
          <div className="scheduled-digest__heading">
            <h2>今日{needs.length > 0 ? ` · ${needs.length} 项待拍板` : ''}</h2>
          </div>
          <div className="scheduled-activity__inbox-grid">
            {needs.map((item) => (
              <article key={item.id} className="scheduled-activity__card">
                <div className="scheduled-activity__card-head">
                  <strong className="scheduled-activity__title">{item.title}</strong>
                  <span className="scheduled-activity__meta">{formatClock(item.createdAt)}</span>
                </div>
                <p className="scheduled-activity__summary">{item.summary}</p>
                <div className="scheduled-activity__actions">
                  <div className="scheduled-activity__btn-row">
                    {item.actions && item.actions.length > 0 ? (
                      item.actions.map((a) => (
                        <Button
                          key={a.id}
                          variant={a.primary ? 'primary' : undefined}
                          size="xs"
                          onClick={() => void resolveItem(item.id, a.id)}
                        >
                          {a.label}
                        </Button>
                      ))
                    ) : (
                      <Button variant="primary" size="xs" onClick={() => void resolveItem(item.id)}>
                        知道了
                      </Button>
                    )}
                  </div>
                  {item.sessionId && (
                    <Button
                      size="xs"
                      className="scheduled-page__result-link"
                      onClick={() => onOpenSession?.(item.workspaceId, item.sessionId!, item.title)}
                    >
                      继续聊
                      <ArrowSquareOut size={12} />
                    </Button>
                  )}
                </div>
              </article>
            ))}
            {handled.map((item) => (
              <article key={item.id} className="scheduled-activity__card is-handled">
                <div className="scheduled-activity__card-head">
                  <strong className="scheduled-activity__title">{item.title}</strong>
                  <span className="scheduled-activity__meta">{formatClock(item.createdAt)}</span>
                </div>
                <div className="scheduled-activity__actions">
                  <span className="scheduled-activity__ok">
                    <CheckCircle size={12} weight="fill" />
                    {item.resolvedNote || '已处理'}
                  </span>
                  {item.sessionId && (
                    <Button
                      size="xs"
                      className="scheduled-page__result-link"
                      onClick={() => onOpenSession?.(item.workspaceId, item.sessionId!, item.title)}
                    >
                      查看记录
                      <ArrowSquareOut size={12} />
                    </Button>
                  )}
                </div>
              </article>
            ))}
          </div>
        </div>
      )}

      {triggers.length > 0 && (
        <div className="scheduled-activity__block">
          <div className="scheduled-digest__heading">
            <h2>在跟进的事</h2>
          </div>
          <ul className="scheduled-page__list">
            {triggers.map((t) => {
              const isOpen = expandedIds.has(t.id);
              const showTech = techIds.has(t.id);
              const sessionTarget = t.lastSessionId || t.sessionId;
              return (
                <li key={t.id} className="scheduled-activity__watch-item">
                  <div className={`scheduled-activity__watch-row${t.enabled ? '' : ' is-paused'}`}>
                    <button
                      type="button"
                      className="scheduled-activity__expand"
                      onClick={() => toggleExpanded(t.id)}
                    >
                      <span className={`scheduled-page__status${t.enabled ? ' scheduled-page__status--enabled' : ''}`} />
                      <div className="scheduled-page__row-copy">
                        <strong>{t.title}</strong>
                        <small>{formatTriggerCadence(t)}</small>
                      </div>
                    </button>
                    <div className="scheduled-activity__row-ops">
                      <Button size="xs" onClick={() => void runTrigger(t.id)}>
                        看一眼
                      </Button>
                      {sessionTarget && (
                        <Button
                          size="xs"
                          className="scheduled-page__result-link"
                          onClick={() => onOpenSession?.(t.workspaceId, sessionTarget, t.title)}
                        >
                          继续聊
                        </Button>
                      )}
                      <Button
                        variant="icon"
                        size="xs"
                        aria-label={t.enabled ? '暂停' : '恢复'}
                        onClick={() => void toggleTrigger(t)}
                      >
                        {t.enabled ? <Pause size={14} /> : <Play size={14} />}
                      </Button>
                      <Button
                        variant="icon"
                        size="xs"
                        aria-label="删除"
                        onClick={() => void deleteTrigger(t.id)}
                      >
                        <Trash size={14} />
                      </Button>
                    </div>
                  </div>
                  {isOpen && (
                    <div className="scheduled-activity__plan">
                      <div className="scheduled-activity__plan-label">Pulse 的执行说明</div>
                      <p className="scheduled-activity__summary">
                        {t.prompt || '状态发生变化时在对话里提醒你。'}
                      </p>
                      <button
                        type="button"
                        className="scheduled-activity__link"
                        onClick={() => toggleTech(t.id)}
                      >
                        {showTech ? '收起技术细节' : '查看技术细节'}
                      </button>
                      {showTech && (
                        <div className="scheduled-activity__tech">
                          {`${t.kind === 'heartbeat' ? '周期巡检' : '一次性跟进'} · 间隔 ${t.intervalMinutes} 分钟 · ${t.lastError ? `最近异常: ${t.lastError}` : t.lastDetail || '等待下一次检查'}`}
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
};
