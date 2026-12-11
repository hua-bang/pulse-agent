export type ProactiveInboxBucket = 'needs-you' | 'handled';
export type ProactiveInboxSource = 'heartbeat' | 'followup' | 'scheduled' | 'webhook';

export interface ProactiveInboxAction {
  id: string;
  label: string;
  prompt: string;
  primary?: boolean;
}

export interface ProactiveInboxItem {
  id: string;
  bucket: ProactiveInboxBucket;
  source: ProactiveInboxSource;
  sourceLabel: string;
  workspaceId: string;
  sessionId?: string;
  triggerId?: string;
  title: string;
  summary: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt?: number;
  resolvedNote?: string;
  actions?: ProactiveInboxAction[];
}

export interface ProactiveQuietLog {
  at: number;
  triggerId: string;
  title: string;
  detail: string;
}

export type ProactiveTriggerKind = 'heartbeat' | 'followup';

export type ProactiveTriggerProbe =
  | {
      kind: 'http';
      url: string;
      method?: 'GET' | 'HEAD';
      headers?: Record<string, string>;
      mode: 'on_change' | 'on_error' | 'match_regex';
      matchRegex?: string;
      timeoutMs?: number;
    }
  | {
      kind: 'command';
      file: string;
      args?: string[];
      cwd?: string;
      mode: 'on_nonzero' | 'on_change' | 'match_regex';
      matchRegex?: string;
      timeoutMs?: number;
    };

export interface ProactiveTrigger {
  id: string;
  kind: ProactiveTriggerKind;
  title: string;
  prompt: string;
  workspaceId: string;
  sessionId?: string;
  lastSessionId?: string;
  intervalMinutes: number;
  cooldownMinutes: number;
  enabled: boolean;
  probe?: ProactiveTriggerProbe;
  nextRunAt: number;
  lastRunAt?: number;
  lastTriggeredAt?: number;
  lastHash?: string;
  lastEtag?: string;
  lastDetail?: string;
  lastError?: string;
  status: 'idle' | 'running' | 'completed' | 'expired';
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ProactiveApi {
  listInbox: () => Promise<{
    ok: boolean;
    items?: ProactiveInboxItem[];
    quietCountToday?: number;
    quietLogs?: ProactiveQuietLog[];
    error?: string;
  }>;
  resolveInbox: (
    id: string,
    payload?: { actionId?: string; note?: string },
  ) => Promise<{ ok: boolean; actionOutcome?: string; error?: string }>;
  deleteInbox: (id: string) => Promise<{ ok: boolean; error?: string }>;
  listTriggers: () => Promise<{ ok: boolean; triggers?: ProactiveTrigger[]; error?: string }>;
  runTrigger: (id: string) => Promise<{ ok: boolean; triggered?: boolean; detail?: string; error?: string }>;
  patchTrigger: (
    id: string,
    patch: { enabled?: boolean; intervalMinutes?: number; title?: string; prompt?: string },
  ) => Promise<{ ok: boolean; trigger?: ProactiveTrigger; error?: string }>;
  deleteTrigger: (id: string) => Promise<{ ok: boolean; error?: string }>;
}
