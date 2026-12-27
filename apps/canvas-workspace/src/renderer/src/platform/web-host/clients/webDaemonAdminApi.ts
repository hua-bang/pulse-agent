import type { CanvasWorkspaceApi } from '../../../../../shared/api/workspace-api';
import type { ScheduledTask } from '../../../../../shared/scheduled';
import type { PromptProfileStatus } from '../../../../../shared/model-config';
import type { CanvasSkillEntry, CanvasSkillSourceName } from '../../../../../shared/settings-config';
import type { WebHostAuthSession } from '../types';

function createNoopNamespace<T extends object>(overrides: Partial<T> = {}): T {
  return new Proxy(overrides as Record<string, unknown>, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      if (typeof prop === 'string' && prop.startsWith('on')) return () => () => {};
      return async () => ({ ok: false, error: 'Not available in Web Host mode.' });
    },
  }) as T;
}

async function fetchJson<T>(
  session: WebHostAuthSession,
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; body: T }> {
  const res = await fetch(`${session.endpoint}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${session.token}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const body = (await res.json().catch(() => ({}))) as T;
  return { ok: res.ok, status: res.status, body };
}

interface DaemonSkillDto {
  name: string;
  description: string;
  source: 'workspace' | 'user';
  sourceName?: CanvasSkillSourceName;
  filePath: string;
  body?: string;
}

const DEFAULT_SCHEDULED_POLL_MS = 15_000;

/**
 * Wires `scheduled`, `promptProfile`, and `canvasSkills` namespaces of
 * `CanvasWorkspaceApi` directly to the live `vps-daemon` REST endpoints,
 * replacing read-only/empty noop stubs in the Web/H5 host shell.
 */
export function createWebDaemonAdminApis(
  session: WebHostAuthSession,
  getCurrentWorkspaceId: () => string | undefined,
  options: { scheduledPollIntervalMs?: number } = {},
): {
  scheduled: CanvasWorkspaceApi['scheduled'];
  promptProfile: CanvasWorkspaceApi['promptProfile'];
  canvasSkills: CanvasWorkspaceApi['canvasSkills'];
} {
  const pollIntervalMs = options.scheduledPollIntervalMs ?? DEFAULT_SCHEDULED_POLL_MS;
  const scheduledListeners = new Set<(tasks: ScheduledTask[]) => void>();
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let lastTasksSnapshot: string | null = null;
  let visibilityHandler: (() => void) | null = null;

  const notifyScheduled = async (force = false): Promise<void> => {
    if (scheduledListeners.size === 0) return;
    const prevSnapshot = lastTasksSnapshot;
    const listed = await scheduled.list();
    if (!listed.ok || !listed.tasks) return;
    const snapshot = JSON.stringify(listed.tasks);
    if (!force && snapshot === prevSnapshot) return;
    lastTasksSnapshot = snapshot;
    for (const cb of scheduledListeners) cb(listed.tasks);
  };

  const ensureScheduledPolling = (): void => {
    if (pollTimer !== null || scheduledListeners.size === 0) return;
    pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void notifyScheduled(false);
    }, pollIntervalMs);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      visibilityHandler = () => {
        if (document.visibilityState === 'visible') {
          void notifyScheduled(false);
        }
      };
      document.addEventListener('visibilitychange', visibilityHandler);
    }
  };

  const stopScheduledPollingIfIdle = (): void => {
    if (scheduledListeners.size > 0) return;
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (visibilityHandler && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', visibilityHandler);
      visibilityHandler = null;
    }
    lastTasksSnapshot = null;
  };

  const scheduled: CanvasWorkspaceApi['scheduled'] = createNoopNamespace<CanvasWorkspaceApi['scheduled']>({
    list: async () => {
      try {
        const { ok, status, body } = await fetchJson<{ ok?: boolean; tasks?: ScheduledTask[]; error?: string; message?: string }>(
          session,
          '/v1/scheduled/tasks',
        );
        if (!ok || body.ok === false) {
          return { ok: false, tasks: [], error: body.error || body.message || `HTTP ${status}` };
        }
        const tasks = Array.isArray(body.tasks) ? body.tasks : [];
        lastTasksSnapshot = JSON.stringify(tasks);
        return { ok: true, tasks };
      } catch (err) {
        return { ok: false, tasks: [], error: err instanceof Error ? err.message : String(err) };
      }
    },
    create: async (input) => {
      try {
        const { ok, status, body } = await fetchJson<{ ok?: boolean; task?: ScheduledTask; error?: string; message?: string }>(
          session,
          '/v1/scheduled/tasks',
          { method: 'POST', body: JSON.stringify(input) },
        );
        if (!ok || !body.ok || !body.task) {
          return { ok: false, error: body.error || body.message || `HTTP ${status}` };
        }
        void notifyScheduled(true);
        return { ok: true, task: body.task };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    update: async (taskId, patch) => {
      try {
        const { ok, status, body } = await fetchJson<{ ok?: boolean; task?: ScheduledTask; error?: string; message?: string }>(
          session,
          `/v1/scheduled/tasks/${encodeURIComponent(taskId)}`,
          { method: 'PATCH', body: JSON.stringify(patch) },
        );
        if (!ok || !body.ok || !body.task) {
          return { ok: false, error: body.error || body.message || `HTTP ${status}` };
        }
        void notifyScheduled(true);
        return { ok: true, task: body.task };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    remove: async (taskId) => {
      try {
        const { ok, status, body } = await fetchJson<{ ok?: boolean; error?: string; message?: string }>(
          session,
          `/v1/scheduled/tasks/${encodeURIComponent(taskId)}`,
          { method: 'DELETE' },
        );
        if (!ok || body.ok === false) {
          return { ok: false, error: body.error || body.message || `HTTP ${status}` };
        }
        void notifyScheduled(true);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    runNow: async (taskId) => {
      try {
        const { ok, status, body } = await fetchJson<{
          ok?: boolean;
          task?: ScheduledTask;
          sessionId?: string;
          error?: string;
          message?: string;
        }>(session, `/v1/scheduled/tasks/${encodeURIComponent(taskId)}/run`, { method: 'POST' });
        if (!ok || body.ok === false) {
          return { ok: false, error: body.error || body.message || `HTTP ${status}` };
        }
        void notifyScheduled(true);
        return { ok: true, ...(body.task ? { task: body.task } : {}), ...(body.sessionId ? { sessionId: body.sessionId } : {}) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    onChanged: (callback) => {
      scheduledListeners.add(callback);
      ensureScheduledPolling();
      return () => {
        scheduledListeners.delete(callback);
        stopScheduledPollingIfIdle();
      };
    },
  });

  const promptProfile: CanvasWorkspaceApi['promptProfile'] = {
    get: async () => {
      try {
        const { ok, status, body } = await fetchJson<{ ok?: boolean; profile?: PromptProfileStatus; error?: string }>(
          session,
          '/v1/agent/prompt-profile',
        );
        if (!ok || !body.ok || !body.profile) {
          return { ok: false, error: body.error || `HTTP ${status}` };
        }
        return { ok: true, profile: body.profile };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    save: async (profile) => {
      try {
        const { ok, status, body } = await fetchJson<{ ok?: boolean; profile?: PromptProfileStatus; error?: string }>(
          session,
          '/v1/agent/prompt-profile',
          { method: 'PUT', body: JSON.stringify(profile) },
        );
        if (!ok || !body.ok || !body.profile) {
          return { ok: false, error: body.error || `HTTP ${status}` };
        }
        return { ok: true, profile: body.profile };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    reset: async () => {
      try {
        const { ok, status, body } = await fetchJson<{ ok?: boolean; profile?: PromptProfileStatus; error?: string }>(
          session,
          '/v1/agent/prompt-profile',
          { method: 'DELETE' },
        );
        if (!ok || !body.ok || !body.profile) {
          return { ok: false, error: body.error || `HTTP ${status}` };
        }
        return { ok: true, profile: body.profile };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };

  const canvasSkills: CanvasWorkspaceApi['canvasSkills'] = createNoopNamespace<CanvasWorkspaceApi['canvasSkills']>({
    list: async (scope) => {
      try {
        const wsId = scope.level === 'workspace' ? scope.workspaceId : getCurrentWorkspaceId();
        const query = wsId && !wsId.startsWith('__') ? `?workspaceId=${encodeURIComponent(wsId)}` : '';
        const { ok, status, body } = await fetchJson<{
          ok?: boolean;
          dir?: string;
          skills?: DaemonSkillDto[];
          error?: string;
        }>(session, `/v1/agent/skills${query}`);
        if (!ok || !body.ok) {
          return { ok: false, error: body.error || `HTTP ${status}` };
        }
        const entries: CanvasSkillEntry[] = (Array.isArray(body.skills) ? body.skills : [])
          .filter((item) => (scope.level === 'workspace' ? item.source === 'workspace' : item.source === 'user'))
          .map((item) => ({
            name: item.name,
            description: item.description,
            body: typeof item.body === 'string' ? item.body : '',
            scope: scope.level,
            path: item.filePath,
            source: item.sourceName ?? (item.source === 'workspace' ? 'pulse-coder' : 'canvas'),
            writable: false,
          }));
        return {
          ok: true,
          status: {
            scope: scope.level,
            dir: body.dir ?? '',
            skills: entries,
          },
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  });

  return { scheduled, promptProfile, canvasSkills };
}
