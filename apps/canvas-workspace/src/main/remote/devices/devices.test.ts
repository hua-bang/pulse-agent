import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getRemoteWorkspaceConfig, saveRemoteWorkspaceConfig } from '../config';
import { mountOwnedDeviceWorkspace, unmountOwnedDeviceWorkspace } from './mount';
import { buildPairingUrls, parsePairingLink, selectVerifiedRemotePairingUrl } from './pairing';
import {
  collectOwnedSshEntries,
  readStoredSshDevices,
  removeOwnedSshDevice,
  removeStoredSshDevice,
  saveStoredSshDevice,
} from './index';

describe('owned SSH devices registry', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'pulse-devices-test-'));
    dirs.push(dir);
    return dir;
  }

  it('merges saved SSH devices with owned SSH workspaces while strictly excluding guest shares', () => {
    const dir = makeTempDir();
    const devicesPath = join(dir, 'ssh-devices.json');

    saveStoredSshDevice(
      {
        sshHost: 'prod-gpu',
        remotePort: 4770,
        token: 'tok-prod',
        tailscaleUrl: 'https://prod-gpu.tail.ts.net',
        addedAt: 1000,
      },
      devicesPath,
    );

    saveRemoteWorkspaceConfig(
      'ws-1',
      { kind: 'vps', sshHost: 'prod-gpu', token: 'tok-prod' },
      dir,
    );
    saveRemoteWorkspaceConfig(
      'ws-2',
      { kind: 'vps', sshHost: 'staging-box', token: 'tok-staging' },
      dir,
    );
    saveRemoteWorkspaceConfig(
      'ws-guest',
      {
        kind: 'vps',
        endpoint: 'https://friend.tail.ts.net:4771',
        token: 'share-tok',
        shareRole: 'collaborator',
      },
      dir,
    );
    saveRemoteWorkspaceConfig(
      'ws-guest-ssh',
      {
        kind: 'vps',
        sshHost: 'teammate-box',
        token: 'share-tok-2',
        shareRole: 'viewer',
      },
      dir,
    );

    const entries = collectOwnedSshEntries({ devicesPath, storeDir: dir });
    expect(entries.map((e) => ({ host: e.sshHost, count: e.workspaceCount }))).toEqual([
      { host: 'prod-gpu', count: 1 },
      { host: 'staging-box', count: 1 },
    ]);

    // Refuses removal while an owned workspace still references the server.
    const blocked = removeOwnedSshDevice('prod-gpu', { devicesPath, storeDir: dir });
    expect(blocked.ok).toBe(false);
    expect(blocked.removed).toBe(false);

    expect(removeStoredSshDevice('prod-gpu', devicesPath)).toBe(true);
    expect(readStoredSshDevices(devicesPath)).toEqual({});
  });

  it('prefers Tailscale HTTPS over direct Tailscale IP and LAN when building local pairing QR URLs', () => {
    const withHttps = buildPairingUrls({
      code: 'pair_abc',
      httpsUrl: 'https://mac.tail.ts.net:4771',
      directIpUrl: 'http://100.64.1.2:4770',
      lanEndpoint: 'http://192.168.1.42:4770',
    });
    expect(withHttps.qrUrl).toBe('https://mac.tail.ts.net:4771/?pair=pair_abc');
    expect(withHttps.lanUrl).toBe('http://192.168.1.42:4770/?pair=pair_abc');
    expect(withHttps.tailscaleUrl).toBe('https://mac.tail.ts.net:4771/?pair=pair_abc');

    const lanOnly = buildPairingUrls({
      code: 'pair_abc',
      lanEndpoint: 'http://192.168.1.42:4770',
    });
    expect(lanOnly.qrUrl).toBe('http://192.168.1.42:4770/?pair=pair_abc');
    expect(lanOnly.tailscaleUrl).toBeUndefined();

    const loopbackOnly = buildPairingUrls({
      code: 'pair_abc',
      lanEndpoint: 'http://127.0.0.1:4770',
    });
    expect(loopbackOnly.qrUrl).toBeUndefined();
  });

  it('verifies remote endpoints and handles headless HTTPS vs HTTP-only daemons cleanly', async () => {
    // 1. Prefers reachable configured remoteEndpoint over unreachable advertised tailscaleUrl.
    const preferConfigured = await selectVerifiedRemotePairingUrl({
      code: 'pair_1',
      remoteEndpoint: 'https://my-vps.example.com:4771',
      advertisedTailscaleUrl: 'https://dead-host.tail.ts.net',
      probe: async (url) =>
        url === 'https://my-vps.example.com:4771'
          ? { reachable: true, webUi: true }
          : { reachable: false, webUi: false },
    });
    expect(preferConfigured).toEqual({
      ok: true,
      qrUrl: 'https://my-vps.example.com:4771/?pair=pair_1',
      endpoint: 'https://my-vps.example.com:4771',
    });

    // 2. Reachable HTTPS daemon without bundled Web UI falls back to hosted HTTPS Web app.
    const hostedFallback = await selectVerifiedRemotePairingUrl({
      code: 'pair_2',
      advertisedTailscaleUrl: 'https://gpu.tail.ts.net',
      probe: async () => ({ reachable: true, webUi: false }),
    });
    expect(hostedFallback).toEqual({
      ok: true,
      qrUrl:
        'https://pulse-canvas-web.pages.dev/?pair=pair_2&endpoint=https%3A%2F%2Fgpu.tail.ts.net',
      endpoint: 'https://gpu.tail.ts.net',
    });

    // 3. Reachable HTTP-only daemon without Web UI returns an actionable error.
    const httpNoWeb = await selectVerifiedRemotePairingUrl({
      code: 'pair_3',
      remoteEndpoint: 'http://100.64.1.5:4770',
      probe: async () => ({ reachable: true, webUi: false }),
    });
    expect(httpNoWeb.ok).toBe(false);

    // 4. Unreachable advertised Tailscale DNS returns an actionable error.
    const unreachable = await selectVerifiedRemotePairingUrl({
      code: 'pair_4',
      advertisedTailscaleUrl: 'https://unconfigured.tail.ts.net',
      probe: async () => ({ reachable: false, webUi: false }),
    });
    expect(unreachable.ok).toBe(false);
  });

  it('parses direct and hosted universal pairing links', () => {
    expect(parsePairingLink('https://mac.tail1234.ts.net:4771/?pair=pair_abc12345')).toEqual({
      endpoint: 'https://mac.tail1234.ts.net:4771',
      code: 'pair_abc12345',
    });
    expect(
      parsePairingLink(
        'https://pulse-canvas-web.pages.dev/?pair=pair_xyz98765&endpoint=https%3A%2F%2Fgpu.tail.ts.net',
      ),
    ).toEqual({
      endpoint: 'https://gpu.tail.ts.net',
      code: 'pair_xyz98765',
    });
    expect(parsePairingLink('https://example.com/no-pair')).toBeNull();
    expect(parsePairingLink('not-a-url')).toBeNull();
  });

  it('mounts and unmounts workspaces from an owned direct device without clobbering existing local workspaces', () => {
    const dir = makeTempDir();
    const devicesPath = join(dir, 'ssh-devices.json');

    saveStoredSshDevice(
      {
        id: 'direct:studio',
        connectionKind: 'direct',
        label: 'Studio Mac',
        sshHost: '',
        remotePort: 4770,
        endpoint: 'https://studio.tail.ts.net:4771',
        token: 'studio-admin-tok',
        addedAt: 1000,
      },
      devicesPath,
    );

    // Seed an existing local workspace with the same ID to verify unique local ID allocation.
    writeFileSync(
      join(dir, '__workspaces__.json'),
      JSON.stringify({
        activeId: 'ws-main',
        workspaces: [{ id: 'ws-main', name: 'Local Main' }],
      }),
    );

    const mounted = mountOwnedDeviceWorkspace(
      {
        deviceId: 'direct:studio',
        remoteWorkspaceId: 'ws-main',
        name: 'Studio Main',
        rootFolder: '/Users/studio/project',
      },
      { devicesPath, storeDir: dir },
    );
    expect(mounted.ok).toBe(true);
    expect(mounted.localWorkspaceId).toBeTruthy();
    expect(mounted.localWorkspaceId).not.toBe('ws-main');

    const localId = mounted.localWorkspaceId!;
    const remoteCfg = getRemoteWorkspaceConfig(localId, dir);
    expect(remoteCfg).toMatchObject({
      kind: 'vps',
      endpoint: 'https://studio.tail.ts.net:4771',
      token: 'studio-admin-tok',
      remoteWorkspaceId: 'ws-main',
      storage: 'vps',
      runtime: 'vps',
      cwd: '/Users/studio/project',
    });

    // Idempotent re-mount returns the same localWorkspaceId.
    const remount = mountOwnedDeviceWorkspace(
      { deviceId: 'direct:studio', remoteWorkspaceId: 'ws-main', name: 'Studio Main' },
      { devicesPath, storeDir: dir },
    );
    expect(remount).toEqual({ ok: true, localWorkspaceId: localId });

    // Unmounting removes only the local reference and keeps Local Main intact.
    const unmounted = unmountOwnedDeviceWorkspace(localId, { storeDir: dir });
    expect(unmounted).toEqual({ ok: true });
    expect(getRemoteWorkspaceConfig(localId, dir)).toBeNull();

    const manifestAfter = JSON.parse(readFileSync(join(dir, '__workspaces__.json'), 'utf8')) as {
      workspaces: Array<{ id: string }>;
    };
    expect(manifestAfter.workspaces.map((w) => w.id)).toEqual(['ws-main']);
  });
});
