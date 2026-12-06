import { promises as fs } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { ArtifactType } from './artifacts.js';

export interface NodeReferenceEntry {
  kind: 'node';
  workspaceId: string;
  nodeId: string;
  titleSnapshot?: string;
  typeSnapshot?: string;
  workspaceNameSnapshot?: string;
}

export interface UrlReferenceEntry {
  kind: 'url';
  id: string;
  url: string;
  title?: string;
  group?: string;
}

export interface ArtifactReferenceEntry {
  kind: 'artifact';
  workspaceId: string;
  artifactId: string;
  titleSnapshot?: string;
  typeSnapshot?: ArtifactType;
}

export type ReferenceEntry = NodeReferenceEntry | UrlReferenceEntry | ArtifactReferenceEntry;

export interface ReferenceStore {
  list(workspaceId: string): Promise<ReferenceEntry[]>;
  save(workspaceId: string, references: ReferenceEntry[]): Promise<void>;
}

const FILE_VERSION = 1;
const SAFE_WS_RE = /^[a-zA-Z0-9._-]+$/;

interface ReferencesFile {
  version: number;
  references: ReferenceEntry[];
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'ENOENT');
}

function assertSafeWorkspaceId(workspaceId: string): string {
  const trimmed = workspaceId.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || !SAFE_WS_RE.test(trimmed)) {
    throw new Error(`Invalid workspaceId for references store: "${workspaceId}"`);
  }
  return trimmed;
}

async function atomicWrite(finalPath: string, body: string): Promise<void> {
  const dir = dirname(finalPath);
  const tmp = join(dir, `${basename(finalPath)}.tmp`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(tmp, body, 'utf8');
  await fs.rename(tmp, finalPath);
}

/**
 * Pure-Node per-workspace pinned references store shared by Desktop Main and
 * `apps/vps-daemon`. Persists `<rootDir>/<workspaceId>/references.json`.
 */
export function createReferenceStore(options: { rootDir: string }): ReferenceStore {
  const rootDir = resolve(options.rootDir);

  const filePath = (workspaceId: string): string => {
    const safeId = assertSafeWorkspaceId(workspaceId);
    return join(rootDir, safeId, 'references.json');
  };

  return {
    async list(workspaceId: string): Promise<ReferenceEntry[]> {
      try {
        const raw = await fs.readFile(filePath(workspaceId), 'utf8');
        const parsed = JSON.parse(raw) as ReferencesFile;
        return Array.isArray(parsed?.references) ? parsed.references : [];
      } catch (err) {
        if (isEnoent(err)) return [];
        throw err;
      }
    },

    async save(workspaceId: string, references: ReferenceEntry[]): Promise<void> {
      const payload: ReferencesFile = {
        version: FILE_VERSION,
        references: Array.isArray(references) ? references : [],
      };
      await atomicWrite(filePath(workspaceId), JSON.stringify(payload, null, 2));
    },
  };
}
