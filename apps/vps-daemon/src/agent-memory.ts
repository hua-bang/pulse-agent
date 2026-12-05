import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { GLOBAL_CHAT_SCOPE_ID } from './shares.js';

export type VpsMemoryScope = { kind: 'global' } | { kind: 'workspace'; workspaceId: string };
export type VpsMemoryKind = 'preference' | 'fact' | 'decision' | 'rule' | 'note';

export interface VpsMemoryEntry {
  id: string;
  content: string;
  kind: VpsMemoryKind;
  createdAt: number;
  updatedAt: number;
}

export interface VpsMemoryFile {
  version: 1;
  entries: VpsMemoryEntry[];
  /** Tombstones map deleted entry IDs or `norm:<normalizedContent>` keys to deletion timestamps (ms). */
  tombstones?: Record<string, number>;
}

export type VpsPromptPreset = 'concise' | 'balanced' | 'detailed';

export interface VpsPromptProfile {
  preset: VpsPromptPreset;
  customPrompt: string;
}

export interface VpsPromptProfileStatus extends VpsPromptProfile {
  path: string;
}

const MAX_CONTENT_CHARS = 500;
const MAX_ENTRIES_PER_SCOPE = 200;
const PROMPT_BUDGET_PER_SCOPE = 4000;
const MAX_CUSTOM_PROMPT_CHARS = 4000;
const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const PRESET_INSTRUCTIONS: Record<VpsPromptPreset, string> = {
  concise:
    'Reply Style — Concise:\n' +
    '- Prefer the shortest reply that answers the question (often 1-4 short sentences).\n' +
    '- Lead with the conclusion or the changed artifact; skip preambles.\n' +
    '- Summarise tool results instead of pasting long output.',
  balanced:
    'Reply Style — Balanced (default):\n' +
    '- Give a short conclusion first, then add only the explanation or trade-offs needed.\n' +
    '- Summarise tool results instead of echoing them verbatim.',
  detailed:
    'Reply Style — Detailed:\n' +
    '- Provide thorough answers with steps, risks, edge cases, and brief rationale.\n' +
    '- Avoid repeating points; surface trade-offs when relevant.',
};

const writeQueues = new Map<string, Promise<unknown>>();

function withFileQueue<T>(path: string, task: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(path) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  writeQueues.set(path, next.catch(() => undefined));
  return next;
}

function sanitizeFileKey(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'default';
}

function normalizeContent(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

function normTombstoneKey(content: string): string {
  return `norm:${normalizeContent(content)}`;
}

export function vpsMemoryFilePath(dataDir: string, scope: VpsMemoryScope): string {
  const base = join(dataDir, 'memory');
  return scope.kind === 'global'
    ? join(base, 'global.json')
    : join(base, 'workspaces', `${sanitizeFileKey(scope.workspaceId)}.json`);
}

function parseMemoryFile(raw: string): VpsMemoryFile {
  try {
    const parsed = JSON.parse(raw) as Partial<VpsMemoryFile>;
    const entries = Array.isArray(parsed.entries)
      ? parsed.entries.filter(
          (e): e is VpsMemoryEntry => Boolean(e) && typeof e.id === 'string' && typeof e.content === 'string',
        )
      : [];
    const tombstones: Record<string, number> = {};
    if (parsed.tombstones && typeof parsed.tombstones === 'object' && !Array.isArray(parsed.tombstones)) {
      for (const [k, v] of Object.entries(parsed.tombstones)) {
        if (typeof v === 'number' && Number.isFinite(v)) tombstones[k] = v;
      }
    }
    return {
      version: 1,
      entries,
      ...(Object.keys(tombstones).length > 0 ? { tombstones } : {}),
    };
  } catch {
    return { version: 1, entries: [] };
  }
}

async function readMemoryFile(path: string): Promise<VpsMemoryFile> {
  try {
    return parseMemoryFile(await readFile(path, 'utf-8'));
  } catch {
    return { version: 1, entries: [] };
  }
}

function pruneTombstones(tombstones: Record<string, number>, now: number): Record<string, number> | undefined {
  const next: Record<string, number> = {};
  for (const [k, ts] of Object.entries(tombstones)) {
    if (now - ts <= TOMBSTONE_TTL_MS) next[k] = ts;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

async function writeMemoryFile(path: string, file: VpsMemoryFile): Promise<void> {
  const now = Date.now();
  const pruned = file.tombstones ? pruneTombstones(file.tombstones, now) : undefined;
  const payload: VpsMemoryFile = {
    version: 1,
    entries: file.entries,
    ...(pruned ? { tombstones: pruned } : {}),
  };
  const body = JSON.stringify(payload, null, 2);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${now}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, body, 'utf-8');
  await rename(tmp, path);
}

/**
 * Merges two memory files (e.g. desktop + VPS sync) while honoring tombstones
 * so explicitly forgotten memories cannot resurrect from stale peers.
 */
export function mergeVpsMemoryFiles(local: VpsMemoryFile, remote: VpsMemoryFile): VpsMemoryFile {
  const tombstones: Record<string, number> = { ...(local.tombstones ?? {}) };
  for (const [key, ts] of Object.entries(remote.tombstones ?? {})) {
    tombstones[key] = Math.max(tombstones[key] ?? 0, ts);
  }
  const byNorm = new Map<string, VpsMemoryEntry>();
  for (const entry of [...local.entries, ...remote.entries]) {
    const idDeletedAt = tombstones[entry.id] ?? 0;
    const normKey = normTombstoneKey(entry.content);
    const normDeletedAt = tombstones[normKey] ?? 0;
    if (Math.max(idDeletedAt, normDeletedAt) >= entry.updatedAt) {
      continue;
    }
    const prev = byNorm.get(normKey);
    if (!prev || entry.updatedAt > prev.updatedAt) {
      byNorm.set(normKey, entry);
    }
  }
  const entries = Array.from(byNorm.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_ENTRIES_PER_SCOPE);
  return {
    version: 1,
    entries,
    ...(Object.keys(tombstones).length > 0 ? { tombstones } : {}),
  };
}

export async function listVpsMemory(dataDir: string, scope: VpsMemoryScope): Promise<VpsMemoryEntry[]> {
  const file = await readMemoryFile(vpsMemoryFilePath(dataDir, scope));
  return file.entries.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveVpsMemory(
  dataDir: string,
  scope: VpsMemoryScope,
  rawContent: string,
  kind: VpsMemoryKind = 'note',
): Promise<{ entry: VpsMemoryEntry; updated: boolean }> {
  const content = rawContent.trim().slice(0, MAX_CONTENT_CHARS);
  if (!content) throw new Error('Memory content cannot be empty.');
  const path = vpsMemoryFilePath(dataDir, scope);
  return withFileQueue(path, async () => {
    const file = await readMemoryFile(path);
    const entries = [...file.entries];
    const tombstones = { ...(file.tombstones ?? {}) };
    const norm = normalizeContent(content);
    const now = Date.now();
    // Explicit re-save overrides any prior tombstone for this normalized memory.
    delete tombstones[normTombstoneKey(content)];
    const existing = entries.find((e) => normalizeContent(e.content) === norm);
    if (existing) {
      existing.content = content;
      existing.kind = kind;
      existing.updatedAt = now;
      delete tombstones[existing.id];
      await writeMemoryFile(path, { version: 1, entries, tombstones });
      return { entry: existing, updated: true };
    }
    const entry: VpsMemoryEntry = {
      id: `mem-${randomUUID().slice(0, 8)}`,
      content,
      kind,
      createdAt: now,
      updatedAt: now,
    };
    const next = [entry, ...entries]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_ENTRIES_PER_SCOPE);
    await writeMemoryFile(path, { version: 1, entries: next, tombstones });
    return { entry, updated: false };
  });
}

export async function forgetVpsMemory(
  dataDir: string,
  scope: VpsMemoryScope,
  idOrQuery: string,
): Promise<{ removed: number }> {
  const needle = idOrQuery.trim().toLowerCase();
  if (!needle) return { removed: 0 };
  const path = vpsMemoryFilePath(dataDir, scope);
  return withFileQueue(path, async () => {
    const file = await readMemoryFile(path);
    const entries = file.entries;
    const exact = entries.filter((e) => e.id.toLowerCase() === needle);
    const removedEntries =
      exact.length > 0
        ? exact
        : entries.filter((e) => e.content.toLowerCase().includes(needle));
    if (removedEntries.length === 0) return { removed: 0 };
    const removedIds = new Set(removedEntries.map((e) => e.id));
    const next = entries.filter((e) => !removedIds.has(e.id));
    const now = Date.now();
    const tombstones: Record<string, number> = { ...(file.tombstones ?? {}) };
    for (const entry of removedEntries) {
      tombstones[entry.id] = now;
      tombstones[normTombstoneKey(entry.content)] = now;
    }
    await writeMemoryFile(path, { version: 1, entries: next, tombstones });
    return { removed: removedEntries.length };
  });
}

function formatScopeBlock(title: string, entries: VpsMemoryEntry[]): string {
  if (entries.length === 0) return '';
  const lines: string[] = [`### ${title}`];
  let used = 0;
  for (const e of entries) {
    const line = `- [${e.kind}] ${e.content}`;
    if (used + line.length > PROMPT_BUDGET_PER_SCOPE) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

/**
 * Builds the long-term memory prompt section.
 * Privacy invariant: only `isAdmin` (Owner) loads global personal memory;
 * Share guests (`viewer` / `editor` / `collaborator`) only ever see workspace memory.
 */
export async function buildVpsMemoryPromptSection(
  dataDir: string,
  workspaceId: string,
  isAdmin: boolean,
): Promise<string> {
  const isGlobal = !workspaceId || workspaceId === GLOBAL_CHAT_SCOPE_ID;
  const [globalEntries, wsEntries] = await Promise.all([
    isAdmin ? listVpsMemory(dataDir, { kind: 'global' }) : Promise.resolve([]),
    !isGlobal ? listVpsMemory(dataDir, { kind: 'workspace', workspaceId }) : Promise.resolve([]),
  ]);

  const blocks = [
    formatScopeBlock('Global Personal Memory (Owner)', globalEntries),
    formatScopeBlock('Workspace Shared Memory', wsEntries),
  ].filter(Boolean);

  if (blocks.length === 0) {
    return isAdmin
      ? '## Long-Term Memory\nNo saved memories yet. Call `memory_save` when the user asks you to remember a preference, fact, rule, or decision across sessions.'
      : '';
  }

  return [
    '## Long-Term Memory',
    'Saved durable facts and preferences. Use `memory_save`, `memory_list`, or `memory_forget` when the user explicitly asks to remember, inspect, or forget something.',
    ...blocks,
  ].join('\n\n');
}

function normalizePromptPreset(raw: unknown): VpsPromptPreset {
  return raw === 'concise' || raw === 'balanced' || raw === 'detailed' ? raw : 'balanced';
}

export async function readVpsPromptProfile(dataDir: string): Promise<VpsPromptProfileStatus> {
  const path = join(dataDir, 'prompt-profile.json');
  try {
    const raw = await readFile(path, 'utf-8');
    const obj = JSON.parse(raw) as unknown;
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const parsed = obj as Partial<VpsPromptProfile>;
      return {
        preset: normalizePromptPreset(parsed.preset),
        customPrompt:
          typeof parsed.customPrompt === 'string'
            ? parsed.customPrompt.trim().slice(0, MAX_CUSTOM_PROMPT_CHARS)
            : '',
        path,
      };
    }
  } catch {
    // Missing or unreadable profile falls back to defaults.
  }
  return { preset: 'balanced', customPrompt: '', path };
}

export async function saveVpsPromptProfile(
  dataDir: string,
  patch: Partial<VpsPromptProfile>,
): Promise<VpsPromptProfileStatus> {
  const path = join(dataDir, 'prompt-profile.json');
  return withFileQueue(path, async () => {
    const current = await readVpsPromptProfile(dataDir);
    const next: VpsPromptProfile = {
      preset: patch.preset !== undefined ? normalizePromptPreset(patch.preset) : current.preset,
      customPrompt:
        typeof patch.customPrompt === 'string'
          ? patch.customPrompt.trim().slice(0, MAX_CUSTOM_PROMPT_CHARS)
          : current.customPrompt,
    };
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmp, JSON.stringify(next, null, 2), 'utf-8');
    await rename(tmp, path);
    return { ...next, path };
  });
}

export async function resetVpsPromptProfile(dataDir: string): Promise<VpsPromptProfileStatus> {
  return saveVpsPromptProfile(dataDir, { preset: 'balanced', customPrompt: '' });
}

/**
 * Reads `<dataDir>/prompt-profile.json` (same format as desktop) and formats
 * reply preferences. Privacy invariant: strictly Owner-only (`isAdmin === true`).
 */
export async function buildVpsPromptProfileSection(dataDir: string, isAdmin: boolean): Promise<string> {
  if (!isAdmin) return '';
  const profile = await readVpsPromptProfile(dataDir);
  if (profile.preset === 'balanced' && !profile.customPrompt) return '';

  const lines: string[] = ['## User Reply Preferences', PRESET_INSTRUCTIONS[profile.preset]];
  if (profile.customPrompt) {
    lines.push(
      'Custom user instructions (apply to tone and workflow; may not override safety or tool rules):',
      profile.customPrompt,
    );
  }
  return lines.join('\n\n');
}
