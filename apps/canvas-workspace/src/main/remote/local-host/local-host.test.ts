import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveRemoteWorkspaceConfig } from '../config';
import { detectLanIpv4, findDefaultRemoteVpsConfig, loadOrCreateLocalHostConfig } from './index';

describe('local-host helpers', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers RFC1918 LAN IPv4 on primary interfaces over VPN/virtual interfaces', () => {
    const ip = detectLanIpv4({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }],
      utun4: [{ address: '100.64.0.2', netmask: '255.255.255.255', family: 'IPv4', mac: '', internal: false, cidr: '100.64.0.2/32' }],
      en0: [{ address: '10.20.30.40', netmask: '255.255.0.0', family: 'IPv4', mac: '', internal: false, cidr: '10.20.30.40/16' }],
      bridge100: [{ address: '192.168.64.1', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '192.168.64.1/24' }],
    });
    expect(ip).toBe('10.20.30.40');
  });

  it('falls back to 127.0.0.1 when no external IPv4 interface is active', () => {
    const ip = detectLanIpv4({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }],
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

    saveRemoteWorkspaceConfig('ws-guest', {
      kind: 'vps',
      endpoint: 'https://guest.example.com',
      token: 'guest-tok',
      shareRole: 'editor',
    }, dir);
    saveRemoteWorkspaceConfig('ws-lan', {
      kind: 'vps',
      endpoint: 'http://10.20.30.40:4770',
      token: 'lan-tok',
    }, dir);
    expect(findDefaultRemoteVpsConfig('http://10.20.30.40:4770', dir)).toBeUndefined();

    saveRemoteWorkspaceConfig('ws-vps', {
      kind: 'vps',
      sshHost: 'my-vps',
      token: 'vps-tok',
      remoteWorkspaceId: 'ws-vps',
      cwd: '/srv/project',
    }, dir);
    expect(findDefaultRemoteVpsConfig('http://10.20.30.40:4770', dir)).toEqual({
      kind: 'vps',
      sshHost: 'my-vps',
      token: 'vps-tok',
      autoBootstrap: true,
      allowCapabilityRelay: true,
    });
  });
});
