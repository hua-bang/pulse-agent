import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebMountStore } from './web-mounts.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-web-mounts-'));
  tempDirs.push(dir);
  return dir;
}

describe('WebMountStore', () => {
  it('persists, deduplicates, and removes mounted external workspaces', async () => {
    const dir = await makeTempDir();
    const store = new WebMountStore(dir);

    expect(await store.load()).toEqual([]);

    const afterUpsert = await store.upsert({
      workspaceId: 'ws-lan-1',
      endpoint: 'http://192.168.1.10:4770/',
      token: 'share-tok-1',
      workspaceName: 'Mac LAN',
      shareLabel: 'Mac',
    });
    expect(afterUpsert).toHaveLength(1);
    expect(afterUpsert?.[0]?.endpoint).toBe('http://192.168.1.10:4770');

    // Reload from disk with a fresh instance
    const reloaded = new WebMountStore(dir);
    const loaded = await reloaded.load();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.workspaceId).toBe('ws-lan-1');
    expect(loaded[0]?.workspaceName).toBe('Mac LAN');

    // Reject invalid endpoints
    expect(await reloaded.upsert({ workspaceId: 'bad', endpoint: 'javascript:alert(1)', token: 'x' })).toBeNull();

    // Remove by workspaceId
    const afterRemove = await reloaded.remove('ws-lan-1');
    expect(afterRemove).toEqual([]);
  });

  it('replaces and merges mounts cleanly via replaceAll', async () => {
    const dir = await makeTempDir();
    const store = new WebMountStore(dir);

    const list = await store.replaceAll([
      { workspaceId: 'ws-a', endpoint: 'https://a.example.com', token: 'tok-a', workspaceName: 'A' },
      { workspaceId: 'ws-a', endpoint: 'https://a.example.com', token: 'tok-a-new', updatedAt: Date.now() + 1000 },
      { workspaceId: 'ws-b', endpoint: 'https://b.example.com', token: 'tok-b', workspaceName: 'B' },
    ]);
    expect(list).toHaveLength(2);
    const entryA = list.find((m) => m.workspaceId === 'ws-a');
    expect(entryA?.token).toBe('tok-a-new');
    expect(entryA?.workspaceName).toBe('A');
  });
});
