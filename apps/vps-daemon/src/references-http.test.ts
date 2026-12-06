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

describe('vps-daemon /v1/references HTTP routes', () => {
  it('supports GET/PUT for admin and enforces viewer read-only scope isolation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulse-vps-refs-'));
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

    const initial = await fetch(`${daemon.url}/v1/references?workspaceId=ws-1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ ok: true, references: [] });

    const refs = [{ kind: 'url', id: 'u1', url: 'https://example.com', title: 'Docs' }];
    const saved = await fetch(`${daemon.url}/v1/references`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', references: refs }),
    });
    expect(saved.status).toBe(200);

    const shareRes = await fetch(`${daemon.url}/v1/shares`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', role: 'viewer', label: 'Guest' }),
    });
    const viewerToken = ((await shareRes.json()) as { share: { token: string } }).share.token;

    const viewerRead = await fetch(`${daemon.url}/v1/references?workspaceId=ws-1`, {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerRead.status).toBe(200);
    expect(await viewerRead.json()).toEqual({ ok: true, references: refs });

    const viewerWrite = await fetch(`${daemon.url}/v1/references`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${viewerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', references: [] }),
    });
    expect(viewerWrite.status).toBe(403);
  });
});
