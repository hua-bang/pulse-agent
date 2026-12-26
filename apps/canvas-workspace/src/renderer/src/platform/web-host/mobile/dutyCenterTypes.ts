import type { ScheduledTask } from '../../../../../shared/scheduled';

export interface DutyInboxAction {
  id: string;
  label: string;
  prompt: string;
  primary?: boolean;
}

export interface DutyInboxItem {
  id: string;
  bucket: 'needs-you' | 'handled';
  source: 'heartbeat' | 'followup' | 'scheduled' | 'webhook';
  sourceLabel: string;
  workspaceId: string;
  sessionId?: string;
  title: string;
  summary: string;
  createdAt: number;
  resolvedNote?: string;
  actions?: DutyInboxAction[];
}

export interface DutyQuietLog {
  at: number;
  triggerId: string;
  title: string;
  detail: string;
}

export interface DutyTrigger {
  id: string;
  kind: 'heartbeat' | 'followup';
  title: string;
  prompt: string;
  workspaceId: string;
  sessionId?: string;
  lastSessionId?: string;
  intervalMinutes: number;
  enabled: boolean;
  lastDetail?: string;
  lastError?: string;
  status: 'idle' | 'running' | 'completed' | 'expired';
}

export interface DutyChatTarget {
  workspaceId: string;
  sessionId?: string;
  title: string;
}

export interface MobileDutyCenterHandle {
  setVisible: (visible: boolean) => void;
  isOpen: () => boolean;
  refresh: () => Promise<void>;
  destroy: () => void;
}

export function formatScheduledCadence(task: ScheduledTask): string {
  if (task.schedule.kind === 'daily') return `每天 ${task.schedule.timeOfDay}`;
  if (task.schedule.kind === 'weekly') return `每周 ${task.schedule.timeOfDay}`;
  return `每 ${task.schedule.intervalMinutes} 分钟`;
}

export function formatTriggerCadence(trigger: DutyTrigger): string {
  if (!trigger.enabled) return '已暂停';
  if (trigger.kind === 'followup') {
    if (trigger.status === 'completed') return '一次性跟进 · 已完成';
    return '一次性跟进 · 完成后自动结束';
  }
  return `每 ${trigger.intervalMinutes} 分钟看一眼`;
}

export function escapeDutyHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatDutyShortTime(ts: number): string {
  const d = new Date(ts);
  const date = d.toDateString() === new Date().toDateString() ? '' : `${d.getMonth() + 1}/${d.getDate()} `;
  return `${date}${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export async function fetchDutyDaemonJson<T>(
  session: { endpoint: string; token: string },
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; body: T }> {
  const res = await fetch(`${session.endpoint}${path}`, {
    signal: AbortSignal.timeout(30_000),
    ...init,
    headers: {
      Authorization: `Bearer ${session.token}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  const body = await res.json();
  return { ok: res.ok && body?.ok === true, body };
}
