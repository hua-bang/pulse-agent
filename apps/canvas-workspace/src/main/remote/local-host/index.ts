import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import type {
  LocalHostStatusResult,
  RemoteVpsWorkspaceConfigDto,
} from '../../../shared/api/remote-vps';
import { resolveCanvasModel } from '../../models/config';
import {
  getRemoteWorkspaceConfig,
  listConfiguredRemoteWorkspaceIds,
  type RemoteVpsWorkspaceConfig,
  saveRemoteWorkspaceConfig,
} from '../config';
import { resolveBundledVpsDaemonPath } from '../ssh-bootstrap';

const DEFAULT_LOCAL_HOST_PORT = 4770;
const LOCAL_HOST_CONFIG_PATH = join(homedir(), '.pulse-coder', 'local-host.json');
// Serve the user's real local canvas store directly (SQLite WAL supports concurrent
// multi-process access) so turning LAN Share on/off never copies or splits workspace data.
const LOCAL_HOST_DATA_DIR = join(homedir(), '.pulse-coder', 'canvas');

interface StoredLocalHostConfig {
  token: string;
  port: number;
}

interface ManagedLocalHost {
  child: ChildProcess;
  port: number;
  token: string;
  webServed: boolean;
}

let managed: ManagedLocalHost | null = null;
let quitHookRegistered = false;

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

export function loadOrCreateLocalHostConfig(
  configPath = LOCAL_HOST_CONFIG_PATH,
  requestedPort?: number,
): StoredLocalHostConfig {
  let existing: Partial<StoredLocalHostConfig> | null = null;
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<StoredLocalHostConfig>;
    if (parsed && typeof parsed === 'object') existing = parsed;
  } catch {
    existing = null;
  }
  const token =
    typeof existing?.token === 'string' && existing.token.trim().length >= 16
      ? existing.token.trim()
      : randomBytes(24).toString('hex');
  const port =
    requestedPort && Number.isFinite(requestedPort) && requestedPort > 0 && requestedPort < 65536
      ? Math.round(requestedPort)
      : typeof existing?.port === 'number' && existing.port > 0 && existing.port < 65536
        ? existing.port
        : DEFAULT_LOCAL_HOST_PORT;

  if (!existing || existing.token !== token || existing.port !== port) {
    mkdirSync(dirname(configPath), { recursive: true });
    const tmp = `${configPath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ token, port }, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(tmp, configPath);
  }
  return { token, port };
}

function resolveLocalWebDir(): string | undefined {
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

function buildDaemonNodePath(): string {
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

async function probeLocalHealth(port: number, token: string): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/meta`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1_500),
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    return Boolean(body?.ok);
  } catch {
    return false;
  }
}

async function registerQuitCleanup(): Promise<void> {
  if (quitHookRegistered) return;
  quitHookRegistered = true;
  try {
    const { app } = await import('electron');
    app?.once?.('before-quit', () => {
      stopLocalHostDaemonSync();
    });
  } catch {
    // Non-Electron test environment.
  }
}

function stopLocalHostDaemonSync(): void {
  const current = managed;
  managed = null;
  if (!current) return;
  try {
    current.child.kill('SIGTERM');
  } catch {
    // Process may already have exited.
  }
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

export async function getLocalHostStatus(): Promise<LocalHostStatusResult> {
  const cfg = loadOrCreateLocalHostConfig();
  const lanIp = detectLanIpv4();
  const port = managed?.port ?? cfg.port;
  const token = managed?.token ?? cfg.token;
  const endpoint = `http://${lanIp}:${port}`;
  const localUrl = `http://127.0.0.1:${port}`;
  const alive = Boolean(managed && managed.child.exitCode === null) || (await probeLocalHealth(port, token));
  const defaultRemoteVps = findDefaultRemoteVpsConfig(endpoint);
  return {
    ok: true,
    running: alive,
    port,
    lanIp,
    endpoint,
    localUrl,
    ...(defaultRemoteVps ? { defaultRemoteVps } : {}),
    ...(alive ? { token, webServed: managed?.webServed ?? Boolean(resolveLocalWebDir()) } : {}),
  };
}

function readLocalWorkspaceRootFolder(workspaceId: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(LOCAL_HOST_DATA_DIR, '__workspaces__.json'), 'utf8')) as {
      workspaces?: Array<{ id?: string; rootFolder?: string }>;
    };
    const found = raw.workspaces?.find((ws) => ws?.id === workspaceId);
    return typeof found?.rootFolder === 'string' && found.rootFolder.trim()
      ? found.rootFolder.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveLocalHostConfigPath(configPath?: string): string {
  return configPath || process.env.PULSE_LOCAL_HOST_CONFIG?.trim() || LOCAL_HOST_CONFIG_PATH;
}

function readExistingLocalHostConfig(configPath?: string): StoredLocalHostConfig | null {
  try {
    const parsed = JSON.parse(readFileSync(resolveLocalHostConfigPath(configPath), 'utf8')) as Partial<StoredLocalHostConfig>;
    if (!parsed || typeof parsed !== 'object') return null;
    const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    const port =
      typeof parsed.port === 'number' && parsed.port > 0 && parsed.port < 65536
        ? Math.round(parsed.port)
        : DEFAULT_LOCAL_HOST_PORT;
    return token.length >= 16 ? { token, port } : null;
  } catch {
    return null;
  }
}

/** True when a workspace remote config points to this desktop's own Local LAN Share daemon. */
export function isOwnLocalHostWorkspaceConfig(
  config: RemoteVpsWorkspaceConfig | null | undefined,
  configPath?: string,
): boolean {
  if (!config || config.sshHost || config.shareRole) return false;
  const token = config.token?.trim();
  if (!token) return false;
  const activeToken = managed?.token ?? readExistingLocalHostConfig(configPath)?.token;
  return Boolean(activeToken && token === activeToken);
}

/** Fast synchronous check for whether this process's Local LAN Share daemon is alive. */
export function isLocalHostDaemonRunning(): boolean {
  return Boolean(managed && managed.child.exitCode === null);
}

/** Loopback URL for this desktop's own Local LAN Share daemon (immune to Wi-Fi IP changes). */
export function getOwnLocalHostLoopbackEndpoint(configPath?: string): string | null {
  const port = managed?.port ?? readExistingLocalHostConfig(configPath)?.port;
  return port ? `http://127.0.0.1:${port}` : null;
}

export async function startLocalHostDaemon(options?: {
  port?: number;
}): Promise<LocalHostStatusResult> {
  const cfg = loadOrCreateLocalHostConfig(LOCAL_HOST_CONFIG_PATH, options?.port);
  const lanIp = detectLanIpv4();
  const endpoint = `http://${lanIp}:${cfg.port}`;
  const localUrl = `http://127.0.0.1:${cfg.port}`;

  // Ensure LAN-hosted workspace configs keep desktop local Agent, project rootFolder,
  // and refresh stale Wi-Fi LAN IPs whenever the local host restarts.
  for (const id of listConfiguredRemoteWorkspaceIds()) {
    const wsCfg = getRemoteWorkspaceConfig(id);
    if (
      wsCfg &&
      !wsCfg.shareRole &&
      (isOwnLocalHostWorkspaceConfig(wsCfg) || wsCfg.endpoint === endpoint || wsCfg.endpoint === localUrl)
    ) {
      const nextCwd = wsCfg.cwd?.trim() || readLocalWorkspaceRootFolder(id);
      const needsUpdate = !wsCfg.chatRuntime || wsCfg.endpoint !== endpoint || (nextCwd && nextCwd !== wsCfg.cwd);
      if (needsUpdate) {
        saveRemoteWorkspaceConfig(id, {
          ...wsCfg,
          endpoint,
          chatRuntime: wsCfg.chatRuntime ?? 'local',
          ...(nextCwd ? { cwd: nextCwd } : {}),
        });
      }
    }
  }

  if (managed && managed.child.exitCode === null && managed.port === cfg.port) {
    if (await probeLocalHealth(cfg.port, managed.token)) {
      return {
        ok: true,
        running: true,
        port: managed.port,
        lanIp,
        endpoint,
        localUrl,
        token: managed.token,
        webServed: managed.webServed,
      };
    }
    stopLocalHostDaemonSync();
  }

  // If a compatible daemon is already listening on this port with our token, adopt it.
  if (await probeLocalHealth(cfg.port, cfg.token)) {
    return {
      ok: true,
      running: true,
      port: cfg.port,
      lanIp,
      endpoint,
      localUrl,
      token: cfg.token,
      webServed: Boolean(resolveLocalWebDir()),
    };
  }

  let bundlePath: string;
  try {
    bundlePath = resolveBundledVpsDaemonPath();
  } catch (error) {
    return {
      ok: false,
      running: false,
      port: cfg.port,
      lanIp,
      endpoint,
      localUrl,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const webDir = resolveLocalWebDir();
  const nativeBinding = (() => {
    if (!process.versions.electron || typeof process.resourcesPath !== 'string') return undefined;
    const filename = `${process.platform}-${process.arch}-${process.versions.modules}.node`;
    const candidate = join(process.resourcesPath, 'agent-tooling', 'canvas-cli', 'native', filename);
    return existsSync(candidate) ? candidate : undefined;
  })();
  mkdirSync(LOCAL_HOST_DATA_DIR, { recursive: true });
  await registerQuitCleanup();

  const activeModel = await resolveCanvasModel().catch(() => null);
  const llmEnv: Record<string, string> = {};
  if (activeModel?.connection?.apiKey) {
    llmEnv.PULSE_AGENT_PROVIDER = activeModel.modelType === 'claude' ? 'anthropic' : 'openai';
    llmEnv.PULSE_AGENT_API_KEY = activeModel.connection.apiKey;
    if (activeModel.connection.baseURL) llmEnv.PULSE_AGENT_BASE_URL = activeModel.connection.baseURL;
    if (activeModel.model) llmEnv.PULSE_AGENT_MODEL = activeModel.model;
  }

  const stderrLines: string[] = [];
  const nodePath = buildDaemonNodePath();
  const child = spawn(process.execPath, [bundlePath], {
    env: {
      ...process.env,
      ...llmEnv,
      ELECTRON_RUN_AS_NODE: '1',
      ...(nodePath ? { NODE_PATH: nodePath } : {}),
      ...(nativeBinding ? { PULSE_SQLITE_NATIVE_BINDING: nativeBinding } : {}),
      PULSE_VPS_HOST: '0.0.0.0',
      PULSE_VPS_PORT: String(cfg.port),
      PULSE_VPS_TOKEN: cfg.token,
      PULSE_VPS_DATA_DIR: LOCAL_HOST_DATA_DIR,
      PULSE_VPS_WORKDIR: homedir(),
      ...(webDir ? { PULSE_VPS_WEB_DIR: webDir } : {}),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8').trim();
    if (text) stderrLines.push(text);
    if (stderrLines.length > 20) stderrLines.shift();
  });

  let exitedError: string | null = null;
  child.once('exit', (code, signal) => {
    if (managed?.child === child) managed = null;
    if (code !== 0) {
      exitedError = stderrLines.join('\n') || `Local host exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
    }
  });
  child.once('error', (err) => {
    if (managed?.child === child) managed = null;
    exitedError = err.message;
  });

  managed = { child, port: cfg.port, token: cfg.token, webServed: Boolean(webDir) };

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (exitedError) {
      return {
        ok: false,
        running: false,
        port: cfg.port,
        lanIp,
        endpoint,
        localUrl,
        error: exitedError,
      };
    }
    if (await probeLocalHealth(cfg.port, cfg.token)) {
      return {
        ok: true,
        running: true,
        port: cfg.port,
        lanIp,
        endpoint,
        localUrl,
        token: cfg.token,
        webServed: Boolean(webDir),
      };
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  stopLocalHostDaemonSync();
  return {
    ok: false,
    running: false,
    port: cfg.port,
    lanIp,
    endpoint,
    localUrl,
    error: stderrLines.join('\n') || `Local host timed out waiting for port ${cfg.port}.`,
  };
}

export async function stopLocalHostDaemon(): Promise<{ ok: boolean; error?: string }> {
  stopLocalHostDaemonSync();
  return { ok: true };
}
