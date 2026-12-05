import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveRemoteWorkspaceConfig } from '../config';
import { buildPairingUrls } from './pairing';
import {
  collectOwnedSshEntries,
  readStoredSshDevices,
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

    // Owned SSH workspace on prod-gpu -> increments workspaceCount.
    saveRemoteWorkspaceConfig(
      'ws-1',
      { kind: 'vps', sshHost: 'prod-gpu', token: 'tok-prod' },
      dir,
    );
    // Owned SSH workspace on a second SSH host not yet in ssh-devices.json -> included.
    saveRemoteWorkspaceConfig(
      'ws-2',
      { kind: 'vps', sshHost: 'staging-box', token: 'tok-staging' },
      dir,
    );
    // Guest shared workspace (shareRole set) -> MUST be excluded from owned devices!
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
    // Guest share even if someone put sshHost -> MUST still be excluded!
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

    expect(removeStoredSshDevice('prod-gpu', devicesPath)).toBe(true);
    expect(readStoredSshDevices(devicesPath)).toEqual({});
  });

  it('prefers Tailscale HTTPS over direct Tailscale IP and LAN when building pairing QR URLs', () => {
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
});
