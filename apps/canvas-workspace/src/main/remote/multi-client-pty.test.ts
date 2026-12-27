import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWebPtyClient } from '../../renderer/src/platform/web-host/webPtyClient';
import type { WebHostAuthSession } from '../../renderer/src/platform/web-host/types';
import { connectRemotePty } from './runtime-client';

const DAEMON_BUNDLE = resolve(__dirname, '..', '..', '..', '..', 'vps-daemon', 'dist', 'index.cjs');

async function findFreePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitForHealth(endpoint: string, token: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${endpoint}/health`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(1_000),
      });
      if (res.ok) return;
    } catch {
      // daemon still booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`vps-daemon at ${endpoint} did not become healthy within ${timeoutMs}ms`);
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe.skipIf(!existsSync(DAEMON_BUNDLE))('multi-client real vps-daemon PTY sync & detach', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('syncs input/output across Desktop and Web clients, survives refresh detach without SIGHUP, and kills on explicit stop', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pulse-multi-pty-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, 'data');
    const port = await findFreePort();
    const token = 'test-multi-client-token-12345';
    const endpoint = `http://127.0.0.1:${port}`;

    const child: ChildProcess = spawn(process.execPath, [DAEMON_BUNDLE], {
      stdio: 'pipe',
      env: {
        ...process.env,
        PULSE_VPS_HOST: '127.0.0.1',
        PULSE_VPS_PORT: String(port),
        PULSE_VPS_DATA_DIR: dataDir,
        PULSE_VPS_WORKDIR: root,
        PULSE_VPS_TOKEN: token,
      },
    });
    cleanups.push(
      () =>
        new Promise((done) => {
          if (child.exitCode !== null) {
            done();
            return;
          }
          child.once('exit', () => done());
          child.kill('SIGTERM');
          setTimeout(() => {
            if (child.exitCode === null) child.kill('SIGKILL');
            done();
          }, 3_000);
        }),
    );

    await waitForHealth(endpoint, token);

    const sessionId = 'shared-agent-pty-1';
    const desktopTarget = {
      workspaceId: 'ws-shared',
      remoteWorkspaceId: 'ws-shared',
      endpoint,
      token,
      cwd: root,
    };

    // 1. Desktop (Host) spawns the shared PTY on the daemon.
    const hostChunks: string[] = [];
    const hostConn = await connectRemotePty(
      desktopTarget,
      { id: sessionId, cols: 80, rows: 24, cwd: root },
      { onData: (chunk) => hostChunks.push(chunk), onExit: () => undefined },
    );
    expect(hostConn.ok).toBe(true);
    if (!hostConn.ok) return;
    expect(hostConn.reused).toBe(false);

    // 2. Peer / Web client attaches to the same PTY and sends input.
    const webSession: WebHostAuthSession = {
      endpoint,
      token,
      role: 'admin',
      workspaceId: 'ws-shared',
      senderName: 'Peer',
      clientId: 'peer-1',
    };
    const peerPty = createWebPtyClient(webSession, () => 'ws-shared');
    const peerChunks: string[] = [];
    peerPty.onData(sessionId, (chunk) => peerChunks.push(chunk));
    const peerSpawn = await peerPty.spawn(sessionId, 80, 24, root, 'ws-shared');
    expect(peerSpawn.ok).toBe(true);
    expect(peerSpawn.reused).toBe(true);
    expect(peerSpawn.leaseId).toBeTruthy();

    peerPty.write(sessionId, 'echo SYNC_FROM_PEER_123\n');
    await waitFor(() => hostChunks.join('').includes('SYNC_FROM_PEER_123'), 8_000, 'host receives peer output');
    await waitFor(() => peerChunks.join('').includes('SYNC_FROM_PEER_123'), 8_000, 'peer receives own output');

    // 3. Both Host and Peer refresh/unmount (detach / lease-scoped kill): PTY must stay alive (no SIGHUP).
    hostConn.handle.detach();
    peerPty.kill(sessionId, peerSpawn.leaseId);
    await new Promise((r) => setTimeout(r, 200));

    const cwdAfterDetach = await peerPty.getCwd(sessionId, 'ws-shared');
    expect(cwdAfterDetach.ok).toBe(true);
    expect(cwdAfterDetach.cwd).toBeTruthy();

    // 4. Both clients re-attach after refresh: scrollback replays and live bidirectional sync continues.
    const hostChunks2: string[] = [];
    const hostConn2 = await connectRemotePty(
      desktopTarget,
      { id: sessionId, cols: 80, rows: 24, cwd: root },
      { onData: (chunk) => hostChunks2.push(chunk), onExit: () => undefined },
    );
    expect(hostConn2.ok).toBe(true);
    if (!hostConn2.ok) return;
    expect(hostConn2.reused).toBe(true);

    const peerPty2 = createWebPtyClient(webSession, () => 'ws-shared');
    const peerChunks2: string[] = [];
    peerPty2.onData(sessionId, (chunk) => peerChunks2.push(chunk));
    const peerSpawn2 = await peerPty2.spawn(sessionId, 80, 24, root, 'ws-shared');
    expect(peerSpawn2.ok).toBe(true);
    expect(peerSpawn2.reused).toBe(true);

    await waitFor(() => hostChunks2.join('').includes('SYNC_FROM_PEER_123'), 8_000, 'host scrollback replay');
    await waitFor(() => peerChunks2.join('').includes('SYNC_FROM_PEER_123'), 8_000, 'peer scrollback replay');

    hostConn2.handle.write('echo AFTER_REFRESH_456\n');
    await waitFor(() => peerChunks2.join('').includes('AFTER_REFRESH_456'), 8_000, 'peer receives host output after refresh');

    // 4b. A second subscriber joining during an incremental since=<offset> reconnect still receives full history.
    const lateJoinerChunks: string[] = [];
    peerPty2.reconnect?.(sessionId);
    const unsubLate = peerPty2.subscribe(
      sessionId,
      (chunk) => lateJoinerChunks.push(chunk),
      () => undefined,
    );
    await waitFor(
      () => lateJoinerChunks.join('').includes('AFTER_REFRESH_456'),
      8_000,
      'subscriber joining incremental reconnect receives full history',
    );
    unsubLate();

    // 5. Explicit kill (without leaseId) terminates the daemon PTY.
    hostConn2.handle.detach();
    peerPty2.kill(sessionId);
    let cwdAfterExplicitKill: { ok: boolean; cwd?: string | null } = { ok: true, cwd: 'pending' };
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      cwdAfterExplicitKill = await peerPty2.getCwd(sessionId, 'ws-shared');
      if (!cwdAfterExplicitKill.ok || !cwdAfterExplicitKill.cwd) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(cwdAfterExplicitKill.cwd).toBeFalsy();
  }, 20_000);
});
