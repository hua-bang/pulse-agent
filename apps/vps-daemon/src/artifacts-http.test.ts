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

async function startTestDaemon(): Promise<{ daemon: RunningVpsDaemon; token: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-vps-artifacts-'));
  tempDirs.push(dir);
  const token = 'test-admin-token';
  const daemon = await startVpsDaemon({
    host: '127.0.0.1',
    port: 0,
    token,
    dataDir: dir,
    writeRuntimeDescriptor: false,
  });
  daemons.push(daemon);
  return { daemon, token };
}

async function apiJson(
  url: string,
  token: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

describe('vps-daemon /v1/artifacts HTTP routes', () => {
  it('supports full CRUD, versioning, and listAll for admin principal', async () => {
    const { daemon, token } = await startTestDaemon();

    // Create
    const createdRes = await apiJson(`${daemon.url}/v1/artifacts`, token, {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-alpha',
        type: 'html',
        title: 'Revenue Chart',
        content: '<h1>v1</h1>',
      }),
    });
    expect(createdRes.status).toBe(200);
    const created = createdRes.body.artifact as { id: string; currentVersionId: string; versions: unknown[] };
    expect(created.id).toBeTruthy();
    expect(created.versions).toHaveLength(1);

    // Get
    const getRes = await apiJson(`${daemon.url}/v1/artifacts/${created.id}?workspaceId=ws-alpha`, token);
    expect(getRes.status).toBe(200);
    expect((getRes.body.artifact as { title: string }).title).toBe('Revenue Chart');

    // Add version
    const verRes = await apiJson(`${daemon.url}/v1/artifacts/${created.id}/versions`, token, {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws-alpha',
        content: '<h1>v2</h1>',
        prompt: 'update',
      }),
    });
    expect(verRes.status).toBe(200);
    const updatedVer = verRes.body.artifact as { versions: Array<{ id: string; content: string }>; currentVersionId: string };
    expect(updatedVer.versions).toHaveLength(2);
    expect(updatedVer.currentVersionId).toBe(updatedVer.versions[1].id);

    // Patch metadata
    const patchRes = await apiJson(`${daemon.url}/v1/artifacts/${created.id}`, token, {
      method: 'PATCH',
      body: JSON.stringify({
        workspaceId: 'ws-alpha',
        title: 'Revenue Chart v2',
        pinnedNodeId: 'node-1',
      }),
    });
    expect(patchRes.status).toBe(200);
    expect((patchRes.body.artifact as { title: string; pinnedNodeId?: string }).pinnedNodeId).toBe('node-1');

    // List scoped + listAll
    const listRes = await apiJson(`${daemon.url}/v1/artifacts?workspaceId=ws-alpha`, token);
    expect(listRes.status).toBe(200);
    expect(listRes.body.artifacts as unknown[]).toHaveLength(1);

    const listAllRes = await apiJson(`${daemon.url}/v1/artifacts`, token);
    expect(listAllRes.status).toBe(200);
    const summaries = listAllRes.body.artifacts as Array<{ id: string; versionCount: number }>;
    expect(summaries).toHaveLength(1);
    expect(summaries[0].versionCount).toBe(2);

    // Delete
    const delRes = await apiJson(`${daemon.url}/v1/artifacts/${created.id}?workspaceId=ws-alpha`, token, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    expect(delRes.body.ok).toBe(true);

    const afterDel = await apiJson(`${daemon.url}/v1/artifacts/${created.id}?workspaceId=ws-alpha`, token);
    expect(afterDel.status).toBe(404);
  });

  it('enforces viewer read-only and workspace scope isolation for share tokens', async () => {
    const { daemon, token } = await startTestDaemon();

    // Seed an artifact in ws-shared and another in ws-private
    const sharedRes = await apiJson(`${daemon.url}/v1/artifacts`, token, {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'ws-shared', type: 'svg', title: 'Shared Diagram', content: '<svg/>' }),
    });
    const sharedId = (sharedRes.body.artifact as { id: string }).id;

    const privRes = await apiJson(`${daemon.url}/v1/artifacts`, token, {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'ws-private', type: 'html', title: 'Secret', content: '<p>x</p>' }),
    });
    const privId = (privRes.body.artifact as { id: string }).id;

    // Issue a viewer share token scoped to ws-shared
    const shareRes = await apiJson(`${daemon.url}/v1/shares`, token, {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'ws-shared', role: 'viewer', label: 'Guest' }),
    });
    expect(shareRes.status).toBe(200);
    const viewerToken = (shareRes.body.share as { token: string }).token;

    // Viewer can read its workspace artifact
    const getShared = await apiJson(`${daemon.url}/v1/artifacts/${sharedId}?workspaceId=ws-shared`, viewerToken);
    expect(getShared.status).toBe(200);

    // Viewer listAll returns scoped summary only
    const listAllViewer = await apiJson(`${daemon.url}/v1/artifacts`, viewerToken);
    expect(listAllViewer.status).toBe(200);
    const viewerSummaries = listAllViewer.body.artifacts as Array<{ id: string; versionCount: number }>;
    expect(viewerSummaries).toHaveLength(1);
    expect(viewerSummaries[0].id).toBe(sharedId);
    expect(viewerSummaries[0].versionCount).toBe(1);

    // Viewer cannot read foreign workspace
    const getForeign = await apiJson(`${daemon.url}/v1/artifacts/${privId}?workspaceId=ws-private`, viewerToken);
    expect(getForeign.status).toBe(403);

    // Viewer cannot create, patch, or delete
    const postDenied = await apiJson(`${daemon.url}/v1/artifacts`, viewerToken, {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'ws-shared', type: 'html', title: 'Nope', content: '<p/>' }),
    });
    expect(postDenied.status).toBe(403);

    const patchDenied = await apiJson(`${daemon.url}/v1/artifacts/${sharedId}`, viewerToken, {
      method: 'PATCH',
      body: JSON.stringify({ workspaceId: 'ws-shared', title: 'Hijack' }),
    });
    expect(patchDenied.status).toBe(403);

    const delDenied = await apiJson(`${daemon.url}/v1/artifacts/${sharedId}?workspaceId=ws-shared`, viewerToken, {
      method: 'DELETE',
    });
    expect(delDenied.status).toBe(403);
  });
});
