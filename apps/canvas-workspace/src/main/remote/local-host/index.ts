import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import type { LocalHostStatusResult } from '../../../shared/api/remote-vps';
import { resolveCanvasModel } from '../../models/config';
import {
  getRemoteWorkspaceConfig,
  listConfiguredRemoteWorkspaceIds,
  type RemoteVpsWorkspaceConfig,
  saveRemoteWorkspaceConfig,
} from '../config';
import { resolveBundledVpsDaemonPath } from '../ssh-bootstrap';
import {
  REMOTE_BROWSER_CONTROL_CAPABILITIES,
  startRemoteCapabilityRelay,
} from '../relay/capability-relay';
import {
  LOCAL_HOST_CONFIG_PATH,
  acquirePreventSleep,
  detectLanIpv4,
  findDefaultRemoteVpsConfig,
  isPreventSleepActive,
  loadOrCreateLocalHostConfig,
  normalizePublicUrl,
  readExistingLocalHostConfig,
  releasePreventSleepSync,
  updateLocalHostConfig,
} from './power-and-config';

export { detectLanIpv4, findDefaultRemoteVpsConfig, loadOrCreateLocalHostConfig };

// Serve the user's real local canvas store directly (SQLite WAL supports concurrent
// multi-process access) so turning remote access on/off never copies or splits workspace data.
const LOCAL_HOST_DATA_DIR = join(homedir(), '.pulse-coder', 'canvas');

interface ManagedLocalHost {
  child: ChildProcess;
  port: number;
  token: string;
  webServed: boolean;
}

let managed: ManagedLocalHost | null = null;
let localHostRelay: { port: number; token: string; stop: () => void } | null = null;
let quitHookRegistered = false;

function stopLocalHostCapabilityRelay(): void {
  const current = localHostRelay;
  localHostRelay = null;
  if (!current) return;
  try {
    current.stop();
  } catch {
    // Ignore teardown errors.
  }
}

function ensureLocalHostCapabilityRelay(port: number, token: string): void {
  if (localHostRelay && localHostRelay.port === port && localHostRelay.token === token) {
    return;
  }
  stopLocalHostCapabilityRelay();
  const stop = startRemoteCapabilityRelay(
    {
      workspaceId: '*',
      remoteWorkspaceId: '*',
      endpoint: `http://127.0.0.1:${port}`,
      token,
      allowCapabilityRelay: true,
    },
    { extraAllowedCapabilities: REMOTE_BROWSER_CONTROL_CAPABILITIES },
  );
  localHostRelay = { port, token, stop };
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
  stopLocalHostCapabilityRelay();
  releasePreventSleepSync();
  const current = managed;
  managed = null;
  if (!current) return;
  try {
    current.child.kill('SIGTERM');
  } catch {
    // Process may already have exited.
  }
}

export async function getLocalHostStatus(): Promise<LocalHostStatusResult> {
  const cfg = loadOrCreateLocalHostConfig();
  const lanIp = detectLanIpv4();
  const port = managed?.port ?? cfg.port;
  const token = managed?.token ?? cfg.token;
  const endpoint = `http://${lanIp}:${port}`;
  const localUrl = `http://127.0.0.1:${port}`;
  const alive =
    Boolean(managed && managed.child.exitCode === null) || (await probeLocalHealth(port, token));
  const defaultRemoteVps = findDefaultRemoteVpsConfig(endpoint);
  return {
    ok: true,
    running: alive,
    port,
    lanIp,
    endpoint,
    localUrl,
    ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
    autoStart: Boolean(cfg.autoStart),
    preventSleepActive: alive && isPreventSleepActive(),
    ...(defaultRemoteVps ? { defaultRemoteVps } : {}),
    ...(alive ? { token, webServed: managed?.webServed ?? Boolean(resolveLocalWebDir()) } : {}),
  };
}

export async function setLocalHostPublicUrl(rawPublicUrl: string): Promise<LocalHostStatusResult> {
  const trimmed = rawPublicUrl.trim();
  if (trimmed && !normalizePublicUrl(trimmed)) {
    const current = await getLocalHostStatus();
    return {
      ...current,
      ok: false,
      error: '请输入有效的非本机回环 http:// 或 https:// 访问地址（如 Tailscale IP 或 HTTPS 域名）。',
    };
  }
  updateLocalHostConfig({ publicUrl: trimmed || null });
  return getLocalHostStatus();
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

/** Loopback endpoint + admin token of the running whole-machine local-host daemon, if active. */
export async function getRunningLocalHostTarget(): Promise<{ endpoint: string; token: string } | null> {
  if (managed && managed.child.exitCode === null) {
    return { endpoint: `http://127.0.0.1:${managed.port}`, token: managed.token };
  }
  const cfg = readExistingLocalHostConfig();
  if (!cfg?.port || !cfg.token) return null;
  if (!(await probeLocalHealth(cfg.port, cfg.token))) return null;
  return { endpoint: `http://127.0.0.1:${cfg.port}`, token: cfg.token };
}

/** Loopback URL for this desktop's own Local LAN Share daemon (immune to Wi-Fi IP changes). */
export function getOwnLocalHostLoopbackEndpoint(configPath?: string): string | null {
  const port = managed?.port ?? readExistingLocalHostConfig(configPath)?.port;
  return port ? `http://127.0.0.1:${port}` : null;
}

async function finalizeRunningLocalHost(params: {
  port: number;
  token: string;
  lanIp: string;
  endpoint: string;
  localUrl: string;
  webServed: boolean;
}): Promise<LocalHostStatusResult> {
  const updated = updateLocalHostConfig({ autoStart: true, port: params.port });
  const preventSleepActive = await acquirePreventSleep();
  ensureLocalHostCapabilityRelay(params.port, params.token);
  return {
    ok: true,
    running: true,
    port: params.port,
    lanIp: params.lanIp,
    endpoint: params.endpoint,
    localUrl: params.localUrl,
    ...(updated.publicUrl ? { publicUrl: updated.publicUrl } : {}),
    token: params.token,
    webServed: params.webServed,
    autoStart: true,
    preventSleepActive,
  };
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
      const needsUpdate =
        !wsCfg.chatRuntime || wsCfg.endpoint !== endpoint || (nextCwd && nextCwd !== wsCfg.cwd);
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
      return finalizeRunningLocalHost({
        port: managed.port,
        token: managed.token,
        lanIp,
        endpoint,
        localUrl,
        webServed: managed.webServed,
      });
    }
    stopLocalHostDaemonSync();
  }

  if (await probeLocalHealth(cfg.port, cfg.token)) {
    return finalizeRunningLocalHost({
      port: cfg.port,
      token: cfg.token,
      lanIp,
      endpoint,
      localUrl,
      webServed: Boolean(resolveLocalWebDir()),
    });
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
    if (managed?.child === child) {
      managed = null;
      stopLocalHostCapabilityRelay();
      releasePreventSleepSync();
    }
    if (code !== 0) {
      exitedError =
        stderrLines.join('\n') || `Local host exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
    }
  });
  child.once('error', (err) => {
    if (managed?.child === child) {
      managed = null;
      stopLocalHostCapabilityRelay();
      releasePreventSleepSync();
    }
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
      return finalizeRunningLocalHost({
        port: cfg.port,
        token: cfg.token,
        lanIp,
        endpoint,
        localUrl,
        webServed: Boolean(webDir),
      });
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
  updateLocalHostConfig({ autoStart: false });
  stopLocalHostDaemonSync();
  return { ok: true };
}

/**
 * Restore local remote access automatically at desktop startup if the user left
 * "允许手机 / 远端访问" turned on. Non-fatal on error.
 */
export async function restoreLocalHostIfEnabled(): Promise<void> {
  const cfg = readExistingLocalHostConfig();
  if (!cfg?.autoStart) return;
  await startLocalHostDaemon({ port: cfg.port }).catch(() => undefined);
}
