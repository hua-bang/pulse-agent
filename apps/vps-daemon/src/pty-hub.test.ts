import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkspaceDirRegistry } from './agent-workdir.js';
import { type ManagedPtyProcess, PtyHub, type PtySpawner, missedOutput, resolveSpawnCwd } from './pty-hub.js';

describe('resolveSpawnCwd', () => {
  const existing = mkdtempSync(join(tmpdir(), 'pty-cwd-'));
  const missing = join(existing, 'does-not-exist');

  it('keeps a requested folder that exists on this host', () => {
    expect(resolveSpawnCwd([existing, '/srv/other'], '/fallback')).toBe(existing);
  });

  it('falls back to the configured folder when the requested one is desktop-local', () => {
    expect(resolveSpawnCwd(['/Users/someone/project', existing], '/fallback')).toBe(existing);
  });

  it('expands ~ before checking existence', () => {
    expect(resolveSpawnCwd(['~'], '/fallback')).toBe(homedir());
  });

  it('uses the daemon default when no candidate exists', () => {
    expect(resolveSpawnCwd([missing, undefined, '  '], '/fallback')).toBe('/fallback');
  });
});

describe('missedOutput', () => {
  const record = { scrollback: 'abcdef', outputChars: 10 };

  it('returns nothing when the client is caught up', () => {
    expect(missedOutput(record, 10)).toBe('');
    expect(missedOutput(record, 12)).toBe('');
  });

  it('returns only the missed tail', () => {
    expect(missedOutput(record, 7)).toBe('def');
  });

  it('returns the whole scrollback when the gap exceeds it', () => {
    expect(missedOutput(record, 2)).toBe('abcdef');
  });
});

describe('PtyHub workspace folder', () => {
  function recordingSpawner(cwds: string[]): PtySpawner {
    return async (options) => {
      cwds.push(options.cwd);
      const proc: ManagedPtyProcess = {
        pid: 1,
        write: () => undefined,
        resize: () => undefined,
        kill: () => undefined,
        onData: () => undefined,
        onExit: () => undefined,
      };
      return proc;
    };
  }

  it('opens a Web terminal where the workspace agent runs, not in the daemon folder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pty-ws-'));
    const daemonDir = join(root, 'daemon');
    const projectDir = join(root, 'wayzao');
    mkdirSync(daemonDir);
    mkdirSync(projectDir);
    const registry = new WorkspaceDirRegistry(join(root, 'data'), daemonDir);
    // The owner's desktop chat taught the daemon this workspace's folder.
    await registry.resolve('ws-wayzao', projectDir, { kind: 'admin' });

    const cwds: string[] = [];
    const hub = new PtyHub(daemonDir, recordingSpawner(cwds), undefined, registry);
    await hub.spawnOrReuse({ id: 'web-1', workspaceId: 'ws-wayzao' });
    await hub.spawnOrReuse({ id: 'web-2', workspaceId: 'ws-other' });
    await hub.spawnOrReuse({ id: 'plain' });

    expect(cwds).toEqual([projectDir, daemonDir, daemonDir]);
  });

  it('remembers the folder a desktop terminal sends for later Web terminals', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pty-ws-'));
    const daemonDir = join(root, 'daemon');
    const projectDir = join(root, 'wayzao');
    mkdirSync(daemonDir);
    mkdirSync(projectDir);
    const registry = new WorkspaceDirRegistry(join(root, 'data'), daemonDir);
    const cwds: string[] = [];
    const hub = new PtyHub(daemonDir, recordingSpawner(cwds), undefined, registry);

    await hub.spawnOrReuse({
      id: 'desktop',
      workspaceId: 'ws-wayzao',
      cwd: '/Users/someone/wayzao',
      fallbackCwd: projectDir,
    });
    await hub.spawnOrReuse({ id: 'web', workspaceId: 'ws-wayzao' });

    expect(cwds).toEqual([projectDir, projectDir]);
  });
});
