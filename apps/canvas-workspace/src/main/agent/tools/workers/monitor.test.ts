import { afterEach, describe, expect, it, vi } from 'vitest';

const scrollbackById = new Map<string, string>();
vi.mock('../../../terminal/session-output', () => ({
  getSessionScrollback: (id: string) => ({ ok: true, text: scrollbackById.get(id) ?? '' }),
}));

import {
  clearSessionSubscribers,
  sendSessionData,
  sendSessionExit,
} from '../../../terminal/session-subscribers';
import {
  retrackLocalWorkerLifecycle,
  runWithWorkerOwnerSession,
  setWorkerWakeupRunner,
  trackLocalWorkerLifecycle,
} from './monitor';

describe('local worker lifecycle monitor', () => {
  afterEach(() => {
    setWorkerWakeupRunner(null);
    scrollbackById.clear();
    clearSessionSubscribers('worker:w-cc-999999');
    vi.useRealTimers();
  });

  it('wakes up the owning conversation on waiting_input settle and process exit', () => {
    vi.useFakeTimers();
    const wakeups: Array<{ sessionId: string; message: string }> = [];
    setWorkerWakeupRunner(async (req) => {
      wakeups.push({ sessionId: req.sessionId, message: req.message });
    });

    runWithWorkerOwnerSession('ws-local', 'conv-123', () => {
      trackLocalWorkerLifecycle(
        {
          dispatchId: 'w-cc-999999',
          ptySessionId: 'worker:w-cc-999999',
          agentType: 'claude-code',
          title: 'Refactor auth',
          workspaceId: 'ws-local',
        },
        400,
      );
    });

    scrollbackById.set('worker:w-cc-999999', 'Edited auth.ts\nDo you want to proceed? (y/n)');
    sendSessionData('worker:w-cc-999999', 'Do you want to proceed? (y/n)');
    vi.advanceTimersByTime(500);

    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]?.sessionId).toBe('conv-123');
    expect(wakeups[0]?.message).toContain('waiting for user confirmation/input');

    scrollbackById.set('worker:w-cc-999999', 'All tests passed.');
    sendSessionExit('worker:w-cc-999999', 0);

    expect(wakeups).toHaveLength(2);
    expect(wakeups[1]?.message).toContain('exited (code 0)');

    expect(retrackLocalWorkerLifecycle('worker:w-cc-999999')).toBe(true);
    sendSessionExit('worker:w-cc-999999', 1);
    expect(wakeups).toHaveLength(3);
    expect(wakeups[2]?.message).toContain('failed (exit code 1)');
  });
});
