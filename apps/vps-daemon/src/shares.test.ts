import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ShareTokenStore } from './shares.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('ShareTokenStore concurrent persistence', () => {
  it('serializes background usage persistence with concurrent create and revoke writes without ENOENT races', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulse-vps-shares-race-'));
    tempDirs.push(dir);
    const store = new ShareTokenStore(dir);
    await store.load();

    // Create initial token, then trigger unawaited background persist via authenticateToken
    // right alongside bursts of concurrent create/revoke calls.
    const first = await store.create({ workspaceId: 'ws-race', role: 'viewer', label: 'v1' });
    const principal = store.authenticateToken(first.token, 'admin-secret');
    expect(principal?.kind).toBe('share');

    const created = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.create({
          workspaceId: 'ws-race',
          role: idx % 2 === 0 ? 'editor' : 'collaborator',
          label: `burst-${idx}`,
        }),
      ),
    );
    expect(created).toHaveLength(12);

    const revoked = await Promise.all(created.slice(0, 4).map((rec) => store.revoke(rec.id)));
    expect(revoked).toEqual([true, true, true, true]);

    const reloaded = new ShareTokenStore(dir);
    await reloaded.load();
    expect(reloaded.list('ws-race')).toHaveLength(1 + 12 - 4);

    // No leaked .tmp files remain after serialized atomic renames.
    const files = await readdir(dir);
    expect(files.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
