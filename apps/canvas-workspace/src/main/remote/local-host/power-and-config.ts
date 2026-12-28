import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import type { RemoteVpsWorkspaceConfigDto } from '../../../shared/api/remote-vps';
import { getRemoteWorkspaceConfig, listConfiguredRemoteWorkspaceIds } from '../config';

export const DEFAULT_LOCAL_HOST_PORT = 4770;
export const LOCAL_HOST_CONFIG_PATH = join(homedir(), '.pulse-coder', 'local-host.json');

export interface StoredLocalHostConfig {
  token: string;
  port: number;
  autoStart?: boolean;
  publicUrl?: string;
}

export function normalizePublicUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (/^(127\.0\.0\.1|localhost|\[::1\]|::1)$/i.test(parsed.hostname)) return undefined;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return undefined;
  }
}

export function resolveLocalHostConfigPath(configPath?: string): string {
  return configPath || process.env.PULSE_LOCAL_HOST_CONFIG?.trim() || LOCAL_HOST_CONFIG_PATH;
}

function writeConfigAtomic(configPath: string, next: StoredLocalHostConfig): void {
  mkdirSync(dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  renameSync(tmp, configPath);
}

export function readExistingLocalHostConfig(configPath?: string): StoredLocalHostConfig | null {
  try {
    const parsed = JSON.parse(
      readFileSync(resolveLocalHostConfigPath(configPath), 'utf8'),
    ) as Partial<StoredLocalHostConfig>;
    if (!parsed || typeof parsed !== 'object') return null;
    const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    const port =
      typeof parsed.port === 'number' && parsed.port > 0 && parsed.port < 65536
        ? Math.round(parsed.port)
        : DEFAULT_LOCAL_HOST_PORT;
    if (token.length < 16) return null;
    const publicUrl = normalizePublicUrl(parsed.publicUrl);
    return {
      token,
      port,
      ...(typeof parsed.autoStart === 'boolean' ? { autoStart: parsed.autoStart } : {}),
      ...(publicUrl ? { publicUrl } : {}),
    };
  } catch {
    return null;
  }
}

export function loadOrCreateLocalHostConfig(
  configPath?: string,
  requestedPort?: number,
): StoredLocalHostConfig {
  const resolvedPath = resolveLocalHostConfigPath(configPath);
  const existing = readExistingLocalHostConfig(resolvedPath);
  const token = existing?.token ?? randomBytes(24).toString('hex');
  const port =
    requestedPort && Number.isFinite(requestedPort) && requestedPort > 0 && requestedPort < 65536
      ? Math.round(requestedPort)
      : (existing?.port ?? DEFAULT_LOCAL_HOST_PORT);

  const next: StoredLocalHostConfig = {
    token,
    port,
    ...(existing?.autoStart !== undefined ? { autoStart: existing.autoStart } : {}),
    ...(existing?.publicUrl ? { publicUrl: existing.publicUrl } : {}),
  };

  if (!existing || existing.token !== token || existing.port !== port) {
    writeConfigAtomic(resolvedPath, next);
  }
  return next;
}

export function updateLocalHostConfig(
  patch: Partial<Pick<StoredLocalHostConfig, 'autoStart' | 'port'>> & {
    publicUrl?: string | null;
  },
  configPath?: string,
): StoredLocalHostConfig {
  const resolvedPath = resolveLocalHostConfigPath(configPath);
  const current = loadOrCreateLocalHostConfig(resolvedPath, patch.port);
  const next: StoredLocalHostConfig = {
    ...current,
    ...(patch.autoStart !== undefined ? { autoStart: patch.autoStart } : {}),
  };
  if (patch.publicUrl !== undefined) {
    const normalized = patch.publicUrl ? normalizePublicUrl(patch.publicUrl) : undefined;
    if (normalized) next.publicUrl = normalized;
    else delete next.publicUrl;
  }
  writeConfigAtomic(resolvedPath, next);
  return next;
}

let preventSleepBlockerId: number | null = null;

export async function acquirePreventSleep(): Promise<boolean> {
  if (preventSleepBlockerId !== null) return true;
  try {
    const { powerSaveBlocker } = await import('electron');
    if (powerSaveBlocker && typeof powerSaveBlocker.start === 'function') {
      preventSleepBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      return true;
    }
  } catch {
    // Non-Electron test environment.
  }
  return false;
}

export function releasePreventSleepSync(): void {
  const id = preventSleepBlockerId;
  preventSleepBlockerId = null;
  if (id === null) return;
  void import('electron')
    .then(({ powerSaveBlocker }) => {
      if (powerSaveBlocker?.isStarted?.(id)) {
        powerSaveBlocker.stop(id);
      }
    })
    .catch(() => undefined);
}

export function isPreventSleepActive(): boolean {
  return preventSleepBlockerId !== null;
}

function isPrivateLanIpv4(address: string): boolean {
  if (address.startsWith('10.') || address.startsWith('192.168.')) return true;
  const match = /^172\.(\d+)\./.exec(address);
  if (!match) return false;
  const second = Number.parseInt(match[1], 10);
  return second >= 16 && second <= 31;
}

function interfaceRank(name: string, address: string): number {
  let score = isPrivateLanIpv4(address) ? 0 : 10;
  if (/^(en0|eth0|wlan0|wi-fi)$/i.test(name)) score -= 4;
  else if (/^(en\d+|eth\d+|wlan\d+)/i.test(name)) score -= 2;
  else if (/^(utun|tun|tap|docker|br-|veth|vmnet|bridge)/i.test(name)) score += 20;
  return score;
}

/**
 * Pick the best non-internal IPv4 address for LAN peers (preferring RFC1918
 * addresses on primary Wi-Fi/Ethernet interfaces), falling back to 127.0.0.1.
 */
export function detectLanIpv4(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string {
  const candidates: Array<{ name: string; address: string; rank: number }> = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      const family = String(info.family);
      if (family !== 'IPv4' && family !== '4') continue;
      if (info.internal || !info.address) continue;
      candidates.push({ name, address: info.address, rank: interfaceRank(name, info.address) });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
  return candidates[0]?.address ?? '127.0.0.1';
}

export function findDefaultRemoteVpsConfig(
  localEndpoint: string,
  storeDir?: string,
): RemoteVpsWorkspaceConfigDto | undefined {
  const normalizedLocal = localEndpoint.replace(/\/+$/, '');
  for (const id of listConfiguredRemoteWorkspaceIds(storeDir)) {
    const cfg = getRemoteWorkspaceConfig(id, storeDir);
    if (!cfg || cfg.shareRole) continue;
    const ep = cfg.endpoint?.replace(/\/+$/, '');
    if (!cfg.sshHost && (!ep || ep === normalizedLocal || ep.startsWith('http://127.0.0.1:'))) {
      continue;
    }
    return {
      kind: 'vps',
      ...(cfg.sshHost ? { sshHost: cfg.sshHost } : {}),
      ...(cfg.sshPort ? { sshPort: cfg.sshPort } : {}),
      ...(cfg.remotePort ? { remotePort: cfg.remotePort } : {}),
      ...(ep ? { endpoint: ep } : {}),
      ...(cfg.token ? { token: cfg.token } : {}),
      ...(cfg.tokenEnv ? { tokenEnv: cfg.tokenEnv } : {}),
      autoBootstrap: cfg.autoBootstrap ?? Boolean(cfg.sshHost),
      allowCapabilityRelay: cfg.allowCapabilityRelay !== false,
    };
  }
  return undefined;
}

export function resolveLocalWebDir(): string | undefined {
  const candidates: string[] = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'web'));
  }
  candidates.push(
    resolve(__dirname, '..', '..', '..', '..', 'dist', 'web'),
    resolve(process.cwd(), 'apps', 'canvas-workspace', 'dist', 'web'),
    resolve(process.cwd(), 'dist', 'web'),
  );
  return candidates.find((dir) => existsSync(join(dir, 'index.html')));
}

export function buildDaemonNodePath(): string {
  const dirs = new Set<string>();
  const addIfExists = (dir: string) => {
    if (dir && existsSync(dir)) dirs.add(dir);
  };
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    // Must list app.asar before app.asar.unpacked: node-pty's unixTerminal.js
    // blindly runs `helperPath.replace('app.asar', 'app.asar.unpacked')`, which
    // corrupts an already-unpacked path into `app.asar.unpacked.unpacked`.
    addIfExists(join(process.resourcesPath, 'app.asar', 'node_modules'));
    addIfExists(join(process.resourcesPath, 'app.asar.unpacked', 'node_modules'));
    addIfExists(join(process.resourcesPath, 'app', 'node_modules'));
  }
  addIfExists(resolve(__dirname, '..', '..', '..', '..', 'node_modules'));
  addIfExists(resolve(process.cwd(), 'apps', 'canvas-workspace', 'node_modules'));
  addIfExists(resolve(process.cwd(), 'node_modules'));
  if (process.env.NODE_PATH) {
    for (const part of process.env.NODE_PATH.split(delimiter)) {
      if (part) dirs.add(part);
    }
  }
  return [...dirs].join(delimiter);
}
