import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveRemoteTargetFromConfig, resolveRemoteWorkspaceTarget } from '../client';
import { saveRemoteWorkspaceConfig } from '../config';
import {
  detectLanIpv4,
  findDefaultRemoteVpsConfig,
  getOwnLocalHostLoopbackEndpoint,
  isLocalHostDaemonRunning,
  isOwnLocalHostWorkspaceConfig,
  loadOrCreateLocalHostConfig,
} from './index';

describe('local-host helpers', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    delete process.env.PULSE_CANVAS_REMOTE_CONFIG;
    delete process.env.PULSE_LOCAL_HOST_CONFIG;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers RFC1918 LAN IPv4 on primary interfaces over VPN/virtual interfaces', () => {
    const ip = detectLanIpv4({
      lo0: [
        {
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          family: 'IPv4',
          mac: '',
          internal: true,
          cidr: '127.0.0.1/8',
        },
      ],
      utun4: [
        {
          address: '100.64.0.2',
          netmask: '255.255.255.255',
          family: 'IPv4',
          mac: '',
          internal: false,
          cidr: '100.64.0.2/32',
        },
      ],
      en0: [
        {
          address: '10.20.30.40',
          netmask: '255.255.0.0',
          family: 'IPv4',
          mac: '',
          internal: false,
          cidr: '10.20.30.40/16',
        },
      ],
      bridge100: [
        {
          address: '192.168.64.1',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '',
          internal: false,
          cidr: '192.168.64.1/24',
        },
      ],
    });
    expect(ip).toBe('10.20.30.40');
  });

  it('falls back to 127.0.0.1 when no external IPv4 interface is active', () => {
    const ip = detectLanIpv4({
      lo0: [
        {
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          family: 'IPv4',
          mac: '',
          internal: true,
          cidr: '127.0.0.1/8',
        },
      ],
    });
    expect(ip).toBe('127.0.0.1');
  });

  it('persists an auto-generated token and reuses it across calls', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pulse-local-host-'));
    tempDirs.push(dir);
    const configPath = join(dir, 'local-host.json');

    const first = loadOrCreateLocalHostConfig(configPath);
    expect(first.token.length).toBeGreaterThanOrEqual(32);
    expect(first.port).toBe(4770);

    const second = loadOrCreateLocalHostConfig(configPath);
    expect(second).toEqual(first);

    const customPort = loadOrCreateLocalHostConfig(configPath, 4880);
    expect(customPort.token).toBe(first.token);
    expect(customPort.port).toBe(4880);
  });

  it('finds an owned remote VPS template while ignoring guest shares and local LAN host', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pulse-local-host-cfg-'));
    tempDirs.push(dir);

    saveRemoteWorkspaceConfig(
      'ws-guest',
      {
        kind: 'vps',
        endpoint: 'https://guest.example.com',
        token: 'guest-tok',
        shareRole: 'editor',
      },
      dir,
    );
    saveRemoteWorkspaceConfig(
      'ws-lan',
      {
        kind: 'vps',
        endpoint: 'http://10.20.30.40:4770',
        token: 'lan-tok',
      },
      dir,
    );
    expect(findDefaultRemoteVpsConfig('http://10.20.30.40:4770', dir)).toBeUndefined();

    saveRemoteWorkspaceConfig(
      'ws-vps',
      {
        kind: 'vps',
        sshHost: 'my-vps',
        token: 'vps-tok',
        remoteWorkspaceId: 'ws-vps',
        cwd: '/srv/project',
      },
      dir,
    );
    expect(findDefaultRemoteVpsConfig('http://10.20.30.40:4770', dir)).toEqual({
      kind: 'vps',
      sshHost: 'my-vps',
      token: 'vps-tok',
      autoBootstrap: true,
      allowCapabilityRelay: true,
    });
  });

  it('identifies own local-host configs even with a stale Wi-Fi LAN IP and falls back to local SQLite when offline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pulse-local-host-fallback-'));
    tempDirs.push(dir);
    const localHostPath = join(dir, 'local-host.json');
    const remoteConfigPath = join(dir, 'remote-workspaces.json');
    process.env.PULSE_LOCAL_HOST_CONFIG = localHostPath;
    process.env.PULSE_CANVAS_REMOTE_CONFIG = remoteConfigPath;

    const hostCfg = loadOrCreateLocalHostConfig(localHostPath, 4799);
    const staleLanConfig = {
      kind: 'vps' as const,
      endpoint: 'http://10.86.216.175:4799',
      token: hostCfg.token,
      storage: 'vps' as const,
      chatRuntime: 'local' as const,
    };
    saveRemoteWorkspaceConfig('ws-dashboard', staleLanConfig, remoteConfigPath);

    expect(isLocalHostDaemonRunning()).toBe(false);
    expect(isOwnLocalHostWorkspaceConfig(staleLanConfig, localHostPath)).toBe(true);
    expect(
      isOwnLocalHostWorkspaceConfig({ ...staleLanConfig, sshHost: 'remote-vps' }, localHostPath),
    ).toBe(false);
    expect(
      isOwnLocalHostWorkspaceConfig({ ...staleLanConfig, shareRole: 'editor' }, localHostPath),
    ).toBe(false);
    expect(
      isOwnLocalHostWorkspaceConfig(
        { ...staleLanConfig, token: 'different-token-value-1234' },
        localHostPath,
      ),
    ).toBe(false);
    expect(getOwnLocalHostLoopbackEndpoint(localHostPath)).toBe('http://127.0.0.1:4799');

    // When the local-host daemon is stopped, storage/runtime resolution returns null so Desktop
    // reads ~/.pulse-coder/canvas directly instead of timing out against the stale LAN IP.
    await expect(resolveRemoteWorkspaceTarget('ws-dashboard', 'storage')).resolves.toBeNull();
    await expect(resolveRemoteWorkspaceTarget('ws-dashboard', 'runtime')).resolves.toBeNull();

    // Direct target resolution (used for share IPC) routes over loopback, immune to Wi-Fi IP drift.
    const direct = await resolveRemoteTargetFromConfig('ws-dashboard', staleLanConfig);
    expect(direct.endpoint).toBe('http://127.0.0.1:4799');
  });

  it('normalizes and validates custom external publicUrl while rejecting loopback addresses', async () => {
    const { normalizePublicUrl } = await import('./power-and-config');
    expect(normalizePublicUrl('https://mac.tail1234.ts.net:4771/')).toBe(
      'https://mac.tail1234.ts.net:4771',
    );
    expect(normalizePublicUrl('http://100.82.14.9:4770/')).toBe('http://100.82.14.9:4770');
    expect(normalizePublicUrl('')).toBeUndefined();
    expect(normalizePublicUrl('http://127.0.0.1:4770')).toBeUndefined();
    expect(normalizePublicUrl('http://localhost:4770')).toBeUndefined();
    expect(normalizePublicUrl('ftp://example.com')).toBeUndefined();
  });

  it('resolves getRunningLocalHostTarget only after loopback /v1/meta is healthy', async () => {
    const { createServer } = await import('node:http');
    const { getRunningLocalHostTarget } = await import('./index');
    const dir = mkdtempSync(join(tmpdir(), 'pulse-local-host-ready-'));
    tempDirs.push(dir);
    const localHostPath = join(dir, 'local-host.json');
    process.env.PULSE_LOCAL_HOST_CONFIG = localHostPath;

    const server = createServer((req, res) => {
      if (req.url === '/v1/meta') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const cfg = loadOrCreateLocalHostConfig(localHostPath, port);
      const target = await getRunningLocalHostTarget();
      expect(target).toEqual({
        endpoint: `http://127.0.0.1:${port}`,
        token: cfg.token,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Once closed and autoStart is false, getRunningLocalHostTarget returns null immediately.
    await expect(getRunningLocalHostTarget()).resolves.toBeNull();
  });
});
