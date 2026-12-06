import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createReferenceStore, type ReferenceEntry } from './references.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('@pulse-coder/storage/references', () => {
  it('lists empty by default, persists references atomically, and rejects path traversal', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'pulse-storage-refs-'));
    tempDirs.push(rootDir);
    const store = createReferenceStore({ rootDir });

    expect(await store.list('ws-1')).toEqual([]);

    const entries: ReferenceEntry[] = [
      { kind: 'url', id: 'ref-1', url: 'https://example.com', title: 'Example' },
      { kind: 'artifact', workspaceId: '__global_chat__', artifactId: 'art-1', typeSnapshot: 'html' },
    ];
    await store.save('ws-1', entries);
    expect(await store.list('ws-1')).toEqual(entries);

    await expect(store.list('../escape')).rejects.toThrow(/Invalid workspaceId/);
    await expect(store.save('a/b', [])).rejects.toThrow(/Invalid workspaceId/);
  });
});
