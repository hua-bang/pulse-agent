import {
  ArrowSquareOut,
  CheckCircle,
  ClockClockwise,
  Pause,
  Play,
  Trash,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '../../../components/ui';
import type {
  DutyInboxItem,
  DutyQuietLog,
  DutyTrigger,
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
  onOpenSession?: (workspaceId: string, sessionId: string) => void;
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
  const [quietCount, setQuietCount] = useState<number>(initialData?.quietCountToday ?? 0);
  const [quietLogs, setQuietLogs] = useState<DutyQuietLog[]>(initialData?.quietLogs ?? []);
  const [triggers, setTriggers] = useState<DutyTrigger[]>(initialData?.triggers ?? []);
  const [quietOpen, setQuietOpen] = useState(false);

  const load = useCallback(async () => {
    if (initialData) return;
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
      setQuietCount(typeof inboxRes.quietCountToday === 'number' ? inboxRes.quietCountToday : 0);
      setQuietLogs(Array.isArray(inboxRes.quietLogs) ? inboxRes.quietLogs : []);
    }
    if (trigRes?.ok) {
      setTriggers(Array.isArray(trigRes.triggers) ? trigRes.triggers : []);
    }
  }, [initialData]);

  useEffect(() => {
    void load();
  }, [load]);

  const resolveItem = async (id: string, actionId?: string) => {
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
      body: JSON.stringify(actionId ? { actionId } : { note: '已确认处理' }),
    }).catch(() => undefined);
    void load();
  };

  const runTrigger = async (id: string) => {
    const session = readActiveVpsSession();
    if (!session) return;
    await fetch(`${session.endpoint}/v1/triggers/${encodeURIComponent(id)}/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}` },
    }).catch(() => undefined);
    void load();
  };

  const toggleTrigger = async (t: DutyTrigger) => {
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

  if (items.length === 0 && triggers.length === 0 && quietCount === 0) {
    return null;
  }

  const needs = items.filter((i) => i.bucket === 'needs-you');
  const handled = items.filter((i) => i.bucket === 'handled').slice(0, 5);

  return (
    <section className="scheduled-activity">
      <div className="scheduled-activity__quiet">
        <span>今日静默巡检 {quietCount} 次 · 0 Token</span>
        <Button size="xs" onClick={() => setQuietOpen((v) => !v)}>
          {quietOpen ? '收起明细' : '明细'}
        </Button>
      </div>
      {quietOpen && (
        <div className="scheduled-activity__quiet-list">
          {quietLogs.length > 0 ? (
            quietLogs.slice(0, 6).map((l, idx) => (
              <div key={`${l.triggerId}-${idx}`} className="scheduled-activity__quiet-row">
                <span>{formatClock(l.at)}</span>
                <span>
                  {l.title} · {l.detail}
                </span>
              </div>
            ))
          ) : (
            <div className="scheduled-activity__quiet-row">暂无静默巡检记录</div>
          )}
        </div>
      )}

      {(needs.length > 0 || handled.length > 0) && (
        <div className="scheduled-activity__block">
          <div className="scheduled-digest__heading">
            <h2>动态收件箱{needs.length > 0 ? ` · ${needs.length} 项待拍板` : ''}</h2>
          </div>
          <div className="scheduled-activity__inbox-grid">
            {needs.map((item) => (
              <article key={item.id} className="scheduled-activity__card">
                <div className="scheduled-activity__card-head">
                  <span className="scheduled-activity__pill is-warn">{item.sourceLabel}</span>
                  <span className="scheduled-activity__meta">
                    {item.workspaceId} · {formatClock(item.createdAt)}
                  </span>
                </div>
                <strong className="scheduled-activity__title">{item.title}</strong>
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
                        标记已处理
                      </Button>
                    )}
                  </div>
                  {item.sessionId && (
                    <Button
                      size="xs"
                      className="scheduled-page__result-link"
                      onClick={() => onOpenSession?.(item.workspaceId, item.sessionId!)}
                    >
                      展开细聊
                      <ArrowSquareOut size={12} />
                    </Button>
                  )}
                </div>
              </article>
            ))}
            {handled.map((item) => (
              <article key={item.id} className="scheduled-activity__card is-handled">
                <div className="scheduled-activity__card-head">
                  <span className="scheduled-activity__pill is-ok">{item.sourceLabel}</span>
                  <span className="scheduled-activity__meta">
                    {item.workspaceId} · {formatClock(item.createdAt)}
                  </span>
                </div>
                <strong className="scheduled-activity__title">{item.title}</strong>
                <div className="scheduled-activity__actions">
                  <span className="scheduled-activity__ok">
                    <CheckCircle size={12} weight="fill" />
                    {item.resolvedNote || '已自动处理'}
                  </span>
                  {item.sessionId && (
                    <Button
                      size="xs"
                      className="scheduled-page__result-link"
                      onClick={() => onOpenSession?.(item.workspaceId, item.sessionId!)}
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
            <h2>自动巡检与回访</h2>
          </div>
          <ul className="scheduled-page__list">
            {triggers.map((t) => (
              <li key={t.id} className="scheduled-page__row">
                <div className="scheduled-page__row-main">
                  <span
                    className={`scheduled-page__status ${t.enabled ? 'scheduled-page__status--enabled' : ''}`}
                  />
                  <div className="scheduled-page__row-copy">
                    <div className="scheduled-activity__row-head">
                      <strong>{t.title}</strong>
                      <span className="scheduled-activity__pill">
                        {t.kind === 'heartbeat' ? 'Heartbeat' : '自注册回访'}
                      </span>
                    </div>
                    <small>
                      {t.lastDetail || (t.status === 'completed' ? '已完成' : '等待探测')}
                    </small>
                  </div>
                  <div className="scheduled-page__meta">
                    <span>每 {t.intervalMinutes} 分钟</span>
                    <small>{t.workspaceId}</small>
                  </div>
                  <div className="scheduled-page__last-run">
                    <Button
                      size="xs"
                      className="scheduled-page__result-link"
                      onClick={() =>
                        onOpenSession?.(
                          t.workspaceId,
                          t.lastSessionId || t.sessionId || `trg-${t.id}`,
                        )
                      }
                    >
                      进入对话
                      <ArrowSquareOut size={12} />
                    </Button>
                  </div>
                </div>
                <div className="scheduled-page__actions">
                  <Button
                    variant="icon"
                    size="sm"
                    aria-label="立即探测"
                    title="立即探测"
                    onClick={() => void runTrigger(t.id)}
                  >
                    <Play size={15} />
                  </Button>
                  <Button
                    variant="icon"
                    size="sm"
                    aria-label={t.enabled ? '暂停' : '启用'}
                    title={t.enabled ? '暂停' : '启用'}
                    onClick={() => void toggleTrigger(t)}
                  >
                    {t.enabled ? <Pause size={15} /> : <ClockClockwise size={15} />}
                  </Button>
                  <Button
                    variant="icon"
                    size="sm"
                    className="scheduled-page__delete"
                    aria-label="删除"
                    title="删除"
                    onClick={() => void deleteTrigger(t.id)}
                  >
                    <Trash size={15} />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
};
