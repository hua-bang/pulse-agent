import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startVpsDaemon, type RunningVpsDaemon } from './server.js';

const daemons: RunningVpsDaemon[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('vps-daemon /v1/agent-roles and /v1/codex-sessions routes', () => {
  it('supports Agent Roles CRUD for admin and enforces viewer restrictions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulse-vps-roles-'));
    tempDirs.push(dir);
    const token = 'admin-tok';
    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token,
      dataDir: dir,
      writeRuntimeDescriptor: false,
    });
    daemons.push(daemon);

    // Save a role
    const createRes = await fetch(`${daemon.url}/v1/agent-roles`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Architect', prompt: 'Design clean systems' }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { ok: boolean; role: { id: string; name: string } };
    expect(created.role.name).toBe('Architect');

    // Settings
    const settingsRes = await fetch(`${daemon.url}/v1/agent-roles/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowRoleHandoff: true }),
    });
    expect(settingsRes.status).toBe(200);
    expect(await settingsRes.json()).toEqual({ ok: true, settings: { allowRoleHandoff: true } });

    // Viewer can list roles, cannot mutate roles or read codex sessions
    const shareRes = await fetch(`${daemon.url}/v1/shares`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', role: 'viewer', label: 'Guest' }),
    });
    const viewerToken = ((await shareRes.json()) as { share: { token: string } }).share.token;

    const viewerList = await fetch(`${daemon.url}/v1/agent-roles`, {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerList.status).toBe(200);
    expect(((await viewerList.json()) as { roles: unknown[] }).roles).toHaveLength(1);

    const viewerPost = await fetch(`${daemon.url}/v1/agent-roles`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Nope', prompt: 'x' }),
    });
    expect(viewerPost.status).toBe(403);

    const viewerCodex = await fetch(`${daemon.url}/v1/codex-sessions`, {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerCodex.status).toBe(403);

    // Delete role as admin
    const delRes = await fetch(`${daemon.url}/v1/agent-roles/${created.role.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, removed: true });

    // Viewer cannot call /v1/agy-sessions/*
    const viewerAgy = await fetch(`${daemon.url}/v1/agy-sessions/prepare`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: dir }),
    });
    expect(viewerAgy.status).toBe(403);
  });

  it('serves /v1/agy-sessions/{prepare,find-by-token,detect-new} for admin runtime sessions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulse-vps-agy-'));
    tempDirs.push(dir);
    const prevCliHome = process.env.AGY_CLI_HOME;
    const prevHooks = process.env.AGY_HOOKS_PATH;
    const prevCapture = process.env.PULSE_CANVAS_AGY_CAPTURE_DIR;
    process.env.AGY_CLI_HOME = join(dir, 'antigravity-cli');
    process.env.AGY_HOOKS_PATH = join(dir, 'config', 'hooks.json');
    process.env.PULSE_CANVAS_AGY_CAPTURE_DIR = join(dir, 'captures');

    try {
      const token = 'admin-agy-tok';
      const daemon = await startVpsDaemon({
        host: '127.0.0.1',
        port: 0,
        token,
        dataDir: join(dir, 'data'),
        writeRuntimeDescriptor: false,
      });
      daemons.push(daemon);

      const prepRes = await fetch(`${daemon.url}/v1/agy-sessions/prepare`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: '/remote/repo' }),
      });
      expect(prepRes.status).toBe(200);
      const prepJson = (await prepRes.json()) as {
        ok: boolean;
        baseline: { sessionIds: string[] };
        hook: { installed: boolean };
      };
      expect(prepJson.ok).toBe(true);
      expect(prepJson.baseline.sessionIds).toEqual([]);
      expect(prepJson.hook.installed).toBe(true);

      const findEmpty = await fetch(`${daemon.url}/v1/agy-sessions/find-by-token`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'agy_tok_12345678' }),
      });
      expect(findEmpty.status).toBe(200);
      expect(await findEmpty.json()).toEqual({ ok: true });

      const detectEmpty = await fetch(`${daemon.url}/v1/agy-sessions/detect-new`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baselineIds: [],
          launchStartedAtMs: Date.now(),
          cwd: '/remote/repo',
        }),
      });
      expect(detectEmpty.status).toBe(200);
      expect(await detectEmpty.json()).toEqual({ ok: true });
    } finally {
      if (prevCliHome === undefined) delete process.env.AGY_CLI_HOME;
      else process.env.AGY_CLI_HOME = prevCliHome;
      if (prevHooks === undefined) delete process.env.AGY_HOOKS_PATH;
      else process.env.AGY_HOOKS_PATH = prevHooks;
      if (prevCapture === undefined) delete process.env.PULSE_CANVAS_AGY_CAPTURE_DIR;
      else process.env.PULSE_CANVAS_AGY_CAPTURE_DIR = prevCapture;
    }
  });
});
