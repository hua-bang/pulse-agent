import { realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface AgySessionIndexEntry {
  id: string;
  updatedAtMs: number;
}

export interface AgySessionBaseline {
  sessionIds: string[];
  lastConversationId?: string;
}

export interface AgySessionMatch {
  id: string;
  cwd?: string;
  transcriptPath?: string;
  updatedAtMs?: number;
  source: 'hook' | 'last-cache';
}

export interface AgyHookEnsureResult {
  installed: boolean;
  unchanged?: boolean;
  hooksPath?: string;
  reason?: 'unsupported-platform' | 'disabled-by-user' | 'invalid-hooks-json' | 'write-failed';
}

export const PULSE_AGY_SESSION_CAPTURE_HOOK_NAME = 'pulse-canvas-session-capture';
export const PULSE_AGY_CAPTURE_TOKEN_ENV = 'PULSE_CANVAS_AGY_CAPTURE_TOKEN';
export const PULSE_AGY_CAPTURE_DIR_ENV = 'PULSE_CANVAS_AGY_CAPTURE_DIR';

const CAPTURE_CLOCK_SKEW_MS = 2_000;
const STALE_CAPTURE_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONVERSATION_FILE_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|pb|sqlite)$/i;
const CAPTURE_TOKEN_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;

export const getAgyCliDir = (): string =>
  process.env.AGY_CLI_HOME?.trim() || join(homedir(), '.gemini', 'antigravity-cli');

export const getAgyBrainDir = (): string => join(getAgyCliDir(), 'brain');

export const getAgyTranscriptPath = (sessionId: string): string =>
  join(getAgyBrainDir(), sessionId, '.system_generated', 'logs', 'transcript.jsonl');

export const getAgyConversationsDir = (): string => join(getAgyCliDir(), 'conversations');

export const getAgyLastConversationsPath = (): string =>
  join(getAgyCliDir(), 'cache', 'last_conversations.json');

export const getAgyGlobalHooksPath = (): string =>
  process.env.AGY_HOOKS_PATH?.trim() || join(homedir(), '.gemini', 'config', 'hooks.json');

export const getAgyCaptureDir = (): string =>
  process.env[PULSE_AGY_CAPTURE_DIR_ENV]?.trim()
  || join(homedir(), '.pulse-coder', 'canvas', 'agy-captures');

/**
 * Pure POSIX sh command registered under AGY's global SessionStart hook.
 * - No-op (zero disk/subshell work) unless PULSE_CANVAS_AGY_CAPTURE_TOKEN is set.
 * - Rejects tokens containing path characters.
 * - Atomically writes AGY's stdin JSON payload so Node parses conversationId reliably.
 * - Always emits valid protojson `{}` and exits 0.
 */
export const buildAgySessionCaptureHookCommand = (): string =>
  'if [ -n "$PULSE_CANVAS_AGY_CAPTURE_TOKEN" ]; then '
  + 'case "$PULSE_CANVAS_AGY_CAPTURE_TOKEN" in *[!a-zA-Z0-9_-]*) cat >/dev/null ;; *) '
  + '_d="${PULSE_CANVAS_AGY_CAPTURE_DIR:-$HOME/.pulse-coder/canvas/agy-captures}"; '
  + '(mkdir -p "$_d" 2>/dev/null && '
  + 'cat > "$_d/$PULSE_CANVAS_AGY_CAPTURE_TOKEN.tmp" 2>/dev/null && '
  + 'mv "$_d/$PULSE_CANVAS_AGY_CAPTURE_TOKEN.tmp" "$_d/$PULSE_CANVAS_AGY_CAPTURE_TOKEN.json" 2>/dev/null) '
  + '|| cat >/dev/null '
  + ';; esac; else cat >/dev/null; fi; printf \'{}\'';

const expectedHookEntry = () => ({
  SessionStart: [
    {
      type: 'command',
      command: buildAgySessionCaptureHookCommand(),
      timeout: 5,
    },
  ],
});

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const atomicWriteJson = async (filePath: string, data: unknown): Promise<void> => {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmpPath, filePath);
};

export const pruneStaleAgyHookCaptures = async (
  maxAgeMs = STALE_CAPTURE_MAX_AGE_MS,
  nowMs = Date.now(),
): Promise<void> => {
  const dir = getAgyCaptureDir();
  const entries = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    entries.map(async (name) => {
      if (!name.endsWith('.json') && !name.endsWith('.tmp')) return;
      const fullPath = join(dir, name);
      const info = await stat(fullPath).catch(() => null);
      if (info && nowMs - info.mtimeMs >= maxAgeMs) {
        await unlink(fullPath).catch(() => undefined);
      }
    }),
  );
};

/**
 * Ensures the env-gated Pulse Canvas SessionStart hook exists in AGY's global
 * `~/.gemini/config/hooks.json`. Preserves all other hooks, respects explicit
 * `"enabled": false`, and never overwrites malformed user JSON.
 */
export const ensureAgySessionCaptureHook = async (): Promise<AgyHookEnsureResult> => {
  if (process.platform === 'win32') {
    return { installed: false, reason: 'unsupported-platform' };
  }
  const hooksPath = getAgyGlobalHooksPath();
  void pruneStaleAgyHookCaptures().catch(() => undefined);

  let existing: Record<string, unknown> = {};
  try {
    const raw = await readFile(hooksPath, 'utf8');
    if (raw.trim().length > 0) {
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainRecord(parsed)) {
        return { installed: false, hooksPath, reason: 'invalid-hooks-json' };
      }
      existing = parsed;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { installed: false, hooksPath, reason: 'invalid-hooks-json' };
    }
  }

  const currentHook = existing[PULSE_AGY_SESSION_CAPTURE_HOOK_NAME];
  if (isPlainRecord(currentHook) && currentHook.enabled === false) {
    return { installed: false, hooksPath, reason: 'disabled-by-user' };
  }

  const desired = expectedHookEntry();
  if (JSON.stringify(currentHook) === JSON.stringify(desired)) {
    return { installed: true, unchanged: true, hooksPath };
  }

  try {
    await atomicWriteJson(hooksPath, {
      ...existing,
      [PULSE_AGY_SESSION_CAPTURE_HOOK_NAME]: desired,
    });
    return { installed: true, hooksPath };
  } catch {
    return { installed: false, hooksPath, reason: 'write-failed' };
  }
};

interface AgyHookPayload {
  conversationId?: unknown;
  cwd?: unknown;
  transcriptPath?: unknown;
}

export const findAgySessionByToken = async (input: {
  token: string;
  consume?: boolean;
}): Promise<{ session?: AgySessionMatch }> => {
  const token = input.token.trim();
  if (!CAPTURE_TOKEN_PATTERN.test(token)) return {};
  const filePath = join(getAgyCaptureDir(), `${token}.json`);
  const raw = await readFile(filePath, 'utf8').catch(() => null);
  if (!raw) return {};

  let parsed: AgyHookPayload;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isPlainRecord(value)) return {};
    parsed = value;
  } catch {
    return {};
  }

  const conversationId = typeof parsed.conversationId === 'string'
    ? parsed.conversationId.trim()
    : '';
  if (!conversationId) return {};

  const info = await stat(filePath).catch(() => null);
  if (input.consume !== false) {
    await unlink(filePath).catch(() => undefined);
  }

  return {
    session: {
      id: conversationId,
      cwd: typeof parsed.cwd === 'string' && parsed.cwd.trim() ? parsed.cwd.trim() : undefined,
      transcriptPath: typeof parsed.transcriptPath === 'string' && parsed.transcriptPath.trim()
        ? parsed.transcriptPath.trim()
        : undefined,
      updatedAtMs: info?.mtimeMs,
      source: 'hook',
    },
  };
};

const normalizePathKey = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const resolved = resolve(trimmed);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
};

const candidateCwdKeys = (cwd?: string): Set<string> => {
  const keys = new Set<string>();
  const trimmed = cwd?.trim();
  if (!trimmed) return keys;
  keys.add(trimmed);
  keys.add(normalizePathKey(trimmed));
  try {
    const real = realpathSync(trimmed);
    keys.add(real);
    keys.add(normalizePathKey(real));
  } catch {
    // Directory may not exist locally (or may be synthetic in tests).
  }
  return keys;
};

export const readAgyLastConversationForCwd = async (
  cwd?: string,
): Promise<string | undefined> => {
  const candidates = candidateCwdKeys(cwd);
  if (candidates.size === 0) return undefined;
  const raw = await readFile(getAgyLastConversationsPath(), 'utf8').catch(() => null);
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed)) return undefined;

  for (const key of candidates) {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  for (const [entryKey, value] of Object.entries(parsed)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    if (candidates.has(normalizePathKey(entryKey))) return value.trim();
  }
  return undefined;
};

export const readAgyDiskSessions = async (): Promise<AgySessionIndexEntry[]> => {
  const byId = new Map<string, number>();

  const brainDir = getAgyBrainDir();
  const brainEntries = await readdir(brainDir, { withFileTypes: true }).catch(() => []);
  await Promise.all(
    brainEntries.map(async (entry) => {
      if (!entry.isDirectory() || !UUID_PATTERN.test(entry.name)) return;
      const info = await stat(join(brainDir, entry.name)).catch(() => null);
      if (!info) return;
      const prev = byId.get(entry.name) ?? 0;
      if (info.mtimeMs > prev) byId.set(entry.name, info.mtimeMs);
    }),
  );

  const convDir = getAgyConversationsDir();
  const convEntries = await readdir(convDir, { withFileTypes: true }).catch(() => []);
  await Promise.all(
    convEntries.map(async (entry) => {
      if (!entry.isFile()) return;
      const match = CONVERSATION_FILE_PATTERN.exec(entry.name);
      if (!match) return;
      const id = match[1];
      const info = await stat(join(convDir, entry.name)).catch(() => null);
      if (!info) return;
      const prev = byId.get(id) ?? 0;
      if (info.mtimeMs > prev) byId.set(id, info.mtimeMs);
    }),
  );

  return [...byId.entries()]
    .map(([id, updatedAtMs]) => ({ id, updatedAtMs }))
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
};

export const readAgySessionBaseline = async (cwd?: string): Promise<AgySessionBaseline> => {
  const [sessions, lastConversationId] = await Promise.all([
    readAgyDiskSessions(),
    readAgyLastConversationForCwd(cwd),
  ]);
  return {
    sessionIds: sessions.map((entry) => entry.id),
    ...(lastConversationId ? { lastConversationId } : {}),
  };
};

/**
 * Conservative on-disk session detection (Plan A fallback when the SessionStart
 * hook could not be installed). Requires direct cwd ownership evidence from
 * `last_conversations.json` and refuses to bind when multiple new sessions
 * appear or when no cwd-verified candidate exists.
 */
export const detectNewAgySession = async (input: {
  baselineIds: string[];
  baselineLastConversationId?: string;
  launchStartedAtMs: number;
  cwd?: string;
}): Promise<{ session?: AgySessionMatch; ambiguous?: boolean }> => {
  const baselineSet = new Set(input.baselineIds);
  const cutoffMs = input.launchStartedAtMs - CAPTURE_CLOCK_SKEW_MS;
  const [currentSessions, currentLastId] = await Promise.all([
    readAgyDiskSessions(),
    readAgyLastConversationForCwd(input.cwd),
  ]);

  const newDiskSessions = currentSessions.filter(
    (entry) => !baselineSet.has(entry.id) && entry.updatedAtMs >= cutoffMs,
  );
  if (newDiskSessions.length > 1) {
    return { ambiguous: true };
  }

  const lastChangedToFresh = Boolean(
    currentLastId
    && currentLastId !== input.baselineLastConversationId
    && !baselineSet.has(currentLastId),
  );

  if (lastChangedToFresh && currentLastId) {
    if (newDiskSessions.length === 0 || newDiskSessions[0].id === currentLastId) {
      return {
        session: {
          id: currentLastId,
          cwd: input.cwd,
          updatedAtMs: newDiskSessions[0]?.updatedAtMs,
          source: 'last-cache',
        },
      };
    }
    return { ambiguous: true };
  }

  return {};
};
