import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRemoteStorage } from '@pulse-coder/storage/remote';
import { afterEach, describe, expect, it } from 'vitest';
import { startVpsDaemon, type RunningVpsDaemon } from './server.js';

describe('local desktop __workspaces__.json manifest overlay', () => {
  const dirs: string[] = [];
  const daemons: RunningVpsDaemon[] = [];

  afterEach(async () => {
    while (daemons.length) {
      await daemons.pop()!.close();
    }
    while (dirs.length) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('serves Desktop __workspaces__.json names/folders over storage RPC and allows first mobile commit', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'pulse-vps-manifest-'));
    const projectDir = join(dataDir, 'my-project');
    dirs.push(dataDir);
    await mkdir(projectDir, { recursive: true });

    await writeFile(
      join(dataDir, '__workspaces__.json'),
      JSON.stringify({
        activeId: 'ws-1001',
        workspaces: [
          {
            id: 'ws-1001',
            name: 'AI 研发画布',
            folderId: 'folder-work',
            rootFolder: projectDir,
          },
          {
            id: 'ws-1002',
            name: '日常笔记',
          },
        ],
        folders: [{ id: 'folder-work', name: '工作项目' }],
      }),
      'utf8',
    );

    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'test-admin-token-1234',
      dataDir,
      workDir: dataDir,
    });
    daemons.push(daemon);

    const remote = await openRemoteStorage({
      endpoint: daemon.url,
      token: 'test-admin-token-1234',
    });

    // Mobile H5 reads __workspaces__ even though Desktop never wrote it into SQLite.
    const manifest = await remote.canvas.read('__workspaces__');
    expect(manifest).not.toBeNull();
    expect(manifest?.revision).toBe(0);
    expect(manifest?.metadata?.workspaces).toEqual([
      {
        id: 'ws-1001',
        name: 'AI 研发画布',
        folderId: 'folder-work',
        rootFolder: projectDir,
      },
      {
        id: 'ws-1002',
        name: '日常笔记',
      },
    ]);
    expect(manifest?.metadata?.folders).toEqual([{ id: 'folder-work', name: '工作项目' }]);

    // First mobile commit using revision 0 updates rootFolder, clears folderId, and removes folders.
    const movedDir = join(dataDir, 'moved-project');
    await mkdir(movedDir, { recursive: true });
    const commitReceipt = await remote.canvas.commit({
      workspaceId: '__workspaces__',
      expectedRevision: manifest!.revision,
      metadata: {
        version: 2,
        workspaces: [
          { id: 'ws-1001', name: 'AI 研发画布（手机改名）', rootFolder: movedDir },
        ],
        folders: [],
        updatedAt: Date.now() + 5_000,
      },
    });
    expect(commitReceipt.revision).toBe(1);

    const afterCommit = await remote.canvas.read('__workspaces__');
    const wsList = afterCommit?.metadata?.workspaces as Array<{
      id: string;
      name?: string;
      folderId?: string;
      rootFolder?: string;
    }>;
    expect(wsList.find((w) => w.id === 'ws-1001')).toEqual({
      id: 'ws-1001',
      name: 'AI 研发画布（手机改名）',
      rootFolder: movedDir,
    });
    expect(wsList.find((w) => w.id === 'ws-1002')).toEqual({
      id: 'ws-1002',
      name: '日常笔记',
    });
    expect(afterCommit?.metadata?.folders).toEqual([]);

    // Restarting the daemon must keep the newer SQLite rootFolder instead of reverting to stale disk JSON.
    await daemon.close();
    daemons.pop();
    const restarted = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'test-admin-token-1234',
      dataDir,
      workDir: dataDir,
    });
    daemons.push(restarted);

    const statusRes = await fetch(`${restarted.url}/v1/agent/status?workspaceId=ws-1001`, {
      headers: { Authorization: 'Bearer test-admin-token-1234' },
    });
    const statusBody = (await statusRes.json()) as { ok: boolean; cwd?: string };
    expect(statusBody.ok).toBe(true);
    expect(statusBody.cwd).toBe(movedDir);
  });

  it('enforces single-hop rule by hiding remote/shared workspaces mounted from another host while keeping self local-host workspaces', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'pulse-vps-single-hop-'));
    dirs.push(dataDir);
    const ownToken = 'own-mac-a-admin-token-9999';

    await writeFile(
      join(dataDir, '__workspaces__.json'),
      JSON.stringify({
        workspaces: [
          { id: 'ws-native', name: 'A 本机工作区' },
          { id: 'ws-self-lan', name: 'A 本机局域网共享' },
          { id: 'ws-from-b-share', name: 'B 分享的画布' },
          { id: 'ws-from-b-vps', name: 'B 挂载的远端画布' },
        ],
      }),
      'utf8',
    );
    await writeFile(
      join(dataDir, 'remote-workspaces.json'),
      JSON.stringify({
        workspaces: {
          'ws-self-lan': { kind: 'vps', endpoint: 'http://192.168.1.10:4770', token: ownToken },
          'ws-from-b-share': {
            kind: 'vps',
            endpoint: 'https://mac-b.example.com',
            token: 'share-tok-b',
            shareRole: 'collaborator',
          },
          'ws-from-b-vps': {
            kind: 'vps',
            endpoint: 'https://vps-b.example.com',
            token: 'admin-tok-b',
            storage: 'vps',
          },
        },
      }),
      'utf8',
    );

    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: ownToken,
      dataDir,
      workDir: dataDir,
    });
    daemons.push(daemon);

    const remote = await openRemoteStorage({ endpoint: daemon.url, token: ownToken });
    for (const id of ['ws-native', 'ws-self-lan', 'ws-from-b-share', 'ws-from-b-vps']) {
      await remote.canvas.commit({ workspaceId: id, expectedRevision: null, metadata: { version: 2 } });
    }

    const listed = await remote.canvas.list({ limit: 50 });
    expect(listed.items.map((i) => i.workspaceId).sort()).toEqual(['ws-native', 'ws-self-lan']);

    const manifest = await remote.canvas.read('__workspaces__');
    const ids = ((manifest?.metadata?.workspaces as Array<{ id: string }>) ?? []).map((w) => w.id).sort();
    expect(ids).toEqual(['ws-native', 'ws-self-lan']);
  });

  it('mirrors admin __workspaces__ commits back to Desktop __workspaces__.json so pushed canvases appear on Mac', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'pulse-vps-manifest-disk-sync-'));
    dirs.push(dataDir);

    await writeFile(
      join(dataDir, '__workspaces__.json'),
      JSON.stringify({
        activeId: 'ws-local-1',
        workspaces: [{ id: 'ws-local-1', name: 'Mac Local' }],
        folders: [{ id: 'f1', name: 'My Folder' }],
      }),
      'utf8',
    );

    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'sync-disk-token',
      dataDir,
      workDir: dataDir,
    });
    daemons.push(daemon);

    const remote = await openRemoteStorage({ endpoint: daemon.url, token: 'sync-disk-token' });
    const current = await remote.canvas.read('__workspaces__');
    await remote.canvas.commit({
      workspaceId: '__workspaces__',
      expectedRevision: current!.revision,
      metadata: {
        version: 2,
        workspaces: [
          { id: 'ws-local-1', name: 'Mac Local' },
          { id: 'ws-pushed-from-vps', name: 'VPS1 Pushed Board', createdAt: 12345 },
        ],
        updatedAt: Date.now() + 2_000,
      },
    });

    const onDisk = JSON.parse(await readFile(join(dataDir, '__workspaces__.json'), 'utf8')) as {
      activeId: string;
      workspaces: Array<{ id: string; name: string }>;
      folders: Array<{ id: string; name: string }>;
    };
    expect(onDisk.activeId).toBe('ws-local-1');
    expect(onDisk.folders).toEqual([{ id: 'f1', name: 'My Folder' }]);
    expect(onDisk.workspaces.map((w) => ({ id: w.id, name: w.name }))).toEqual([
      { id: 'ws-local-1', name: 'Mac Local' },
      { id: 'ws-pushed-from-vps', name: 'VPS1 Pushed Board' },
    ]);
  });
});

