import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createArtifactStore, type ArtifactChangeEvent } from './artifacts.js';

describe('createArtifactStore', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('supports CRUD, versioning, listAll across scopes (including __global_chat__), and onChange notifications', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'pulse-artifacts-'));
    dirs.push(rootDir);
    const events: ArtifactChangeEvent[] = [];
    const store = createArtifactStore({ rootDir, onChange: (ev) => events.push(ev) });

    const created = await store.create('ws-alpha', {
      type: 'html',
      title: 'Dashboard',
      content: '<h1>v1</h1>',
      prompt: 'build dashboard',
    });
    expect(created.workspaceId).toBe('ws-alpha');
    expect(created.versions).toHaveLength(1);

    const v2 = await store.addVersion('ws-alpha', created.id, {
      content: '<h1>v2</h1>',
      prompt: 'refine',
    });
    expect(v2?.versions).toHaveLength(2);
    expect((await store.getCurrentVersionContent('ws-alpha', created.id))?.content).toBe('<h1>v2</h1>');

    const updated = await store.update('ws-alpha', created.id, { title: 'Dashboard v2', pinnedNodeId: 'node-1' });
    expect(updated?.title).toBe('Dashboard v2');
    expect(updated?.pinnedNodeId).toBe('node-1');

    const globalArt = await store.create('__global_chat__', {
      type: 'svg',
      title: 'Global Diagram',
      content: '<svg></svg>',
    });
    expect(globalArt.workspaceId).toBe('__global_chat__');

    const all = await store.listAll();
    expect(all.map((a) => a.id).sort()).toEqual([created.id, globalArt.id].sort());
    expect(all.find((a) => a.id === created.id)?.versionCount).toBe(2);

    expect(await store.delete('ws-alpha', created.id)).toBe(true);
    expect(await store.get('ws-alpha', created.id)).toBeNull();
    expect(events.map((e) => e.kind)).toEqual(['create', 'update', 'update', 'create', 'delete']);
  });

  it('rejects unsafe workspaceIds with path traversal', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'pulse-artifacts-safe-'));
    dirs.push(rootDir);
    const store = createArtifactStore({ rootDir });

    await expect(store.list('../escape')).rejects.toThrow(/Invalid artifact workspaceId/);
    await expect(store.create('a/b', { type: 'html', title: 'Bad', content: '' })).rejects.toThrow(/Invalid artifact workspaceId/);
  });
});
