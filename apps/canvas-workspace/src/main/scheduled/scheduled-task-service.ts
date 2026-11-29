import { promises as fs } from 'fs';
import { randomUUID } from 'crypto';
import { dirname, join } from 'path';
import { homedir } from 'os';
import type {
  ScheduledSchedule,
  ScheduledTask,
  ScheduledTaskExecutionContext,
  ScheduledTaskExecutionResult,
  ScheduledTaskInput,
  ScheduledTaskPatch,
} from '../../shared/scheduled';
import {
  DAILY_SUMMARY_PROMPT,
  DAILY_SUMMARY_TASK_ID,
  DAILY_SUMMARY_TITLE,
  MEMORY_REPORT_PROMPT,
  MEMORY_REPORT_TASK_ID,
  MEMORY_REPORT_TITLE,
  computeNextRunAt,
  normalizeSchedule,
} from '../../shared/scheduled';

interface ScheduledTaskState {
  version: 1;
  tasks: ScheduledTask[];
  /** Task id -> deletion time; keeps other devices from re-adding a deleted task. */
  deletedTaskIds?: Record<string, number>;
}

/** Pre-`schedule` records stored only a relative interval. */
type PersistedTask = ScheduledTask & { intervalMinutes?: number };

const WEEK_MINUTES = 7 * 24 * 60;
/** Daily 21:00 local for the built-in daily summary. */
const DAILY_SUMMARY_SCHEDULE: ScheduledSchedule = { kind: 'daily', timeOfDay: '21:00' };
/** Monday 09:00 local. Weekday numbering matches `Date#getDay()`. */
const MEMORY_REPORT_SCHEDULE: ScheduledSchedule = { kind: 'weekly', weekday: 1, timeOfDay: '09:00' };
const DEFAULT_INITIAL_DELAY_MS = 45_000;
export const SCHEDULED_CHECK_EVERY_MS = 30 * 60_000;

export interface ScheduledTaskServiceOptions {
  statePath?: string;
  now?: () => number;
  execute: (
    task: ScheduledTask,
    context: ScheduledTaskExecutionContext,
  ) => Promise<ScheduledTaskExecutionResult | void>;
  onChange?: (tasks: ScheduledTask[]) => void;
}

const defaultStatePath = (): string =>
  process.env.PULSE_CANVAS_SCHEDULED_TASKS_PATH
  || join(homedir(), '.pulse-coder', 'canvas', 'scheduled-tasks.json');

/**
 * Records written before absolute schedules existed carry `intervalMinutes`
 * instead of `schedule`; lift them on read so the rest of the service only
 * ever sees the union.
 */
const migratePersistedTask = ({ intervalMinutes, ...task }: PersistedTask): ScheduledTask => {
  if (task.schedule) return task;
  return {
    ...task,
    schedule: { kind: 'interval', intervalMinutes: intervalMinutes ?? WEEK_MINUTES },
  };
};

const normalizeRequiredText = (value: string, label: string): string => {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required`);
  return normalized;
};

export class ScheduledTaskService {
  private readonly statePath: string;
  private readonly now: () => number;
  private readonly execute: ScheduledTaskServiceOptions['execute'];
  private readonly onChange?: ScheduledTaskServiceOptions['onChange'];
  private queue: Promise<unknown> = Promise.resolve();
  private running = new Set<string>();
  private initialTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private dueTimer: NodeJS.Timeout | null = null;
  private started = false;
  private timerGeneration = 0;

  constructor(options: ScheduledTaskServiceOptions) {
    this.statePath = options.statePath ?? defaultStatePath();
    this.now = options.now ?? Date.now;
    this.execute = options.execute;
    this.onChange = options.onChange;
  }

  async listTasks(options: { localOnly?: boolean } = {}): Promise<ScheduledTask[]> {
    const state = await this.readState(options.localOnly);
    return state.tasks.map((task) => ({ ...task, status: this.running.has(task.id) ? 'running' : 'idle' }));
  }

  async getTask(taskId: string): Promise<ScheduledTask | undefined> {
    return (await this.listTasks()).find((task) => task.id === taskId);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.initialTimer = setTimeout(async () => {
      this.initialTimer = null;
      await this.runDueTasks().finally(() => this.refreshDueTimer());
    }, DEFAULT_INITIAL_DELAY_MS);
    this.intervalTimer = setInterval(async () => {
      await this.runDueTasks().finally(() => this.refreshDueTimer());
    }, SCHEDULED_CHECK_EVERY_MS);
  }

  stop(): void {
    this.started = false;
    this.timerGeneration += 1;
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    if (this.dueTimer) clearTimeout(this.dueTimer);
    this.initialTimer = null;
    this.intervalTimer = null;
    this.dueTimer = null;
  }

  /**
   * Seeds the built-in weekly report at a predictable local slot (Monday
   * 09:00) rather than "7 days after whenever the app first launched", which
   * is the whole point of a weekly report. Seeding is one-shot: an install
   * that already has the task keeps its stored schedule untouched.
   */
  async ensureMemoryReportTask(): Promise<ScheduledTask> {
    const existing = await this.getTask(MEMORY_REPORT_TASK_ID);
    if (existing) return existing;
    const createdAt = this.now();
    const schedule = MEMORY_REPORT_SCHEDULE;
    const task: ScheduledTask = {
      id: MEMORY_REPORT_TASK_ID,
      title: MEMORY_REPORT_TITLE,
      prompt: MEMORY_REPORT_PROMPT,
      schedule,
      enabled: false,
      source: 'memory-report',
      createdAt,
      updatedAt: createdAt,
      nextRunAt: computeNextRunAt(schedule, createdAt),
      runCount: 0,
      status: 'idle',
    };
    await this.mutate((state) => {
      if (!state.tasks.some((candidate) => candidate.id === task.id)) state.tasks.push(task);
    });
    return (await this.getTask(task.id))!;
  }

  /**
   * Seeds the built-in daily summary at 21:00 local time. Seeding is one-shot
   * so existing installs preserve any user edits to cadence or enabled state.
   */
  async ensureDailySummaryTask(): Promise<ScheduledTask> {
    const existing = await this.getTask(DAILY_SUMMARY_TASK_ID);
    if (existing) return existing;
    const createdAt = this.now();
    const schedule = DAILY_SUMMARY_SCHEDULE;
    const task: ScheduledTask = {
      id: DAILY_SUMMARY_TASK_ID,
      title: DAILY_SUMMARY_TITLE,
      prompt: DAILY_SUMMARY_PROMPT,
      schedule,
      enabled: false,
      source: 'daily-summary',
      createdAt,
      updatedAt: createdAt,
      nextRunAt: computeNextRunAt(schedule, createdAt),
      runCount: 0,
      status: 'idle',
    };
    await this.mutate((state) => {
      if (!state.tasks.some((candidate) => candidate.id === task.id)) state.tasks.push(task);
    });
    return (await this.getTask(task.id))!;
  }

  async createTask(input: ScheduledTaskInput): Promise<ScheduledTask> {
    const createdAt = this.now();
    const schedule = normalizeSchedule(input.schedule);
    const task: ScheduledTask = {
      id: randomUUID(),
      title: normalizeRequiredText(input.title, 'Task title'),
      prompt: normalizeRequiredText(input.prompt, 'Task prompt'),
      schedule,
      enabled: input.enabled ?? true,
      source: 'user',
      createdAt,
      updatedAt: createdAt,
      nextRunAt: computeNextRunAt(schedule, createdAt),
      runCount: 0,
      status: 'idle',
    };
    await this.mutate((state) => {
      state.tasks.push(task);
    });
    return task;
  }

  async updateTask(taskId: string, patch: ScheduledTaskPatch): Promise<ScheduledTask> {
    let updated: ScheduledTask | undefined;
    await this.mutate((state) => {
      const task = state.tasks.find((candidate) => candidate.id === taskId);
      if (!task) throw new Error('Scheduled task not found');
      if (patch.title !== undefined) task.title = normalizeRequiredText(patch.title, 'Task title');
      if (patch.prompt !== undefined) task.prompt = normalizeRequiredText(patch.prompt, 'Task prompt');
      if (patch.schedule !== undefined) {
        task.schedule = normalizeSchedule(patch.schedule);
        task.nextRunAt = computeNextRunAt(task.schedule, this.now());
      }
      if (patch.enabled !== undefined) {
        task.enabled = patch.enabled;
        if (patch.enabled) task.nextRunAt = computeNextRunAt(task.schedule, this.now());
      }
      task.updatedAt = this.now();
      updated = { ...task };
    });
    return updated!;
  }

  async removeTask(taskId: string): Promise<void> {
    await this.mutate((state) => {
      const task = state.tasks.find((candidate) => candidate.id === taskId);
      if (!task) throw new Error('Scheduled task not found');
      if (task.source !== 'user') throw new Error('Built-in scheduled tasks cannot be removed');
      state.tasks = state.tasks.filter((candidate) => candidate.id !== taskId);
      state.deletedTaskIds = { ...state.deletedTaskIds, [taskId]: Date.now() };
    });
  }

  /** Reserves, prepares, and starts one manual run as a single task transaction. */
  async startTaskNow(
    taskId: string,
    prepareSession: () => Promise<string>,
  ): Promise<{ task: ScheduledTask; sessionId: string }> {
    // Reserve by the caller-owned id before the first await. Two concurrent
    // disk reads may settle out of order, so reserving after getTask() lets
    // the later request win and makes the original request fail instead.
    if (this.running.has(taskId)) throw new Error('Scheduled task is already running');
    this.running.add(taskId);
    let task: ScheduledTask;
    let sessionId: string;
    const attemptedAt = this.now();
    try {
      const storedTask = await this.getTask(taskId);
      if (!storedTask) throw new Error('Scheduled task not found');
      task = storedTask;
      sessionId = await prepareSession();
      await this.markTaskStarted(task, { trigger: 'manual', sessionId }, attemptedAt);
    } catch (error) {
      this.running.delete(taskId);
      await this.emitChange();
      throw error;
    }
    const context: ScheduledTaskExecutionContext = { trigger: 'manual', sessionId };
    void this.completeTask(task, context, attemptedAt).catch((error) => {
      console.error(`[scheduled] Manual run failed to settle for ${task.id}:`, error);
    });
    return { task: (await this.getTask(taskId))!, sessionId };
  }

  async runDueTasks(now = this.now()): Promise<void> {
    const tasks = await this.listTasks();
    for (const task of tasks) {
      if (!task.enabled || task.nextRunAt > now || this.running.has(task.id)) continue;
      await this.runTask(task, { trigger: 'schedule' }, now);
    }
  }

  private async runTask(
    task: ScheduledTask,
    context: ScheduledTaskExecutionContext,
    attemptedAt: number,
  ): Promise<void> {
    if (!await this.beginTask(task, context, attemptedAt)) return;
    await this.completeTask(task, context, attemptedAt);
  }

  private async beginTask(
    task: ScheduledTask,
    context: ScheduledTaskExecutionContext,
    attemptedAt: number,
  ): Promise<boolean> {
    if (this.running.has(task.id)) return false;
    this.running.add(task.id);
    try {
      await this.markTaskStarted(task, context, attemptedAt);
      return true;
    } catch (error) {
      this.running.delete(task.id);
      throw error;
    }
  }

  private markTaskStarted(
    task: ScheduledTask,
    context: ScheduledTaskExecutionContext,
    attemptedAt: number,
  ): Promise<void> {
    return this.mutate((state) => {
      const current = state.tasks.find((candidate) => candidate.id === task.id);
      if (!current) return;
      current.lastAttemptAt = attemptedAt;
      current.runCount += 1;
      current.lastError = undefined;
      if (context.trigger === 'schedule') {
        current.nextRunAt = computeNextRunAt(current.schedule, attemptedAt);
      }
    });
  }

  private async completeTask(
    task: ScheduledTask,
    context: ScheduledTaskExecutionContext,
    attemptedAt: number,
  ): Promise<void> {
    try {
      const result = await this.execute({ ...task, status: 'running' }, context);
      await this.mutate((state) => {
        const current = state.tasks.find((candidate) => candidate.id === task.id);
        if (!current) return;
        current.lastError = undefined;
        if (result?.skipped) {
          current.lastSkippedAt = attemptedAt;
          return;
        }
        current.lastSuccessAt = attemptedAt;
        current.lastSkippedAt = undefined;
        if (result?.sessionId) current.lastSessionId = result.sessionId;
        if (result?.artifactId) current.lastArtifactId = result.artifactId;
      });
    } catch (error) {
      await this.mutate((state) => {
        const current = state.tasks.find((candidate) => candidate.id === task.id);
        if (!current) return;
        current.lastError = error instanceof Error ? error.message : String(error);
      });
    } finally {
      this.running.delete(task.id);
      await this.emitChange();
      await this.refreshDueTimer();
    }
  }

  private async refreshDueTimer(): Promise<void> {
    if (!this.started) return;
    const generation = ++this.timerGeneration;
    const tasks = await this.listTasks();
    if (!this.started || generation !== this.timerGeneration) return;
    this.applyDueTimer(tasks);
  }

  private scheduleDueTimer(tasks: ScheduledTask[]): void {
    if (!this.started) return;
    this.timerGeneration += 1;
    this.applyDueTimer(tasks);
  }

  private applyDueTimer(tasks: ScheduledTask[]): void {
    if (this.dueTimer) clearTimeout(this.dueTimer);
    const nextRunAt = tasks
      .filter((task) => task.enabled && !this.running.has(task.id))
      .reduce<number | undefined>(
        (earliest, task) => earliest === undefined ? task.nextRunAt : Math.min(earliest, task.nextRunAt),
        undefined,
      );
    if (nextRunAt === undefined) {
      this.dueTimer = null;
      return;
    }

    const delay = Math.min(
      SCHEDULED_CHECK_EVERY_MS,
      Math.max(0, nextRunAt - this.now()),
    );
    this.dueTimer = setTimeout(async () => {
      this.dueTimer = null;
      await this.runDueTasks().finally(() => this.refreshDueTimer());
    }, delay);
  }

  private useRemoteSync(): boolean {
    return this.statePath === defaultStatePath() && !process.env.PULSE_CANVAS_SCHEDULED_TASKS_PATH;
  }

  private async readState(localOnly = false): Promise<ScheduledTaskState> {
    let tasks: ScheduledTask[] = [];
    let deletedTaskIds: Record<string, number> | undefined;
    try {
      const raw = await fs.readFile(this.statePath, 'utf-8');
      const parsed = JSON.parse(raw) as { tasks?: PersistedTask[]; deletedTaskIds?: Record<string, number> };
      tasks = Array.isArray(parsed.tasks) ? parsed.tasks.map(migratePersistedTask) : [];
      deletedTaskIds = parsed.deletedTaskIds;
    } catch {
      tasks = [];
    }
    if (!localOnly && this.useRemoteSync()) {
      try {
        const { readMergedRemoteScheduledTasks } = await import('../remote/workspace-files');
        ({ tasks, deletedTaskIds } = await readMergedRemoteScheduledTasks(
          { tasks, deletedTaskIds },
          (raw) => migratePersistedTask(raw as PersistedTask),
        ));
      } catch {
        // Fall back to local state when VPS is unreachable.
      }
    }
    return { version: 1, tasks, ...(deletedTaskIds ? { deletedTaskIds } : {}) };
  }

  private mutate(change: (state: ScheduledTaskState) => void): Promise<void> {
    const next = this.queue.then(async () => {
      const state = await this.readState();
      change(state);
      const serialized = JSON.stringify(state, null, 2);
      await fs.mkdir(dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp-${process.pid}-${randomUUID()}`;
      await fs.writeFile(tmp, serialized, 'utf-8');
      await fs.rename(tmp, this.statePath);
      if (this.useRemoteSync()) {
        try {
          const { mirrorRemoteScheduledTasks } = await import('../remote/workspace-files');
          await mirrorRemoteScheduledTasks(serialized);
        } catch {
          // Best-effort remote mirror; local write already succeeded.
        }
      }
      this.onChange?.(state.tasks.map((task) => ({ ...task, status: this.running.has(task.id) ? 'running' : 'idle' })));
      this.scheduleDueTimer(state.tasks);
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async emitChange(): Promise<void> {
    this.onChange?.(await this.listTasks());
  }
}
