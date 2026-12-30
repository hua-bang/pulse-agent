import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface CodexSessionIndexEntry {
  id: string;
  threadName?: string;
  updatedAt: string;
}

export interface CodexThreadMatch {
  id: string;
  cwd?: string;
  title?: string;
  updatedAtMs?: number;
}

interface CodexSessionIndexLine {
  id?: unknown;
  thread_name?: unknown;
  updated_at?: unknown;
}

interface CodexThreadRow {
  id?: unknown;
  cwd?: unknown;
  title?: unknown;
  updatedAtMs?: unknown;
}

export const parseCodexSessionIndex = (text: string): CodexSessionIndexEntry[] => {
  const entries: CodexSessionIndexEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const raw = JSON.parse(trimmed) as CodexSessionIndexLine;
      if (typeof raw.id !== 'string' || typeof raw.updated_at !== 'string') continue;
      entries.push({
        id: raw.id,
        threadName: typeof raw.thread_name === 'string' ? raw.thread_name : undefined,
        updatedAt: raw.updated_at,
      });
    } catch {
      // Ignore malformed historical lines rather than breaking restoration.
    }
  }
  return entries.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
};

export const getCodexSessionIndexPath = (): string =>
  join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'session_index.jsonl');

export const getCodexStatePath = (): string =>
  join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'state_5.sqlite');

const escapeSqlString = (value: string): string => value.replace(/'/g, "''");

export const normalizeCodexThreadRows = (rows: CodexThreadRow[]): CodexThreadMatch[] =>
  rows
    .filter((row) => typeof row.id === 'string')
    .map((row) => ({
      id: row.id as string,
      cwd: typeof row.cwd === 'string' ? row.cwd : undefined,
      title: typeof row.title === 'string' ? row.title : undefined,
      updatedAtMs: typeof row.updatedAtMs === 'number' ? row.updatedAtMs : undefined,
    }));

export const buildCodexThreadMarkerSql = (input: {
  marker: string;
  updatedAfterMs?: number;
  cwd?: string;
}): string => {
  const marker = escapeSqlString(input.marker);
  const clauses = [
    `(instr(COALESCE(first_user_message, ''), '${marker}') > 0 OR instr(COALESCE(preview, ''), '${marker}') > 0)`,
  ];
  if (Number.isFinite(input.updatedAfterMs)) {
    clauses.push(`COALESCE(updated_at_ms, updated_at * 1000, 0) >= ${Math.floor(input.updatedAfterMs!)}`);
  }
  if (input.cwd) {
    clauses.push(`cwd = '${escapeSqlString(input.cwd)}'`);
  }
  return `
SELECT id, cwd, title, COALESCE(updated_at_ms, updated_at * 1000, 0) AS updatedAtMs
FROM threads
WHERE ${clauses.join(' AND ')}
ORDER BY updatedAtMs DESC, id DESC
LIMIT 2;
`.trim();
};

const runSqliteJson = (dbPath: string, sql: string): Promise<unknown[]> =>
  new Promise((resolve, reject) => {
    execFile(
      'sqlite3',
      ['-readonly', '-json', dbPath, sql],
      { timeout: 2_000, maxBuffer: 128 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        const trimmed = stdout.trim();
        if (!trimmed) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          resolve(Array.isArray(parsed) ? parsed : []);
        } catch (parseError) {
          reject(parseError);
        }
      },
    );
  });

export const findCodexThreadByMarker = async (input: {
  marker: string;
  updatedAfterMs?: number;
  cwd?: string;
}): Promise<{ session?: CodexThreadMatch; ambiguous?: boolean }> => {
  const marker = input.marker.trim();
  if (!marker) return {};
  const dbPath = getCodexStatePath();
  if (!existsSync(dbPath)) return {};
  const sql = buildCodexThreadMarkerSql({ ...input, marker });
  const rows = normalizeCodexThreadRows((await runSqliteJson(dbPath, sql)) as CodexThreadRow[]);
  if (rows.length === 1) return { session: rows[0] };
  if (rows.length > 1) return { ambiguous: true };
  return {};
};

export const readCodexSessionIndex = async (
  updatedAfter?: string,
): Promise<CodexSessionIndexEntry[]> => {
  const text = await readFile(getCodexSessionIndexPath(), 'utf8').catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  });
  const updatedAfterMs = updatedAfter ? Date.parse(updatedAfter) : Number.NaN;
  const hasUpdatedAfter = Number.isFinite(updatedAfterMs);
  return parseCodexSessionIndex(text).filter((entry) => {
    if (!hasUpdatedAfter) return true;
    const updatedAtMs = Date.parse(entry.updatedAt);
    return Number.isFinite(updatedAtMs) && updatedAtMs >= updatedAfterMs;
  });
};

const ROLLOUT_FILE_RE = /^rollout-.*\.jsonl$/;
const ROLLOUT_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const MAX_ROLLOUT_HEAD_BYTES = 256 * 1024;
const MAX_ROLLOUT_SCAN_FILES = 32;
const MAX_ROLLOUT_SCAN_DEPTH = 5;

function readFileHeadUtf8(filePath: string, maxBytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return bytesRead > 0 ? buf.subarray(0, bytesRead).toString('utf8') : '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function extractRolloutSessionId(headText: string, filePath: string): string | undefined {
  const firstNewline = headText.indexOf('\n');
  const firstLine = (firstNewline >= 0 ? headText.slice(0, firstNewline) : headText).trim();
  if (firstLine.startsWith('{')) {
    try {
      const parsed = JSON.parse(firstLine) as { id?: unknown; payload?: { id?: unknown } };
      if (typeof parsed.payload?.id === 'string' && parsed.payload.id.trim()) {
        return parsed.payload.id.trim();
      }
      if (typeof parsed.id === 'string' && parsed.id.trim()) {
        return parsed.id.trim();
      }
    } catch {
      // Fall back to filename UUID extraction.
    }
  }
  const match = ROLLOUT_UUID_RE.exec(filePath);
  return match?.[1];
}

/**
 * Pure `node:fs` scan for a live Codex session rollout JSONL under
 * `$CODEX_HOME/sessions/` matching `marker` (works on Node 20 / Electron 30
 * and Node 22 with zero SQLite dependency).
 */
export function findCodexRolloutByMarker(
  marker: string,
  startedAtMs: number,
  codexHome?: string,
): { sessionId?: string; rolloutPath: string } | null {
  const trimmedMarker = marker.trim();
  if (!trimmedMarker) return null;
  const baseDir = codexHome?.trim() || process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  const sessionsDir = join(baseDir, 'sessions');
  if (!existsSync(sessionsDir)) return null;

  const minMtimeMs = startedAtMs - 2_000;
  const candidates: Array<{ path: string; mtimeMs: number }> = [];

  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_ROLLOUT_SCAN_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && ROLLOUT_FILE_RE.test(entry.name)) {
        try {
          const st = statSync(fullPath);
          if (st.mtimeMs >= minMtimeMs) {
            candidates.push({ path: fullPath, mtimeMs: st.mtimeMs });
          }
        } catch {
          // Ignore files removed concurrently.
        }
      }
    }
  };

  walk(sessionsDir, 0);
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const candidate of candidates.slice(0, MAX_ROLLOUT_SCAN_FILES)) {
    const head = readFileHeadUtf8(candidate.path, MAX_ROLLOUT_HEAD_BYTES);
    if (!head || !head.includes(trimmedMarker)) continue;
    const sessionId = extractRolloutSessionId(head, candidate.path);
    return { ...(sessionId ? { sessionId } : {}), rolloutPath: candidate.path };
  }
  return null;
}
