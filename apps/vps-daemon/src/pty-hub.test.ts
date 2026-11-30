import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkspaceDirRegistry } from './agent-workdir.js';
import {
  buildAugmentedPath,
  type ManagedPtyProcess,
  PtyHub,
  type PtySpawner,
  missedOutput,
  resolveSpawnCwd,
} from './pty-hub.js';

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

describe('buildAugmentedPath', () => {
  it('prepends existing user CLI bins and newest nvm version ahead of existing PATH', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'pty-home-'));
    const localBin = join(fakeHome, '.local', 'bin');
    const pnpmBin = join(fakeHome, '.local', 'share', 'pnpm');
    const nvm20 = join(fakeHome, '.nvm', 'versions', 'node', 'v20.11.0', 'bin');
    const nvm22 = join(fakeHome, '.nvm', 'versions', 'node', 'v22.14.0', 'bin');
    mkdirSync(localBin, { recursive: true });
    mkdirSync(pnpmBin, { recursive: true });
    mkdirSync(nvm20, { recursive: true });
    mkdirSync(nvm22, { recursive: true });

    const parts = buildAugmentedPath('/usr/bin:/bin', fakeHome).split(':');
    expect(parts.indexOf(localBin)).toBeGreaterThanOrEqual(0);
    expect(parts.indexOf(pnpmBin)).toBeGreaterThanOrEqual(0);
    expect(parts.indexOf(nvm22)).toBeGreaterThanOrEqual(0);
    expect(parts.indexOf(nvm20)).toBeGreaterThan(parts.indexOf(nvm22));
    expect(parts.indexOf('/usr/bin')).toBeGreaterThan(parts.indexOf(nvm20));
  });

  it('serves GET /v1/runtime/check-command through the HTTP server', async () => {
    const { startVpsDaemon } = await import('./server.js');
    const root = mkdtempSync(join(tmpdir(), 'pty-check-route-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'check-cmd-tok',
      dataDir,
      workDir: root,
      writeRuntimeDescriptor: false,
    });
    try {
      const res = await fetch(`${daemon.url}/v1/runtime/check-command?command=node`, {
        headers: { Authorization: 'Bearer check-cmd-tok' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; available: boolean; path?: string };
      expect(body.ok).toBe(true);
      expect(body.available).toBe(true);
      expect(body.path).toBeTruthy();
    } finally {
      await daemon.close();
    }
  });
});
