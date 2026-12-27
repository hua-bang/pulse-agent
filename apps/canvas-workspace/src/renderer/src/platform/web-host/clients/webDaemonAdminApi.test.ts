import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebHostAuthSession } from '../types';
import { createWebDaemonAdminApis } from './webDaemonAdminApi';

const SESSION: WebHostAuthSession = {
  endpoint: 'http://127.0.0.1:4770',
  token: 'admin-token',
  role: 'admin',
  senderName: 'Owner',
  clientId: 'web-test-client',
};

describe('createWebDaemonAdminApis', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('wires scheduled CRUD, promptProfile, and canvasSkills.list to live vps-daemon routes', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      calls.push({ url: target, method });

      if (target.endsWith('/v1/scheduled/tasks') && method === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            task: {
              id: 'sched-1',
              title: 'Morning Check',
              prompt: 'Check status',
              schedule: { kind: 'daily', timeOfDay: '09:00' },
              enabled: true,
              source: 'user',
              createdAt: 1,
              updatedAt: 1,
              nextRunAt: 2,
              runCount: 0,
              status: 'idle',
            },
          }),
          { status: 200 },
        );
      }
      if (target.endsWith('/v1/scheduled/tasks') && method === 'GET') {
        return new Response(JSON.stringify({ ok: true, tasks: [{ id: 'sched-1', title: 'Morning Check' }] }), {
          status: 200,
        });
      }
      if (target.endsWith('/v1/agent/prompt-profile') && method === 'PUT') {
        return new Response(
          JSON.stringify({
            ok: true,
            profile: { preset: 'concise', customPrompt: 'Short answers', path: '/data/prompt-profile.json' },
          }),
          { status: 200 },
        );
      }
      if (target.includes('/v1/agent/skills') && method === 'GET') {
        return new Response(
          JSON.stringify({
            ok: true,
            dir: '/work/.pulse-coder/skills',
            skills: [
              {
                name: 'deploy',
                description: 'Deploy app',
                source: 'workspace',
                sourceName: 'pulse-coder',
                filePath: '/work/.pulse-coder/skills/deploy/SKILL.md',
                body: '# Deploy\nRun pnpm build.',
              },
              {
                name: 'global-note',
                description: 'Global skill',
                source: 'user',
                sourceName: 'claude',
                filePath: '/home/u/.claude/skills/global-note/SKILL.md',
                body: 'Always summarize findings.',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    const apis = createWebDaemonAdminApis(SESSION, () => 'ws-1', { scheduledPollIntervalMs: 60_000 });
    const changed = vi.fn();
    const unsub = apis.scheduled.onChanged(changed);

    const created = await apis.scheduled.create({
      title: 'Morning Check',
      prompt: 'Check status',
      schedule: { kind: 'daily', timeOfDay: '09:00' },
    });
    expect(created.ok).toBe(true);
    expect(created.task?.id).toBe('sched-1');
    await new Promise((r) => setTimeout(r, 20));
    expect(changed).toHaveBeenCalledTimes(1);
    unsub();

    const savedProfile = await apis.promptProfile.save({ preset: 'concise', customPrompt: 'Short answers' });
    expect(savedProfile.ok).toBe(true);
    expect(savedProfile.profile?.preset).toBe('concise');

    const wsSkills = await apis.canvasSkills.list({ level: 'workspace', workspaceId: 'ws-1' });
    expect(wsSkills.ok).toBe(true);
    expect(wsSkills.status?.skills).toHaveLength(1);
    expect(wsSkills.status?.skills[0]).toMatchObject({
      name: 'deploy',
      source: 'pulse-coder',
      body: '# Deploy\nRun pnpm build.',
    });

    const globalSkills = await apis.canvasSkills.list({ level: 'global' });
    expect(globalSkills.ok).toBe(true);
    expect(globalSkills.status?.skills).toHaveLength(1);
    expect(globalSkills.status?.skills[0]).toMatchObject({
      name: 'global-note',
      source: 'claude',
      body: 'Always summarize findings.',
    });

    expect(calls.some((c) => c.url.endsWith('/v1/scheduled/tasks') && c.method === 'POST')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/v1/agent/prompt-profile') && c.method === 'PUT')).toBe(true);
  });

  it('polls daemon-side scheduled task changes while onChanged has active subscribers', async () => {
    let runCount = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      runCount += 1;
      return new Response(
        JSON.stringify({
          ok: true,
          tasks: [{ id: 'sched-bg', title: 'Auto Run', runCount }],
        }),
        { status: 200 },
      );
    });

    const apis = createWebDaemonAdminApis(SESSION, () => 'ws-1', { scheduledPollIntervalMs: 25 });
    const received: Array<Array<{ id: string; runCount?: number }>> = [];
    const unsub = apis.scheduled.onChanged((tasks) => {
      received.push(tasks as Array<{ id: string; runCount?: number }>);
    });

    await new Promise((r) => setTimeout(r, 90));
    unsub();
    const countAfterUnsub = fetchSpy.mock.calls.length;
    await new Promise((r) => setTimeout(r, 60));

    expect(received.length).toBeGreaterThanOrEqual(2);
    expect(received[received.length - 1][0].runCount).toBeGreaterThan(received[0][0].runCount ?? 0);
    expect(fetchSpy.mock.calls.length).toBe(countAfterUnsub);
  });
});
