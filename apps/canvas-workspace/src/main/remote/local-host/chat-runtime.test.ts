import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDesktopVpsBody } from '../../agent/conversation-runtime/vps-conversation-runner';
import {
  rememberTurnExecution,
  resolveTurnExecution,
  resolveVpsRunnerDeps,
} from '../chat-room/execution';
import { saveRemoteWorkspaceConfig } from '../config';
import { loadOrCreateLocalHostConfig } from './index';

const loopback = 'http://127.0.0.1:4798';
let dir: string;
let token: string;
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pulse-chat-route-'));
  const hostPath = join(dir, 'local-host.json');
  vi.stubEnv('PULSE_LOCAL_HOST_CONFIG', hostPath);
  vi.stubEnv('PULSE_CANVAS_REMOTE_CONFIG', join(dir, 'remote-workspaces.json'));
  token = loadOrCreateLocalHostConfig(hostPath, 4798).token;
  vi.stubGlobal('fetch', request);
  request.mockImplementation(async () => Response.json({ ok: true, configured: true }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('automatic LAN execution', () => {
  it.each(['w', '__global_chat__'])(
    'rechecks the running host and model for each turn in %s',
    async (workspaceId) => {
      request.mockRejectedValueOnce(new Error('offline'));
      expect(await resolveVpsRunnerDeps(workspaceId)).toBeNull();
      request
        .mockResolvedValueOnce(Response.json({ ok: true }))
        .mockResolvedValueOnce(Response.json({ configured: false }));
      expect(await resolveVpsRunnerDeps(workspaceId)).toBeNull();
      const deps = await resolveVpsRunnerDeps(workspaceId);
      expect(await deps?.resolveTarget()).toMatchObject({
        endpoint: loopback,
        remoteWorkspaceId: workspaceId,
        token,
      });
      expect(request).toHaveBeenLastCalledWith(
        `${loopback}/v1/agent/status?workspaceId=${workspaceId}`,
        expect.objectContaining({
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
    },
  );

  it('only auto-selects a local binding, respects preferences, and pins ongoing LAN runs', async () => {
    const binding = {
      kind: 'vps' as const,
      endpoint: 'http://192.168.0.5:4798',
      token,
      remoteWorkspaceId: 'target',
    };
    saveRemoteWorkspaceConfig('w', binding);
    const deps = await resolveVpsRunnerDeps('w');
    expect(await deps?.resolveTarget()).toMatchObject({
      endpoint: loopback,
      remoteWorkspaceId: 'target',
    });
    saveRemoteWorkspaceConfig('w', { ...binding, chatRuntime: 'local' });
    expect(await resolveVpsRunnerDeps('w')).toBeNull();
    saveRemoteWorkspaceConfig('w', { ...binding, storage: 'local' });
    expect(await resolveVpsRunnerDeps('w')).toBeNull();
    const remote = { ...binding, token: 'external', endpoint: 'https://example.com' };
    saveRemoteWorkspaceConfig('w', remote);
    expect(await resolveVpsRunnerDeps('w')).toBeNull();
    saveRemoteWorkspaceConfig('w', { ...remote, chatRuntime: 'vps' });
    const explicit = await resolveVpsRunnerDeps('w');
    expect(await explicit?.resolveTarget()).toMatchObject({ endpoint: remote.endpoint });
    expect(await deps?.resolveTarget()).toMatchObject({ endpoint: loopback });
  });

  it('keeps turns needing desktop capabilities on this computer', async () => {
    expect(
      await resolveVpsRunnerDeps('w', request, { plugins: [{ id: 'p', name: 'Private' }] }),
    ).toBeNull();
    expect(
      await resolveVpsRunnerDeps('w', request, {
        tabs: [{ id: 't', kind: 'terminal', title: 'Shell' }],
      }),
    ).toBeNull();
    expect(
      await resolveVpsRunnerDeps('w', request, undefined, [{ id: 'a', path: '/image' }]),
    ).toBeNull();
    expect(
      await resolveVpsRunnerDeps('w', request, undefined, [], '@[role:x|Peer] help'),
    ).toBeNull();
    expect(await resolveVpsRunnerDeps('w', request, { executionMode: 'ask' })).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('consumes an execution decision once, including offline mode, and expires abandoned sends', async () => {
    const input = {
      message: 'go',
      trace: { runId: 'reserved', submittedAt: 1 },
      requestContext: { expectedConversationSessionId: 's' },
    };
    const runner = await resolveVpsRunnerDeps('w');
    request.mockClear();
    rememberTurnExecution('w', input, runner);
    expect(await resolveTurnExecution('w', input)).toBe(runner);
    rememberTurnExecution('w', input, null);
    expect(await resolveTurnExecution('w', input)).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(await resolveTurnExecution('w', input)).toBeTruthy();
    vi.useFakeTimers();
    try {
      rememberTurnExecution('w', input, null);
      vi.advanceTimersByTime(30_001);
      expect(await resolveTurnExecution('w', input)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves the trace id and workspace on a queued LAN turn', async () => {
    const deps = (await resolveVpsRunnerDeps('w'))!;
    const target = (await deps.resolveTarget())!;
    const body = await buildDesktopVpsBody(deps, target, 'c', {
      message: 'go',
      trace: { runId: 'r', submittedAt: 1 },
    });
    expect(body).toMatchObject({
      workspaceId: 'w',
      sessionId: 'c',
      runId: 'r',
      message: 'go',
      clientId: deps.clientId,
    });
    expect(body).not.toHaveProperty('attachments');
  });
});
