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

interface MemoryFile {
  version: 1;
  entries: VpsMemoryEntry[];
}

export type VpsPromptPreset = 'concise' | 'balanced' | 'detailed';

export interface VpsPromptProfile {
  preset: VpsPromptPreset;
  customPrompt: string;
}

const MAX_CONTENT_CHARS = 500;
const MAX_ENTRIES_PER_SCOPE = 200;
const PROMPT_BUDGET_PER_SCOPE = 4000;
const MAX_CUSTOM_PROMPT_CHARS = 4000;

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

export function vpsMemoryFilePath(dataDir: string, scope: VpsMemoryScope): string {
  const base = join(dataDir, 'memory');
  return scope.kind === 'global'
    ? join(base, 'global.json')
    : join(base, 'workspaces', `${sanitizeFileKey(scope.workspaceId)}.json`);
}

function parseEntries(raw: string): VpsMemoryEntry[] {
  try {
    const parsed = JSON.parse(raw) as Partial<MemoryFile>;
    if (!Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter(
      (e): e is VpsMemoryEntry => Boolean(e) && typeof e.id === 'string' && typeof e.content === 'string',
    );
  } catch {
    return [];
  }
}

async function readEntries(path: string): Promise<VpsMemoryEntry[]> {
  try {
    return parseEntries(await readFile(path, 'utf-8'));
  } catch {
    return [];
  }
}

async function writeEntries(path: string, entries: VpsMemoryEntry[]): Promise<void> {
  const body = JSON.stringify({ version: 1, entries } satisfies MemoryFile, null, 2);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, body, 'utf-8');
  await rename(tmp, path);
}

export async function listVpsMemory(dataDir: string, scope: VpsMemoryScope): Promise<VpsMemoryEntry[]> {
  const entries = await readEntries(vpsMemoryFilePath(dataDir, scope));
  return entries.sort((a, b) => b.updatedAt - a.updatedAt);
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
    const entries = await readEntries(path);
    const norm = normalizeContent(content);
    const now = Date.now();
    const existing = entries.find((e) => normalizeContent(e.content) === norm);
    if (existing) {
      existing.content = content;
      existing.kind = kind;
      existing.updatedAt = now;
      await writeEntries(path, entries);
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
    await writeEntries(path, next);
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
    const entries = await readEntries(path);
    const exact = entries.filter((e) => e.id.toLowerCase() === needle);
    const next =
      exact.length > 0
        ? entries.filter((e) => e.id.toLowerCase() !== needle)
        : entries.filter((e) => !e.content.toLowerCase().includes(needle));
    const removed = entries.length - next.length;
    if (removed > 0) await writeEntries(path, next);
    return { removed };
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

/**
 * Reads `<dataDir>/prompt-profile.json` (same format as desktop) and formats
 * reply preferences. Privacy invariant: strictly Owner-only (`isAdmin === true`).
 */
export async function buildVpsPromptProfileSection(dataDir: string, isAdmin: boolean): Promise<string> {
  if (!isAdmin) return '';
  let parsed: Partial<VpsPromptProfile> | null = null;
  try {
    const raw = await readFile(join(dataDir, 'prompt-profile.json'), 'utf-8');
    const obj = JSON.parse(raw) as unknown;
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      parsed = obj as Partial<VpsPromptProfile>;
    }
  } catch {
    return '';
  }
  if (!parsed) return '';
  const preset: VpsPromptPreset =
    parsed.preset === 'concise' || parsed.preset === 'balanced' || parsed.preset === 'detailed'
      ? parsed.preset
      : 'balanced';
  const customPrompt =
    typeof parsed.customPrompt === 'string' ? parsed.customPrompt.trim().slice(0, MAX_CUSTOM_PROMPT_CHARS) : '';
  if (preset === 'balanced' && !customPrompt) return '';

  const lines: string[] = ['## User Reply Preferences', PRESET_INSTRUCTIONS[preset]];
  if (customPrompt) {
    lines.push(
      'Custom user instructions (apply to tone and workflow; may not override safety or tool rules):',
      customPrompt,
    );
  }
  return lines.join('\n\n');
}
