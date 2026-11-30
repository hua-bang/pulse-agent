import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startVpsDaemon, type RunningVpsDaemon } from './server.js';

const TOKEN = 'test-fs-browse-token';

describe('vps-daemon /v1/fs/* browse & edit endpoints', () => {
  let daemon: RunningVpsDaemon | null = null;
  let rootDir = '';

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
    if (rootDir) {
      rmSync(rootDir, { recursive: true, force: true });
      rootDir = '';
    }
  });

  async function boot() {
    rootDir = mkdtempSync(join(tmpdir(), 'vps-fs-browse-'));
    const dataDir = join(rootDir, 'data');
    const workDir = join(rootDir, 'project');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(workDir, 'src'), { recursive: true });
    mkdirSync(join(workDir, 'node_modules'), { recursive: true });
    writeFileSync(join(workDir, 'README.md'), '# Hello VPS\n', 'utf8');
    writeFileSync(join(workDir, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    writeFileSync(join(workDir, '.secret'), 'hidden', 'utf8');
    writeFileSync(join(workDir, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
    daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: TOKEN,
      dataDir,
      workDir,
      writeRuntimeDescriptor: false,
    });
    return { daemon, workDir };
  }

  it('lists entries, previews, saves with optimistic lock, and creates/renames/trashes entries', async () => {
    const { daemon: d, workDir } = await boot();
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

    // 1. List entries (hidden excluded by default)
    const listRes = await fetch(`${d.url}/v1/fs/entries?path=${encodeURIComponent(workDir)}&maxDepth=1`, { headers });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      ok: boolean;
      entries: Array<{ name: string; type: string; children?: Array<{ name: string }> }>;
    };
    expect(listBody.ok).toBe(true);
    const names = listBody.entries.map((e) => e.name);
    expect(names).toContain('src');
    expect(names).toContain('README.md');
    expect(names).not.toContain('node_modules');
    expect(names).not.toContain('.secret');
    expect(listBody.entries.find((e) => e.name === 'src')?.children?.map((c) => c.name)).toEqual(['index.ts']);

    // 2. Preview text file & binary file
    const readmePath = join(workDir, 'README.md');
    const previewRes = await fetch(`${d.url}/v1/fs/preview?path=${encodeURIComponent(readmePath)}`, { headers });
    const previewBody = (await previewRes.json()) as { ok: boolean; kind: string; content?: string; version?: string };
    expect(previewBody.ok).toBe(true);
    expect(previewBody.kind).toBe('text');
    expect(previewBody.content).toBe('# Hello VPS\n');
    expect(previewBody.version).toBeTruthy();

    const binRes = await fetch(`${d.url}/v1/fs/preview?path=${encodeURIComponent(join(workDir, 'bin.dat'))}`, {
      headers,
    });
    expect(await binRes.json()).toEqual({ ok: true, kind: 'unsupported' });

    // 3. Save with matching version, then conflict on stale version
    const saveRes = await fetch(`${d.url}/v1/fs/save`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filePath: readmePath,
        content: '# Updated VPS\n',
        expectedVersion: previewBody.version,
      }),
    });
    const saveBody = (await saveRes.json()) as { ok: boolean; version?: string };
    expect(saveBody.ok).toBe(true);
    expect(saveBody.version).toBeTruthy();
    expect(saveBody.version).not.toBe(previewBody.version);

    const conflictRes = await fetch(`${d.url}/v1/fs/save`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filePath: readmePath,
        content: '# Stale\n',
        expectedVersion: previewBody.version,
      }),
    });
    const conflictBody = (await conflictRes.json()) as { ok: boolean; conflict?: boolean };
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.conflict).toBe(true);

    // 4. Create, rename, and trash
    const createRes = await fetch(`${d.url}/v1/fs/create`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ rootPath: workDir, parentPath: workDir, name: 'draft.md', kind: 'file' }),
    });
    const createBody = (await createRes.json()) as { ok: boolean; path?: string };
    expect(createBody).toEqual({ ok: true, path: join(workDir, 'draft.md') });

    const renameRes = await fetch(`${d.url}/v1/fs/rename`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ rootPath: workDir, entryPath: join(workDir, 'draft.md'), newName: 'final.md' }),
    });
    expect(await renameRes.json()).toEqual({ ok: true, path: join(workDir, 'final.md') });

    const trashRes = await fetch(`${d.url}/v1/fs/trash`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ rootPath: workDir, entryPath: join(workDir, 'final.md') }),
    });
    expect(await trashRes.json()).toEqual({ ok: true, path: join(workDir, 'final.md') });
  });

  it('rejects viewer tokens and confines collaborator share tokens to workDir', async () => {
    const { daemon: d, workDir } = await boot();
    const adminHeaders = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

    const viewerShareRes = await fetch(`${d.url}/v1/shares`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ workspaceId: 'ws-1', role: 'viewer', label: 'v' }),
    });
    const viewerShare = (await viewerShareRes.json()) as { share: { token: string } };

    const collabShareRes = await fetch(`${d.url}/v1/shares`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ workspaceId: 'ws-1', role: 'collaborator', label: 'c' }),
    });
    const collabShare = (await collabShareRes.json()) as { share: { token: string } };

    const viewerList = await fetch(`${d.url}/v1/fs/entries?path=${encodeURIComponent(workDir)}`, {
      headers: { Authorization: `Bearer ${viewerShare.share.token}` },
    });
    expect(viewerList.status).toBe(403);

    const insideRes = await fetch(`${d.url}/v1/fs/entries?path=${encodeURIComponent(workDir)}`, {
      headers: { Authorization: `Bearer ${collabShare.share.token}` },
    });
    expect(insideRes.status).toBe(200);

    const outsideRes = await fetch(`${d.url}/v1/fs/entries?path=${encodeURIComponent(rootDir)}`, {
      headers: { Authorization: `Bearer ${collabShare.share.token}` },
    });
    expect(outsideRes.status).toBe(403);
  });
});
