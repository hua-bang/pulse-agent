import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PulseStorage } from '@pulse-coder/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVpsEngineTools } from './agent-engine-tools.js';
import {
  computeVpsNextRunAt,
  createVpsScheduledController,
  normalizeVpsSchedule,
} from './agent-scheduled.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('vps-daemon 24/7 scheduled tasks', () => {
  it('computes nextRunAt accurately for interval, daily, and weekly schedules', () => {
    const base = new Date(2026, 5, 10, 8, 30, 0, 0).getTime(); // Wed 08:30 local
    expect(computeVpsNextRunAt({ kind: 'interval', intervalMinutes: 45 }, base)).toBe(base + 45 * 60_000);
    expect(normalizeVpsSchedule({ kind: 'interval', intervalMinutes: 5 })).toEqual({
      kind: 'interval',
      intervalMinutes: 30,
    });

    const dailySameDay = computeVpsNextRunAt({ kind: 'daily', timeOfDay: '09:00' }, base);
    expect(new Date(dailySameDay).getHours()).toBe(9);
    expect(new Date(dailySameDay).getDate()).toBe(10);

    const dailyNextDay = computeVpsNextRunAt({ kind: 'daily', timeOfDay: '08:00' }, base);
    expect(new Date(dailyNextDay).getDate()).toBe(11);

    const weeklyNext = computeVpsNextRunAt({ kind: 'weekly', weekday: 1, timeOfDay: '09:00' }, base);
    expect(new Date(weeklyNext).getDay()).toBe(1);
    expect(weeklyNext).toBeGreaterThan(base);
  });

  it('persists desktop-compatible scheduled-tasks.json and runs due tasks automatically', async () => {
    const dataDir = await makeTempDir('pulse-sched-');
    let clock = new Date(2026, 5, 10, 8, 0, 0, 0).getTime();
    const executeTask = vi.fn(async (task) => ({ ok: true, sessionId: `sched-${task.id}` }));

    const ctrl = createVpsScheduledController({
      dataDir,
      executeTask,
      now: () => clock,
      disableTimer: true,
    });

    const created = await ctrl.createTask({
      title: 'Morning Briefing',
      prompt: 'Summarize all workspace progress from yesterday.',
      schedule: { kind: 'daily', timeOfDay: '09:00' },
    });
    expect(created.enabled).toBe(true);
    expect(created.runCount).toBe(0);

    const persisted = JSON.parse(await readFile(join(dataDir, 'scheduled-tasks.json'), 'utf-8')) as {
      version: number;
      tasks: Array<{ id: string }>;
    };
    expect(persisted.version).toBe(1);
    expect(persisted.tasks[0]?.id).toBe(created.id);

    // Not due yet at 08:30.
    clock = new Date(2026, 5, 10, 8, 30, 0, 0).getTime();
    expect(await ctrl.checkDueTasks()).toBe(0);
    expect(executeTask).not.toHaveBeenCalled();

    // Due at 09:01.
    clock = new Date(2026, 5, 10, 9, 1, 0, 0).getTime();
    expect(await ctrl.checkDueTasks()).toBe(1);
    expect(executeTask).toHaveBeenCalledTimes(1);

    const after = (await ctrl.listTasks())[0];
    expect(after?.runCount).toBe(1);
    expect(after?.lastSessionId).toBe(`sched-${created.id}`);
    expect(after?.nextRunAt).toBeGreaterThan(clock);

    expect(await ctrl.deleteTask(created.id)).toBe(true);
    expect(await ctrl.listTasks()).toEqual([]);
    ctrl.close();
  });

  it('exposes scheduled_* tools strictly to admin and hides them from Share guests', async () => {
    const dataDir = await makeTempDir('pulse-sched-tools-');
    const workDir = await makeTempDir('pulse-sched-work-');
    const ctrl = createVpsScheduledController({
      dataDir,
      executeTask: async () => ({ ok: true }),
      disableTimer: true,
    });

    const adminTools = createVpsEngineTools({
      storage: {} as PulseStorage,
      dataDir,
      workspaceId: '__global_chat__',
      workDir,
      signal: new AbortController().signal,
      isAdmin: true,
      scheduled: ctrl,
    });
    expect(adminTools.scheduled_list_tasks).toBeDefined();
    expect(adminTools.scheduled_create_task).toBeDefined();
    expect(adminTools.scheduled_update_task).toBeDefined();
    expect(adminTools.scheduled_delete_task).toBeDefined();

    const guestTools = createVpsEngineTools({
      storage: {} as PulseStorage,
      dataDir,
      workspaceId: 'ws-shared',
      workDir,
      signal: new AbortController().signal,
      isAdmin: false,
      allowedWorkspaceId: 'ws-shared',
      scheduled: ctrl,
    });
    expect(guestTools.scheduled_list_tasks).toBeUndefined();
    expect(guestTools.scheduled_create_task).toBeUndefined();
    ctrl.close();
  });
});
