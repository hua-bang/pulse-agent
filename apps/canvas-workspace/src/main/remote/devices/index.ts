import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  OwnedDevicesSnapshot,
  OwnedSshDeviceSummary,
  RemoteVpsWorkspaceConfigDto,
} from '../../../shared/api/remote-vps';
import { resolveRemoteTargetFromConfig } from '../client';
import {
  getRemoteWorkspaceConfig,
  listConfiguredRemoteWorkspaceIds,
} from '../config';
import { getLocalHostStatus } from '../local-host';
import {
  bootstrapRemoteVpsDaemon,
  computeAcceptedVpsDaemonHashes,
  parseSshConfigHosts,
} from '../ssh-bootstrap';
import { parsePairingLink } from './pairing';

const DEFAULT_DEVICES_PATH = join(homedir(), '.pulse-coder', 'ssh-devices.json');
const DEFAULT_REMOTE_PORT = 4770;

export interface StoredSshDevice {
  id?: string;
  connectionKind?: 'ssh' | 'direct';
  label?: string;
  sshHost: string;
  sshPort?: number;
  remotePort: number;
  token: string;
  endpoint?: string;
  tailscaleUrl?: string;
  addedAt: number;
}

interface StoredDevicesFile {
  devices?: Record<string, StoredSshDevice>;
}

function resolveDevicesPath(filePath?: string): string {
  return filePath || process.env.PULSE_SSH_DEVICES_PATH?.trim() || DEFAULT_DEVICES_PATH;
}

export function readStoredSshDevices(filePath?: string): Record<string, StoredSshDevice> {
  try {
    const parsed = JSON.parse(readFileSync(resolveDevicesPath(filePath), 'utf8')) as StoredDevicesFile;
    if (!parsed || typeof parsed !== 'object' || !parsed.devices) return {};
    const out: Record<string, StoredSshDevice> = {};
    for (const [key, item] of Object.entries(parsed.devices)) {
      if (!item) continue;
      const hasSsh = typeof item.sshHost === 'string' && Boolean(item.sshHost.trim());
      const hasDirect = typeof item.endpoint === 'string' && Boolean(item.endpoint.trim());
      if (!hasSsh && !hasDirect) continue;
      out[key] = item;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveStoredSshDevice(device: StoredSshDevice, filePath?: string): void {
  const path = resolveDevicesPath(filePath);
  const current = readStoredSshDevices(path);
  const key = device.id || device.sshHost || `direct:${device.endpoint}`;
  current[key] = { ...device, id: key };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ devices: current }, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  renameSync(tmp, path);
}

export function removeStoredSshDevice(deviceId: string, filePath?: string): boolean {
  const path = resolveDevicesPath(filePath);
  const current = readStoredSshDevices(path);
  if (!(deviceId in current)) return false;
  delete current[deviceId];
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ devices: current }, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  renameSync(tmp, path);
  return true;
}

export function removeOwnedSshDevice(
  deviceId: string,
  options?: { devicesPath?: string; storeDir?: string },
): { ok: boolean; removed?: boolean; error?: string } {
  const key = deviceId.trim();
  if (!key) return { ok: false, removed: false, error: 'Device identifier is required.' };
  const entry = collectOwnedSshEntries(options).find(
    (e) => e.id === key || (e.sshHost && e.sshHost === key),
  );
  if (entry && entry.workspaceCount > 0) {
    return {
      ok: false,
      removed: false,
      error: `该服务器仍有 ${entry.workspaceCount} 个工作区正在使用，请先在对应工作区设置中解绑后再移除。`,
    };
  }
  const removed = removeStoredSshDevice(entry?.id ?? key, options?.devicesPath);
  return { ok: true, removed };
}

interface MergedSshEntry {
  id: string;
  connectionKind: 'ssh' | 'direct';
  label?: string;
  sshHost: string;
  sshPort?: number;
  remotePort: number;
  token?: string;
  tokenEnv?: string;
  endpoint?: string;
  tailscaleUrl?: string;
  workspaceCount: number;
}

/**
 * Merge explicitly connected owned SSH / standalone admin VPS devices with owned SSH hosts found in
 * `remote-workspaces.json`. Strictly excludes guest share configs (`shareRole`)
 * so the Devices panel only lists machines the user owns.
 */
export function collectOwnedSshEntries(options?: {
  devicesPath?: string;
  storeDir?: string;
}): MergedSshEntry[] {
  const stored = readStoredSshDevices(options?.devicesPath);
  const byKey = new Map<string, MergedSshEntry>();

  for (const [key, dev] of Object.entries(stored)) {
    const kind: 'ssh' | 'direct' = dev.connectionKind === 'direct' || !dev.sshHost ? 'direct' : 'ssh';
    const id = dev.id || key;
    byKey.set(id, {
      id,
      connectionKind: kind,
      label: dev.label,
      sshHost: dev.sshHost || '',
      sshPort: dev.sshPort,
      remotePort: dev.remotePort || DEFAULT_REMOTE_PORT,
      token: dev.token,
      endpoint: dev.endpoint,
      tailscaleUrl: dev.tailscaleUrl,
      workspaceCount: 0,
    });
  }

  for (const wsId of listConfiguredRemoteWorkspaceIds(options?.storeDir)) {
    const cfg = getRemoteWorkspaceConfig(wsId, options?.storeDir);
    if (!cfg || cfg.shareRole) continue;
    if (cfg.sshHost?.trim()) {
      const host = cfg.sshHost.trim();
      const existing = byKey.get(host);
      if (existing) {
        existing.workspaceCount += 1;
        if (!existing.token && cfg.token) existing.token = cfg.token;
        if (!existing.tokenEnv && cfg.tokenEnv) existing.tokenEnv = cfg.tokenEnv;
        if (!existing.endpoint && cfg.endpoint) existing.endpoint = cfg.endpoint;
        continue;
      }
      byKey.set(host, {
        id: host,
        connectionKind: 'ssh',
        sshHost: host,
        sshPort: cfg.sshPort,
        remotePort: cfg.remotePort || DEFAULT_REMOTE_PORT,
        token: cfg.token,
        tokenEnv: cfg.tokenEnv,
        endpoint: cfg.endpoint,
        workspaceCount: 1,
      });
    } else if (cfg.endpoint?.trim()) {
      const normalizedEp = cfg.endpoint.trim().replace(/\/+$/, '');
      const directKey = `direct:${normalizedEp}`;
      const existing = byKey.get(directKey);
      if (existing) existing.workspaceCount += 1;
    }
  }

  return [...byKey.values()].sort((a, b) => (a.sshHost || a.label || a.id).localeCompare(b.sshHost || b.label || b.id));
}

export function toDeviceWorkspaceConfigDto(entry: MergedSshEntry): RemoteVpsWorkspaceConfigDto {
  return {
    kind: 'vps',
    ...(entry.sshHost ? { sshHost: entry.sshHost } : {}),
    ...(entry.sshPort ? { sshPort: entry.sshPort } : {}),
    remotePort: entry.remotePort,
    ...(entry.endpoint ? { endpoint: entry.endpoint } : {}),
    ...(entry.token ? { token: entry.token } : {}),
    ...(entry.tokenEnv ? { tokenEnv: entry.tokenEnv } : {}),
    autoBootstrap: false,
  };
}

function computeOutdatedDaemon(bundleHash?: string, capabilities?: string[]): boolean {
  try {
    if (bundleHash) {
      return !computeAcceptedVpsDaemonHashes().includes(bundleHash);
    }
    if (Array.isArray(capabilities)) {
      return !capabilities.includes('pairing') || !capabilities.includes('tools-exec');
    }
  } catch {
    // Dev checkout without compiled vps-daemon bundle.
  }
  return false;
}

const DEVICE_PROBE_CACHE_TTL_MS = 15_000;
const DEVICE_PROBE_TIMEOUT_MS = 8_000;
const deviceProbeCache = new Map<string, { expiresAt: number; summary: OwnedSshDeviceSummary }>();

async function probeSshDevice(entry: MergedSshEntry): Promise<OwnedSshDeviceSummary> {
  const cacheKey = `${entry.id}::${entry.endpoint ?? ''}::${entry.sshHost}::${entry.remotePort}`;
  const cached = deviceProbeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { ...cached.summary, workspaceCount: entry.workspaceCount };
  }

  const base: OwnedSshDeviceSummary = {
    id: entry.id,
    connectionKind: entry.connectionKind,
    ...(entry.label ? { label: entry.label } : {}),
    sshHost: entry.sshHost,
    ...(entry.sshPort ? { sshPort: entry.sshPort } : {}),
    remotePort: entry.remotePort,
    ...(entry.endpoint ? { endpoint: entry.endpoint } : {}),
    ...(entry.tailscaleUrl ? { tailscaleUrl: entry.tailscaleUrl } : {}),
    online: false,
    workspaceCount: entry.workspaceCount,
  };

  try {
    const target = await resolveRemoteTargetFromConfig(
      `__device_${entry.id}`,
      toDeviceWorkspaceConfigDto(entry),
    );
    const res = await fetch(`${target.endpoint}/v1/meta`, {
      headers: { Authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(DEVICE_PROBE_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      version?: string;
      bundleHash?: string;
      tailscaleUrl?: string;
      capabilities?: string[];
      message?: string;
    };
    if (!res.ok || !body.ok) {
      const failed = { ...base, lastError: body.message || `HTTP ${res.status}` };
      deviceProbeCache.set(cacheKey, { expiresAt: Date.now() + 5_000, summary: failed });
      return failed;
    }
    const okSummary: OwnedSshDeviceSummary = {
      ...base,
      online: true,
      version: body.version,
      bundleHash: body.bundleHash,
      outdatedDaemon: computeOutdatedDaemon(body.bundleHash, body.capabilities),
      tailscaleUrl: body.tailscaleUrl ?? entry.tailscaleUrl,
    };
    deviceProbeCache.set(cacheKey, { expiresAt: Date.now() + DEVICE_PROBE_CACHE_TTL_MS, summary: okSummary });
    return okSummary;
  } catch (err) {
    const errored = {
      ...base,
      lastError: err instanceof Error ? err.message : String(err),
    };
    deviceProbeCache.set(cacheKey, { expiresAt: Date.now() + 5_000, summary: errored });
    return errored;
  }
}

export async function listOwnedDevices(): Promise<OwnedDevicesSnapshot> {
  const [localHost, sshEntries] = await Promise.all([
    getLocalHostStatus(),
    Promise.resolve(collectOwnedSshEntries()),
  ]);

  const sshServers = await Promise.all(sshEntries.map((entry) => probeSshDevice(entry)));
  const configuredHosts = new Set(sshEntries.map((e) => e.sshHost).filter(Boolean));
  const discoveredSshHosts = parseSshConfigHosts().filter((host) => !configuredHosts.has(host));

  return {
    ok: true,
    localHost,
    sshServers,
    discoveredSshHosts,
  };
}

export async function addDirectAdminDevice(options: {
  endpoint?: string;
  token?: string;
  pairingUrl?: string;
  label?: string;
}): Promise<{ ok: boolean; device?: OwnedSshDeviceSummary; error?: string }> {
  const rawPairing = options.pairingUrl?.trim() || (options.endpoint?.includes('pair=') ? options.endpoint.trim() : '');
  let endpoint = (options.endpoint ?? '').trim().replace(/\/+$/, '');
  let token = (options.token ?? '').trim();

  if (rawPairing) {
    const parsed = parsePairingLink(rawPairing);
    if (!parsed) {
      return { ok: false, error: '无法解析配对链接，请复制完整的包含 ?pair= 的设备配对链接。' };
    }
    endpoint = options.endpoint && !options.endpoint.includes('pair=')
      ? options.endpoint.trim().replace(/\/+$/, '')
      : parsed.endpoint;
    try {
      const exchangeRes = await fetch(`${endpoint}/v1/pairing/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: parsed.code, clientLabel: hostname() || 'Pulse Canvas Desktop' }),
        signal: AbortSignal.timeout(6_000),
      });
      const exchangeBody = (await exchangeRes.json().catch(() => ({}))) as {
        ok?: boolean;
        token?: string;
        role?: string;
        message?: string;
      };
      if (!exchangeRes.ok || !exchangeBody.ok || !exchangeBody.token) {
        return {
          ok: false,
          error: exchangeBody.message || `配对码无效或已过期（HTTP ${exchangeRes.status}）。`,
        };
      }
      if (exchangeBody.role && exchangeBody.role !== 'admin') {
        return { ok: false, error: '仅支持通过管理员配对链接接入自有设备。' };
      }
      token = exchangeBody.token.trim();
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (!/^https?:\/\//i.test(endpoint)) {
    return { ok: false, error: '请输入以 http:// 或 https:// 开头的设备地址，或直接粘贴配对链接。' };
  }
  if (!token) {
    return { ok: false, error: '请输入管理员 Token，或直接粘贴配对链接。' };
  }
  try {
    const res = await fetch(`${endpoint}/v1/meta`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(6_000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      role?: string;
      version?: string;
      bundleHash?: string;
      tailscaleUrl?: string;
      capabilities?: string[];
      message?: string;
    };
    if (!res.ok || !body.ok) {
      return { ok: false, error: body.message || `HTTP ${res.status}` };
    }
    if (body.role && body.role !== 'admin') {
      return {
        ok: false,
        error: '该 Token 属于协作者分享链接，仅支持添加拥有管理员权限的自有 VPS。',
      };
    }
    let fallbackLabel = endpoint;
    try {
      fallbackLabel = new URL(endpoint).host;
    } catch {
      // Keep raw endpoint as fallback label.
    }
    const label = options.label?.trim() || fallbackLabel;
    const id = `direct:${endpoint}`;
    saveStoredSshDevice({
      id,
      connectionKind: 'direct',
      label,
      sshHost: '',
      remotePort: DEFAULT_REMOTE_PORT,
      token,
      endpoint,
      ...(body.tailscaleUrl ? { tailscaleUrl: body.tailscaleUrl } : {}),
      addedAt: Date.now(),
    });
    return {
      ok: true,
      device: {
        id,
        connectionKind: 'direct',
        label,
        sshHost: '',
        remotePort: DEFAULT_REMOTE_PORT,
        endpoint,
        tailscaleUrl: body.tailscaleUrl,
        online: true,
        version: body.version,
        bundleHash: body.bundleHash,
        outdatedDaemon: computeOutdatedDaemon(body.bundleHash, body.capabilities),
        workspaceCount: 0,
      },
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function connectOrUpgradeSshDevice(
  rawSshHost: string,
): Promise<{ ok: boolean; device?: OwnedSshDeviceSummary; error?: string }> {
  const sshHost = rawSshHost.trim();
  if (!sshHost) {
    return { ok: false, error: 'SSH host is required.' };
  }
  try {
    const existing = collectOwnedSshEntries().find((e) => e.sshHost === sshHost);
    const boot = await bootstrapRemoteVpsDaemon({
      sshHost,
      sshPort: existing?.sshPort,
      remotePort: existing?.remotePort ?? DEFAULT_REMOTE_PORT,
    });
    const entry: MergedSshEntry = {
      id: sshHost,
      connectionKind: 'ssh',
      sshHost,
      sshPort: existing?.sshPort,
      remotePort: boot.remotePort,
      token: boot.token,
      endpoint: existing?.endpoint,
      tailscaleUrl: existing?.tailscaleUrl,
      workspaceCount: existing?.workspaceCount ?? 0,
    };
    const probed = await probeSshDevice(entry);
    if (!probed.online) {
      return { ok: false, error: probed.lastError || `Unable to reach vps-daemon on ${sshHost}.` };
    }
    saveStoredSshDevice({
      id: sshHost,
      connectionKind: 'ssh',
      sshHost,
      ...(entry.sshPort ? { sshPort: entry.sshPort } : {}),
      remotePort: boot.remotePort,
      token: boot.token,
      ...(entry.endpoint ? { endpoint: entry.endpoint } : {}),
      ...(probed.tailscaleUrl ? { tailscaleUrl: probed.tailscaleUrl } : {}),
      addedAt: Date.now(),
    });
    return { ok: true, device: probed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
