import type { PulseStorage } from '@pulse-coder/storage';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetRemoteWorkspaceNameSyncCache,
  syncRemoteWorkspaceNames,
  type SyncRemoteWorkspaceNamesDeps,
} from './workspace-names';

describe('syncRemoteWorkspaceNames', () => {
  beforeEach(() => {
    resetRemoteWorkspaceNameSyncCache();
  });

  it('batches remote workspace names per VPS endpoint, merges existing manifest entries, and deduplicates repeats', async () => {
    const read = vi.fn(async () => ({
      workspaceId: '__workspaces__',
      revision: 3,
      placements: [],
      edges: [],
      metadata: {
        workspaces: [
          { id: 'ws-existing-only-on-vps', name: 'VPS Only' },
          { id: 'ws-1', name: 'Old Name' },
        ],
      },
    }));
    const commit = vi.fn(async () => ({ workspaceId: '__workspaces__', revision: 4 }));

    const deps: SyncRemoteWorkspaceNamesDeps = {
      getConfig: (id: string) =>
        id === 'local-only'
          ? undefined
          : id === 'viewer-ws'
            ? { kind: 'vps' as const, endpoint: 'https://vps.example', remoteWorkspaceId: 'ws-viewer', shareRole: 'viewer' as const }
            : id === 'ws-1'
              ? { kind: 'vps' as const, endpoint: 'https://vps.example', remoteWorkspaceId: id, cwd: '/root/pulse-agent' }
              : { kind: 'vps' as const, endpoint: 'https://vps.example', remoteWorkspaceId: id },
      resolveTarget: async (id: string) => ({
        workspaceId: id,
        remoteWorkspaceId: id,
        endpoint: 'https://vps.example',
        token: 'tok-admin',
      }),
      getStorage: async (id: string) => ({
        storage: { canvas: { read, commit } } as unknown as Pick<PulseStorage, 'canvas'>,
        target: { workspaceId: id, remoteWorkspaceId: id, endpoint: 'https://vps.example', token: 'tok-admin' },
      }),
    };

    const manifest = {
      folders: [
        { id: 'f-ai', name: 'AI 项目' },
        { id: 'f-local', name: '仅本地文件夹' },
      ],
      workspaces: [
        { id: 'ws-1', name: 'Pulse Canvas', folderId: 'f-ai', icon: { kind: 'emoji', value: '🚀' } },
        { id: 'ws-2', name: 'AI 实践化' },
        { id: 'local-only', name: 'Local', folderId: 'f-local' },
        { id: 'viewer-ws', name: 'ReadOnly' },
        { id: 'ws-raw-id', name: 'ws-raw-id' },
      ],
    };

    await syncRemoteWorkspaceNames(manifest, deps);

    expect(read).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: '__workspaces__',
        expectedRevision: 3,
        metadata: expect.objectContaining({
          workspaces: [
            { id: 'ws-existing-only-on-vps', name: 'VPS Only' },
            { id: 'ws-1', name: 'Pulse Canvas', folderId: 'f-ai', icon: { kind: 'emoji', value: '🚀' }, rootFolder: '/root/pulse-agent' },
            { id: 'ws-2', name: 'AI 实践化' },
          ],
          folders: [{ id: 'f-ai', name: 'AI 项目' }],
        }),
      }),
    );

    // Identical manifest save should not trigger a second network read/commit.
    await syncRemoteWorkspaceNames(manifest, deps);
    expect(read).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(1);
  });
});
