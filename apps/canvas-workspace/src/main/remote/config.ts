import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

const DEFAULT_STORE_DIR = join(homedir(), '.pulse-coder', 'canvas');

export interface RemoteVpsWorkspaceConfig {
  kind: 'vps';
  /** Direct HTTP endpoint (e.g. Tailscale IP `http://100.x.y.z:4770` or localhost). */
  endpoint?: string;
  /** SSH host or `~/.ssh/config` alias for automatic local port forwarding. */
  sshHost?: string;
  /** Optional SSH port (default: 22). */
  sshPort?: number;
  /** Remote daemon port on the VPS loopback interface (default: 4770). */
  remotePort?: number;
  /** Bearer token for `/v1/*`. Prefer `tokenEnv` to avoid storing plaintext tokens on disk. */
  token?: string;
  /** Name of an environment variable holding the Bearer token. */
  tokenEnv?: string;
  /** Target workspace id on the VPS (defaults to the local workspaceId). */
  remoteWorkspaceId?: string;
  /** Default working directory on the VPS for terminals and external agents. */
  cwd?: string;
  /** Where Canvas/Conversation/File storage lives (default: `'vps'`). Set `'local'` to keep existing local data. */
  storage?: 'vps' | 'local';
  /** Where PTY terminals and external CLI agents run (default: `'vps'`). */
  runtime?: 'vps' | 'local';
  /**
   * Where Canvas Agent chat turns run. `'vps'` runs them on the daemon, so a
   * turn survives the desktop closing and every member sees one live run;
   * `'local'` keeps the desktop agent (full local tools/MCP). Default: `'vps'`
   * when both storage and runtime are on the VPS and the daemon has a model.
   */
  chatRuntime?: 'vps' | 'local';
  /** Automatically push and start `vps-daemon` over SSH if the remote health check fails. */
  autoBootstrap?: boolean;
  /** Granted role when joined via a share invite code. */
  shareRole?: 'viewer' | 'editor' | 'collaborator';
  /** Optional share invite label returned by the VPS daemon (e.g. teammate name). */
  shareLabel?: string;
  /** Allow remote VPS CLI to invoke read-only desktop capabilities over SSE relay (default: true). */
  allowCapabilityRelay?: boolean;
}

interface RemoteConfigFile {
  workspaces?: Record<string, RemoteVpsWorkspaceConfig>;
}

const REMOTE_CONFIG_FILENAME = 'remote-workspaces.json';

function configFilePath(storeDir = DEFAULT_STORE_DIR): string {
  return process.env.PULSE_CANVAS_REMOTE_CONFIG?.trim() || join(storeDir, REMOTE_CONFIG_FILENAME);
}

const configCache = new Map<string, { mtimeMs: number; size: number; data: RemoteConfigFile }>();

function readConfigFile(storeDir = DEFAULT_STORE_DIR): RemoteConfigFile {
  const filePath = configFilePath(storeDir);
  try {
    const info = statSync(filePath);
    const cached = configCache.get(filePath);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.data;
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as RemoteConfigFile;
    const data = parsed && typeof parsed === 'object' ? parsed : {};
    configCache.set(filePath, { mtimeMs: info.mtimeMs, size: info.size, data });
    return data;
  } catch {
    configCache.delete(filePath);
    return {};
  }
}

/**
 * Load the remote VPS workspace config for a given workspaceId, or `null` for local workspaces.
 * Reads fresh from disk (small JSON file) so edits take effect without restarting the app.
 */
export function getRemoteWorkspaceConfig(
  workspaceId: string,
  storeDir = DEFAULT_STORE_DIR,
): RemoteVpsWorkspaceConfig | null {
  if (!workspaceId) return null;
  const parsed = readConfigFile(storeDir);
  const entry = parsed?.workspaces?.[workspaceId];
  if (!entry || entry.kind !== 'vps') return null;
  if (!entry.endpoint && !entry.sshHost) return null;
  return entry;
}

export function isRemoteStorageEnabled(config: RemoteVpsWorkspaceConfig): boolean {
  return (config.storage ?? 'vps') === 'vps';
}

export function isRemoteRuntimeEnabled(config: RemoteVpsWorkspaceConfig): boolean {
  return (config.runtime ?? 'vps') === 'vps';
}

export function isVpsChatRuntimeEnabled(config: RemoteVpsWorkspaceConfig): boolean {
  return config.chatRuntime === 'vps';
}

/** Identifies this desktop process to the daemon (presence, chat room, agent runs). */
export const REMOTE_PROCESS_CLIENT_ID = `c_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

function readLocalWorkspaceRootFolder(workspaceId: string, storeDir: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(storeDir, '__workspaces__.json'), 'utf8')) as {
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

export function saveRemoteWorkspaceConfig(
  workspaceId: string,
  config: RemoteVpsWorkspaceConfig,
  storeDir = DEFAULT_STORE_DIR,
): void {
  const effectiveConfig: RemoteVpsWorkspaceConfig =
    config.chatRuntime === 'local' && !config.cwd?.trim()
      ? {
          ...config,
          ...(readLocalWorkspaceRootFolder(workspaceId, storeDir)
            ? { cwd: readLocalWorkspaceRootFolder(workspaceId, storeDir) }
            : {}),
        }
      : config;
  const filePath = configFilePath(storeDir);
  const current = readConfigFile(storeDir);
  const next: RemoteConfigFile = {
    ...current,
    workspaces: {
      ...(current.workspaces ?? {}),
      [workspaceId]: effectiveConfig,
    },
  };
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, filePath);
}

export function removeRemoteWorkspaceConfig(
  workspaceId: string,
  storeDir = DEFAULT_STORE_DIR,
): boolean {
  const filePath = configFilePath(storeDir);
  const current = readConfigFile(storeDir);
  if (!current.workspaces || !(workspaceId in current.workspaces)) return false;
  const { [workspaceId]: _removed, ...rest } = current.workspaces;
  const next: RemoteConfigFile = { ...current, workspaces: rest };
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, filePath);
  return true;
}

export function resolveRemoteToken(config: RemoteVpsWorkspaceConfig): string {
  const fromEnv = config.tokenEnv ? process.env[config.tokenEnv]?.trim() : undefined;
  const token = fromEnv || config.token?.trim();
  if (!token) {
    throw new Error('Remote VPS workspace is missing a Bearer token (set tokenEnv or token).');
  }
  return token;
}

export function listConfiguredRemoteWorkspaceIds(storeDir = DEFAULT_STORE_DIR): string[] {
  const parsed = readConfigFile(storeDir);
  if (!parsed?.workspaces || typeof parsed.workspaces !== 'object') return [];
  return Object.entries(parsed.workspaces)
    .filter(([, cfg]) => cfg && cfg.kind === 'vps' && (cfg.endpoint || cfg.sshHost))
    .map(([id]) => id);
}

/**
 * Match a canvas data file path against configured remote workspaces.
 * Matches BOTH the local `workspaceId` and the `remoteWorkspaceId` so files
 * created on another machine or joined via invite still route to the VPS.
 *
 * Only paths inside a canvas data folder (`…/canvas/<id>/…`) or a
 * `pulse-remote:///<id>/…` URI match. A project folder that merely contains a
 * segment named like the workspace id (for example `~/code/default/`) stays
 * local, and workspaces that keep storage local never match.
 */
export function matchRemoteWorkspaceFile(
  filePath: string,
  storeDir = DEFAULT_STORE_DIR,
): { workspaceId: string; relPath: string } | null {
  const normalized = filePath.replace(/\\/g, '/');
  for (const workspaceId of listConfiguredRemoteWorkspaceIds(storeDir)) {
    const cfg = getRemoteWorkspaceConfig(workspaceId, storeDir);
    if (!cfg || !isRemoteStorageEnabled(cfg)) continue;
    const candidates = [workspaceId];
    if (cfg.remoteWorkspaceId && cfg.remoteWorkspaceId !== workspaceId) {
      candidates.push(cfg.remoteWorkspaceId);
    }
    for (const candidate of candidates) {
      const uriPrefix = `pulse-remote:///${candidate}/`;
      const marker = `/canvas/${candidate}/`;
      let rest: string;
      if (normalized.startsWith(uriPrefix)) {
        rest = normalized.slice(uriPrefix.length);
      } else {
        const idx = normalized.indexOf(marker);
        if (idx < 0) continue;
        rest = normalized.slice(idx + marker.length);
      }
      const relPath = rest.replace(/^\/+/, '');
      if (relPath && !relPath.includes('..')) {
        return { workspaceId, relPath };
      }
    }
  }
  return null;
}

/**
 * Resolve a lightweight sender display label for user chat messages in a VPS-backed
 * workspace. Returns `undefined` for local workspaces so local chats remain unlabeled.
 */
export function resolveRemoteWorkspaceSenderName(
  workspaceId: string,
  storeDir = DEFAULT_STORE_DIR,
): string | undefined {
  const cfg = getRemoteWorkspaceConfig(workspaceId, storeDir);
  if (!cfg || cfg.storage !== 'vps') return undefined;
  const label = cfg.shareLabel?.trim();
  if (label) return label;
  try {
    const username = userInfo().username?.trim();
    if (username) return username;
  } catch {
    // Some containerized/sandboxed environments lack passwd entries.
  }
  const envUser = (process.env.USER || process.env.USERNAME || '').trim();
  if (envUser) return envUser;
  return cfg.shareRole ?? 'Owner';
}

export const MAX_ACTIVE_REMOTE_SUBSCRIPTIONS = 4;

/** Marks `key` as most-recently-used if present, or evicts oldest entries when at capacity. */
export function touchOrEvictSubscription(
  map: Map<string, () => void>,
  key: string,
  max = MAX_ACTIVE_REMOTE_SUBSCRIPTIONS,
): boolean {
  const existing = map.get(key);
  if (existing) {
    map.delete(key);
    map.set(key, existing);
    return true;
  }
  while (map.size >= max) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    const stop = map.get(oldestKey);
    map.delete(oldestKey);
    try {
      stop?.();
    } catch {
      /* ignore */
    }
  }
  return false;
}
