import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { readJsonBody, sendJson } from './auth.js';
import type { AuthPrincipal } from './shares.js';

export type VpsScheduledWeekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export type VpsScheduledSchedule =
  | { kind: 'interval'; intervalMinutes: number }
  | { kind: 'daily'; timeOfDay: string }
  | { kind: 'weekly'; weekday: VpsScheduledWeekday; timeOfDay: string };

export interface VpsScheduledTask {
  id: string;
  title: string;
  prompt: string;
  schedule: VpsScheduledSchedule;
  enabled: boolean;
  source: 'user' | 'memory-report' | 'daily-summary';
  createdAt: number;
  updatedAt: number;
  nextRunAt: number;
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  lastError?: string;
  lastSessionId?: string;
  runCount: number;
  status: 'idle' | 'running';
}

interface ScheduledTaskStateFile {
  version: 1;
  tasks: VpsScheduledTask[];
  deletedTaskIds?: Record<string, number>;
}

const MIN_INTERVAL_MINUTES = 30;
const TICK_MS = 60_000;

function parseTimeOfDay(raw: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  const hour = m ? Math.min(23, Math.max(0, Number(m[1]))) : 9;
  const minute = m ? Math.min(59, Math.max(0, Number(m[2]))) : 0;
  return { hour, minute };
}

export function normalizeVpsSchedule(raw: Partial<VpsScheduledSchedule> | undefined): VpsScheduledSchedule {
  if (raw?.kind === 'daily') {
    const { hour, minute } = parseTimeOfDay(typeof raw.timeOfDay === 'string' ? raw.timeOfDay : '09:00');
    return {
      kind: 'daily',
      timeOfDay: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    };
  }
  if (raw?.kind === 'weekly') {
    const { hour, minute } = parseTimeOfDay(typeof raw.timeOfDay === 'string' ? raw.timeOfDay : '09:00');
    const wd = typeof raw.weekday === 'number' && Number.isInteger(raw.weekday)
      ? (Math.min(6, Math.max(0, raw.weekday)) as VpsScheduledWeekday)
      : 1;
    return {
      kind: 'weekly',
      weekday: wd,
      timeOfDay: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    };
  }
  const mins = typeof (raw as { intervalMinutes?: number } | undefined)?.intervalMinutes === 'number'
    ? Math.max(MIN_INTERVAL_MINUTES, Math.round((raw as { intervalMinutes: number }).intervalMinutes))
    : 60;
  return { kind: 'interval', intervalMinutes: mins };
}

export function computeVpsNextRunAt(schedule: VpsScheduledSchedule, fromMs: number): number {
  if (schedule.kind === 'interval') {
    return fromMs + Math.max(MIN_INTERVAL_MINUTES, schedule.intervalMinutes) * 60_000;
  }
  const { hour, minute } = parseTimeOfDay(schedule.timeOfDay);
  const candidate = new Date(fromMs);
  candidate.setSeconds(0, 0);
  candidate.setHours(hour, minute, 0, 0);
  if (schedule.kind === 'daily') {
    if (candidate.getTime() <= fromMs) candidate.setDate(candidate.getDate() + 1);
    return candidate.getTime();
  }
  const diffDays = (schedule.weekday - candidate.getDay() + 7) % 7;
  candidate.setDate(candidate.getDate() + diffDays);
  if (candidate.getTime() <= fromMs) candidate.setDate(candidate.getDate() + 7);
  return candidate.getTime();
}

export interface VpsScheduledController {
  listTasks: () => Promise<VpsScheduledTask[]>;
  createTask: (input: {
    title: string;
    prompt: string;
    schedule: VpsScheduledSchedule;
    enabled?: boolean;
  }) => Promise<VpsScheduledTask>;
  updateTask: (
    taskId: string,
    patch: {
      title?: string;
      prompt?: string;
      schedule?: VpsScheduledSchedule;
      enabled?: boolean;
    },
  ) => Promise<VpsScheduledTask | null>;
  deleteTask: (taskId: string) => Promise<boolean>;
  runTaskNow: (taskId: string) => Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  checkDueTasks: () => Promise<number>;
  handleRequest: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    principal: AuthPrincipal,
  ) => Promise<boolean>;
  close: () => void;
}

export function createVpsScheduledController(options: {
  dataDir: string;
  executeTask: (task: VpsScheduledTask) => Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  now?: () => number;
  disableTimer?: boolean;
}): VpsScheduledController {
  const statePath = join(options.dataDir, 'scheduled-tasks.json');
  const now = options.now ?? (() => Date.now());
  const runningIds = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();

  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.catch(() => undefined).then(fn);
    queue = next.catch(() => undefined);
    return next;
  };

  async function readState(): Promise<ScheduledTaskStateFile> {
    try {
      const raw = await readFile(statePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<ScheduledTaskStateFile>;
      if (!Array.isArray(parsed.tasks)) return { version: 1, tasks: [] };
      const tasks: VpsScheduledTask[] = parsed.tasks
        .filter((t): t is VpsScheduledTask => Boolean(t && typeof t.id === 'string' && typeof t.prompt === 'string'))
        .map((t) => ({
          ...t,
          schedule: normalizeVpsSchedule(t.schedule),
          status: runningIds.has(t.id) ? 'running' : 'idle',
        }));
      return {
        version: 1,
        tasks,
        ...(parsed.deletedTaskIds ? { deletedTaskIds: parsed.deletedTaskIds } : {}),
      };
    } catch {
      return { version: 1, tasks: [] };
    }
  }

  async function writeState(state: ScheduledTaskStateFile): Promise<void> {
    await mkdir(dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8');
    await rename(tmp, statePath);
  }

  const listTasks = async (): Promise<VpsScheduledTask[]> => (await readState()).tasks;

  const createTask: VpsScheduledController['createTask'] = async (input) =>
    serialized(async () => {
      const title = input.title.trim().slice(0, 120);
      const prompt = input.prompt.trim().slice(0, 4000);
      if (!title || !prompt) throw new Error('Scheduled task title and prompt are required.');
      const schedule = normalizeVpsSchedule(input.schedule);
      const ts = now();
      const task: VpsScheduledTask = {
        id: `task-${randomUUID().slice(0, 8)}`,
        title,
        prompt,
        schedule,
        enabled: input.enabled !== false,
        source: 'user',
        createdAt: ts,
        updatedAt: ts,
        nextRunAt: computeVpsNextRunAt(schedule, ts),
        runCount: 0,
        status: 'idle',
      };
      const state = await readState();
      state.tasks.push(task);
      await writeState(state);
      return task;
    });

  const updateTask: VpsScheduledController['updateTask'] = async (taskId, patch) =>
    serialized(async () => {
      const state = await readState();
      const idx = state.tasks.findIndex((t) => t.id === taskId);
      if (idx < 0) return null;
      const cur = state.tasks[idx];
      const ts = now();
      const schedule = patch.schedule ? normalizeVpsSchedule(patch.schedule) : cur.schedule;
      const enabled = typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled;
      const recomputeNext = Boolean(patch.schedule) || (!cur.enabled && enabled);
      const updated: VpsScheduledTask = {
        ...cur,
        ...(typeof patch.title === 'string' && patch.title.trim() ? { title: patch.title.trim().slice(0, 120) } : {}),
        ...(typeof patch.prompt === 'string' && patch.prompt.trim() ? { prompt: patch.prompt.trim().slice(0, 4000) } : {}),
        schedule,
        enabled,
        updatedAt: ts,
        nextRunAt: recomputeNext ? computeVpsNextRunAt(schedule, ts) : cur.nextRunAt,
      };
      state.tasks[idx] = updated;
      await writeState(state);
      return updated;
    });

  const deleteTask = async (taskId: string): Promise<boolean> =>
    serialized(async () => {
      const state = await readState();
      const before = state.tasks.length;
      state.tasks = state.tasks.filter((t) => t.id !== taskId);
      if (state.tasks.length === before) return false;
      state.deletedTaskIds = { ...(state.deletedTaskIds ?? {}), [taskId]: now() };
      await writeState(state);
      return true;
    });

  const runTaskNow = async (taskId: string): Promise<{ ok: boolean; sessionId?: string; error?: string }> => {
    if (runningIds.has(taskId)) return { ok: false, error: 'Task is already running.' };
    const tasks = await listTasks();
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return { ok: false, error: `Scheduled task not found: ${taskId}` };

    runningIds.add(taskId);
    const attemptAt = now();
    let result: { ok: boolean; sessionId?: string; error?: string };
    try {
      result = await options.executeTask(task);
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      runningIds.delete(taskId);
    }

    await serialized(async () => {
      const state = await readState();
      const idx = state.tasks.findIndex((t) => t.id === taskId);
      if (idx < 0) return;
      const cur = state.tasks[idx];
      const finishedAt = now();
      state.tasks[idx] = {
        ...cur,
        status: 'idle',
        lastAttemptAt: attemptAt,
        ...(result.ok ? { lastSuccessAt: finishedAt, lastError: undefined } : { lastError: result.error || 'Run failed' }),
        ...(result.sessionId ? { lastSessionId: result.sessionId } : {}),
        runCount: cur.runCount + (result.ok ? 1 : 0),
        nextRunAt: computeVpsNextRunAt(cur.schedule, finishedAt),
        updatedAt: finishedAt,
      };
      await writeState(state);
    });
    return result;
  };

  const checkDueTasks = async (): Promise<number> => {
    const ts = now();
    const tasks = await listTasks();
    const due = tasks.filter((t) => t.enabled && t.nextRunAt <= ts && !runningIds.has(t.id));
    for (const task of due) {
      await runTaskNow(task.id);
    }
    return due.length;
  };

  const timer = options.disableTimer
    ? null
    : setInterval(() => {
        void checkDueTasks().catch(() => undefined);
      }, TICK_MS);
  timer?.unref();

  const handleRequest: VpsScheduledController['handleRequest'] = async (req, res, url, principal) => {
    if (!url.pathname.startsWith('/v1/scheduled/tasks')) return false;
    if (principal.kind !== 'admin') {
      sendJson(res, 403, { ok: false, code: 'forbidden', message: 'Admin access required for scheduled tasks.' });
      return true;
    }

    if (url.pathname === '/v1/scheduled/tasks' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, tasks: await listTasks() });
      return true;
    }

    if (url.pathname === '/v1/scheduled/tasks' && req.method === 'POST') {
      try {
        const body = (await readJsonBody(req)) as {
          title?: string;
          prompt?: string;
          schedule?: VpsScheduledSchedule;
          enabled?: boolean;
        };
        const task = await createTask({
          title: body.title ?? '',
          prompt: body.prompt ?? '',
          schedule: normalizeVpsSchedule(body.schedule),
          enabled: body.enabled,
        });
        sendJson(res, 200, { ok: true, task });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    const runMatch = /^\/v1\/scheduled\/tasks\/([^/]+)\/run$/.exec(url.pathname);
    if (runMatch && req.method === 'POST') {
      const result = await runTaskNow(decodeURIComponent(runMatch[1]));
      sendJson(res, result.ok ? 200 : 400, result);
      return true;
    }

    const idMatch = /^\/v1\/scheduled\/tasks\/([^/]+)$/.exec(url.pathname);
    if (idMatch && req.method === 'PATCH') {
      const body = (await readJsonBody(req)) as {
        title?: string;
        prompt?: string;
        schedule?: VpsScheduledSchedule;
        enabled?: boolean;
      };
      const task = await updateTask(decodeURIComponent(idMatch[1]), body);
      sendJson(res, task ? 200 : 404, task ? { ok: true, task } : { ok: false, error: 'Task not found.' });
      return true;
    }
    if (idMatch && req.method === 'DELETE') {
      const removed = await deleteTask(decodeURIComponent(idMatch[1]));
      sendJson(res, removed ? 200 : 404, { ok: removed });
      return true;
    }

    return false;
  };

  return {
    listTasks,
    createTask,
    updateTask,
    deleteTask,
    runTaskNow,
    checkDueTasks,
    handleRequest,
    close: () => {
      if (timer) clearInterval(timer);
    },
  };
}
