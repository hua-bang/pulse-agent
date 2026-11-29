import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceDirRegistry } from './agent-workdir.js';
import type { AuthPrincipal } from './shares.js';

const admin: AuthPrincipal = { kind: 'admin' };
const share = (workspaceId: string) => ({
  kind: 'share',
  share: { workspaceId, role: 'collaborator' },
}) as unknown as AuthPrincipal;

describe('WorkspaceDirRegistry', () => {
  let root = '';
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function setup() {
    root = await mkdtemp(join(tmpdir(), 'vps-workdir-'));
    const data = join(root, 'data');
    const fallback = join(root, 'home');
    const projectA = join(root, 'projects', 'a');
    const projectB = join(root, 'projects', 'b');
    for (const dir of [data, fallback, projectA, projectB]) await mkdir(dir, { recursive: true });
    return { data, fallback, projectA, projectB };
  }

  it('runs each workspace in its own folder and remembers it for clients that omit it', async () => {
    const { data, fallback, projectA, projectB } = await setup();
    const registry = new WorkspaceDirRegistry(data, fallback);
    expect(await registry.resolve('ws-a', projectA, admin)).toBe(projectA);
    expect(await registry.resolve('ws-b', projectB, admin)).toBe(projectB);
    // A web or shared member sends no folder.
    expect(await registry.resolve('ws-a', undefined, share('ws-a'))).toBe(projectA);
    // The mapping survives a daemon restart.
    const restarted = new WorkspaceDirRegistry(data, fallback);
    expect(await restarted.resolve('ws-b', undefined, admin)).toBe(projectB);
    expect(JSON.parse(await readFile(join(data, 'workspace-dirs.json'), 'utf8'))).toEqual({ 'ws-a': projectA, 'ws-b': projectB });
  });

  it('falls back to the daemon folder for unknown, missing, or relative folders', async () => {
    const { data, fallback } = await setup();
    const registry = new WorkspaceDirRegistry(data, fallback);
    expect(await registry.resolve('ws-a', undefined, admin)).toBe(fallback);
    expect(await registry.resolve('ws-a', join(root, 'missing'), admin)).toBe(fallback);
    expect(await registry.resolve('ws-a', 'relative/dir', admin)).toBe(fallback);
  });

  it('keeps share tokens inside the daemon folder and never lets them rebind a workspace', async () => {
    const { data, fallback, projectA } = await setup();
    const inside = join(fallback, 'repo');
    await mkdir(inside);
    const registry = new WorkspaceDirRegistry(data, fallback);
    expect(await registry.resolve('ws-a', projectA, share('ws-a'))).toBe(fallback);
    expect(await registry.resolve('ws-a', inside, share('ws-a'))).toBe(inside);
    expect(await registry.resolve('ws-a', undefined, admin)).toBe(fallback);
  });
});
