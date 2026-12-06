import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type StorageError, isStorageError } from '@pulse-coder/storage';
import { createCanvasCompatibilityStore, type LegacyCanvas } from '@pulse-coder/storage/canvas';
import { openSqliteStorage } from '@pulse-coder/storage/sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { executeCanvasAgentTool } from './agent-canvas-tools.js';
import { createVpsEngineTools } from './agent-engine-tools.js';
import { GLOBAL_CHAT_SCOPE_ID } from './shares.js';

describe('agent-canvas-tools empty-canvas guard', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function createTestStorage() {
    const dir = await mkdtemp(join(tmpdir(), 'vps-canvas-tools-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const storage = await openSqliteStorage({ path: join(dir, 'canvas.sqlite') });
    cleanups.push(() => storage.close());
    return storage;
  }

  it('refuses empty canvas overwrite on non-delete mutations when persisted canvas is non-empty', async () => {
    const storage = await createTestStorage();
    const compat = createCanvasCompatibilityStore(storage.canvas);
    await compat.writeCanvas('ws-1', {
      version: 2,
      nodes: [
        { id: 'n1', type: 'text', title: 'Keep Me', x: 0, y: 0, width: 240, height: 120, data: { content: 'safe' } },
      ],
      edges: [{ id: 'e1', source: 'n1', target: 'n1' }],
    } as LegacyCanvas);

    // Simulate a stale/partially-loaded initial read where edges are present while placements came back empty,
    // while the real persisted snapshot in SQLite still holds the existing node.
    const origRead = storage.canvas.read.bind(storage.canvas);
    let readCount = 0;
    const partialCanvasRepo = {
      ...storage.canvas,
      read: async (workspaceId: string) => {
        const snap = await origRead(workspaceId);
        if (!snap || workspaceId !== 'ws-1') return snap;
        readCount += 1;
        return readCount === 1 ? { ...snap, placements: [] } : snap;
      },
    };
    const partialStorage = { ...storage, canvas: partialCanvasRepo };

    let caught: unknown = null;
    try {
      await executeCanvasAgentTool('canvas_delete_edge', { edgeId: 'e1' }, partialStorage, 'ws-1');
    } catch (err) {
      caught = err;
    }

    expect(isStorageError(caught)).toBe(true);
    expect((caught as StorageError).code).toBe('invalid_argument');

    // Persisted canvas must remain intact.
    const after = await compat.readCanvas('ws-1');
    expect(after?.nodes).toHaveLength(1);
    expect(after?.nodes?.[0]?.id).toBe('n1');
  });

  it('never passes allowEmpty on canvas_create_node and allows emptying only when deleting the last node', async () => {
    const storage = await createTestStorage();
    const compat = createCanvasCompatibilityStore(storage.canvas);
    await compat.writeCanvas('ws-1', {
      version: 2,
      nodes: [
        { id: 'n1', type: 'text', title: 'Existing', x: 0, y: 0, width: 240, height: 120, data: { content: 'a' } },
      ],
      edges: [],
    } as LegacyCanvas);

    const created = (await executeCanvasAgentTool(
      'canvas_create_node',
      { type: 'text', title: 'Second', content: 'b' },
      storage,
      'ws-1',
    )) as { ok: boolean; node: { id: string } };
    expect(created.ok).toBe(true);

    // Direct empty overwrite without allowEmpty must throw StorageError('invalid_argument').
    const current = await compat.readCanvas('ws-1');
    await expect(
      compat.writeCanvas('ws-1', { ...current, nodes: [], edges: [] } as LegacyCanvas),
    ).rejects.toMatchObject({ code: 'invalid_argument' });

    // Delete first node (1 node remains -> no allowEmpty needed).
    const delFirst = (await executeCanvasAgentTool('canvas_delete_node', { nodeId: 'n1' }, storage, 'ws-1')) as {
      ok: boolean;
    };
    expect(delFirst.ok).toBe(true);
    expect((await compat.readCanvas('ws-1'))?.nodes).toHaveLength(1);

    // Delete last remaining node (0 nodes remain -> intentional clear allowed).
    const delLast = (await executeCanvasAgentTool(
      'canvas_delete_node',
      { nodeId: created.node.id },
      storage,
      'ws-1',
    )) as { ok: boolean };
    expect(delLast.ok).toBe(true);
    expect((await compat.readCanvas('ws-1'))?.nodes).toHaveLength(0);
  });

  it('resolves canvas_create_agent_node default cwd from target workspace when called from global scope', async () => {
    const storage = await createTestStorage();
    const compat = createCanvasCompatibilityStore(storage.canvas);
    await compat.writeCanvas('ws-target', { version: 2, nodes: [], edges: [] } as LegacyCanvas, { allowEmpty: true });

    const tools = createVpsEngineTools({
      storage,
      workspaceId: GLOBAL_CHAT_SCOPE_ID,
      workDir: '/srv/daemon-default',
      signal: new AbortController().signal,
      resolveWorkspaceWorkDir: async (targetWs) => (targetWs === 'ws-target' ? '/srv/projects/target-repo' : '/srv/other'),
    });

    const result = (await tools.canvas_create_agent_node.execute?.(
      { workspaceId: 'ws-target', agentType: 'codex', prompt: 'Review PR' },
      {} as never,
    )) as { ok: boolean; node: { id: string; type: string; data: Record<string, unknown> } };

    expect(result.ok).toBe(true);
    expect(result.node.type).toBe('agent');
    expect(result.node.data.cwd).toBe('/srv/projects/target-repo');
    expect(result.node.data.agentType).toBe('codex');
  });
});
