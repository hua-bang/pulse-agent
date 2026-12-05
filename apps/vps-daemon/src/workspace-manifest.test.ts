import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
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
});
