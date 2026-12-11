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
