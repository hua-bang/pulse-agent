import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceDirRegistry } from './agent-workdir.js';
import {
  buildAugmentedPath,
  type ManagedPtyProcess,
  PtyHub,
  type PtySpawner,
  missedOutput,
  parseLsofCwdOutput,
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

describe('multi-client PTY liveness and resize guards', () => {
  it('parses macOS lsof -Fn cwd output', () => {
    expect(parseLsofCwdOutput('p4210\nfcwd\nn/Users/colepol/project/Coder\n')).toBe(
      '/Users/colepol/project/Coder',
    );
    expect(parseLsofCwdOutput('p4210\nfcwd\n')).toBeNull();
  });

  it('does not resize an existing live PTY when a second client attaches', async () => {
    const resize = vi.fn();
    const spawner: PtySpawner = async () => ({
      pid: 999999,
      write: () => undefined,
      resize,
      kill: () => undefined,
      onData: () => undefined,
      onExit: () => undefined,
    });
    const root = mkdtempSync(join(tmpdir(), 'pty-reuse-'));
    const hub = new PtyHub(root, spawner);
    const first = await hub.spawnOrReuse({ id: 'live-1', cols: 140, rows: 40 });
    expect(first).toMatchObject({ ok: true, reused: false });
    const second = await hub.spawnOrReuse({ id: 'live-1', cols: 40, rows: 20 });
    expect(second).toMatchObject({ ok: true, reused: true });
    expect(resize).not.toHaveBeenCalled();
    // Live session still returns its fallback cwd even when /proc/<pid>/cwd is unreadable.
    expect(await hub.getCwd('live-1')).toBe(root);
    expect(await hub.getCwd('missing-session')).toBeNull();
  });

  it('returns 200 alive:true for live sessions and 404 alive:false for missing sessions on /v1/pty/:id/cwd', async () => {
    const { startVpsDaemon } = await import('./server.js');
    const root = mkdtempSync(join(tmpdir(), 'pty-cwd-http-'));
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const daemon = await startVpsDaemon({
      host: '127.0.0.1',
      port: 0,
      token: 'cwd-tok',
      dataDir,
      workDir: root,
      writeRuntimeDescriptor: false,
    });
    try {
      const headers = { Authorization: 'Bearer cwd-tok', 'Content-Type': 'application/json' };
      const missingRes = await fetch(`${daemon.url}/v1/pty/does-not-exist/cwd`, { headers });
      expect(missingRes.status).toBe(404);
      expect(await missingRes.json()).toMatchObject({ ok: false, alive: false, cwd: null });

      const spawnRes = await fetch(`${daemon.url}/v1/pty/spawn`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: 'live-http-1', cols: 120, rows: 32, cwd: root }),
      });
      expect(spawnRes.status).toBe(200);
      const liveRes = await fetch(`${daemon.url}/v1/pty/live-http-1/cwd`, { headers });
      expect(liveRes.status).toBe(200);
      const liveBody = (await liveRes.json()) as { ok: boolean; alive: boolean; cwd: string | null };
      expect(liveBody.ok).toBe(true);
      expect(liveBody.alive).toBe(true);
      expect(liveBody.cwd).toBeTruthy();

      await fetch(`${daemon.url}/v1/pty/live-http-1/kill`, { method: 'POST', headers });
      const afterKill = await fetch(`${daemon.url}/v1/pty/live-http-1/cwd`, { headers });
      expect(afterKill.status).toBe(404);
    } finally {
      await daemon.close();
    }
  });

  it('tracks live cols/rows on spawnOrReuse and deduplicates unchanged resize calls', async () => {
    const resizes: Array<{ cols: number; rows: number }> = [];
    const spawner: PtySpawner = async () => ({
      pid: 4242,
      write() {},
      resize(cols, rows) {
        resizes.push({ cols, rows });
      },
      kill() {},
      onData() {},
      onExit() {},
    });
    const hub = new PtyHub(tmpdir(), spawner);
    const first = await hub.spawnOrReuse({ id: 'geo-1', cols: 120, rows: 36 });
    expect(first).toEqual({ ok: true, pid: 4242, reused: false, cols: 120, rows: 36 });

    // Identical resize must not trigger SIGWINCH.
    expect(hub.resize('geo-1', 120, 36)).toBe(true);
    expect(resizes).toEqual([]);

    // Reusing from a narrower mobile client must preserve desktop geometry and report it.
    const reused = await hub.spawnOrReuse({ id: 'geo-1', cols: 45, rows: 24 });
    expect(reused).toEqual({ ok: true, pid: 4242, reused: true, cols: 120, rows: 36 });
    expect(resizes).toEqual([]);

    // Explicit resize updates stored geometry and deduplicates repeats.
    expect(hub.resize('geo-1', 80, 28)).toBe(true);
    expect(hub.resize('geo-1', 80, 28)).toBe(true);
    expect(resizes).toEqual([{ cols: 80, rows: 28 }]);
    const reusedAfter = await hub.spawnOrReuse({ id: 'geo-1', cols: 45, rows: 24 });
    expect(reusedAfter).toEqual({ ok: true, pid: 4242, reused: true, cols: 80, rows: 28 });
  });

  it('handles approval writes without flipping controlOwner and executes both kill and worker stop', async () => {
    const { createServer } = await import('node:http');
    const { sharedStructuredWorkerManager } = await import('@pulse-coder/canvas-agent-tools');
    const writes: string[] = [];
    let ptyKilled = false;
    const spawner: PtySpawner = async () => ({
      pid: 7777,
      write(data) {
        writes.push(data);
      },
      resize() {},
      kill() {
        ptyKilled = true;
      },
      onData() {},
      onExit() {},
    });
    const hub = new PtyHub(tmpdir(), spawner);
    const id = 'worker:w-approval-test';
    await hub.spawnOrReuse({ id, cols: 120, rows: 32 });
    const snap = sharedStructuredWorkerManager.registerTerminalWorker({
      dispatchId: 'w-approval-test',
      ptySessionId: id,
      agentType: 'codex',
      title: 'Approval test',
      cwd: tmpdir(),
      workspaceId: 'ws-1',
      sessionId: 'sess-1',
      notifyOnComplete: true,
      interactive: true,
      prompt: 'run tests',
    });
    sharedStructuredWorkerManager.applyHookEvent({
      dispatchId: 'w-approval-test',
      ptySessionId: id,
      state: 'needs_attention',
      ts: Date.now() + 10,
      attentionPrompt: 'Allow pnpm test?',
    });

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      void hub.handleHttp(req, res, url, { kind: 'admin' });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const writeRes = await fetch(`http://127.0.0.1:${port}/v1/pty/${encodeURIComponent(id)}/write`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          data: 'y\r',
          kind: 'approval',
          worker: {
            dispatchId: snap.dispatchId,
            sessionId: snap.sessionId,
            startedAt: snap.startedAt,
            mode: snap.mode,
          },
        }),
      });
      expect(writeRes.status).toBe(200);
      expect(writes).toEqual(['y\r']);
      const afterApproval = sharedStructuredWorkerManager.getSnapshot(id);
      expect(afterApproval?.controlOwner).toBe('router');
      expect(afterApproval?.state).toBe('running');
      expect(afterApproval?.attentionPrompt).toBeUndefined();
      expect(afterApproval?.steps?.some((step) => step.speaker === 'user')).toBe(false);

      const killRes = await fetch(`http://127.0.0.1:${port}/v1/pty/${encodeURIComponent(id)}/kill`, {
        method: 'POST',
      });
      expect(killRes.status).toBe(200);
      expect(ptyKilled).toBe(true);
      const afterKill = sharedStructuredWorkerManager.getSnapshot(id);
      expect(afterKill?.state).toBe('stopped');
      expect(afterKill?.finishedAt).toBeDefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
