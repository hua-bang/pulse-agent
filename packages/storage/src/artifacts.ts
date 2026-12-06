import { randomUUID } from 'node:crypto';
import { promises as fs, type Dirent } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * An LLM-generated visual product owned by a workspace.
 * Type values are open to extension; v1 covers `html`, `svg`, and `mermaid`.
 */
export type ArtifactType = 'html' | 'svg' | 'mermaid';

export interface ArtifactVersion {
  id: string;
  content: string;
  /** Optional prompt that produced this version, useful as a diff hint. */
  prompt?: string;
  createdAt: number;
}

/**
 * Metadata-only projection for cross-workspace listings (the Library's
 * "all scopes" view). Excludes version contents to keep listings lightweight.
 */
export interface ArtifactSummary {
  id: string;
  workspaceId: string;
  type: ArtifactType;
  title: string;
  versionCount: number;
  pinnedNodeId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface Artifact {
  id: string;
  workspaceId: string;
  type: ArtifactType;
  title: string;
  versions: ArtifactVersion[];
  currentVersionId: string;
  /** When set, the artifact is currently mirrored as this canvas node. */
  pinnedNodeId?: string;
  /** Origin trace: where the artifact came from. */
  source?: {
    sessionId?: string;
    messageIndex?: number;
    origin?: 'agent_tool' | 'inline_promotion' | 'iframe_ai_tab';
  };
  /** Runtime capabilities this artifact's page may invoke. */
  capabilities?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface ArtifactChangeEvent {
  workspaceId: string;
  artifactId: string;
  kind: 'create' | 'update' | 'delete';
}

export interface CreateArtifactInput {
  type: ArtifactType;
  title: string;
  content: string;
  prompt?: string;
  source?: Artifact['source'];
  capabilities?: string[];
}

export interface ArtifactStoreOptions {
  rootDir: string;
  onChange?: (event: ArtifactChangeEvent) => void;
}

export interface ArtifactStore {
  list(workspaceId: string): Promise<Artifact[]>;
  listAll(): Promise<ArtifactSummary[]>;
  get(workspaceId: string, artifactId: string): Promise<Artifact | null>;
  create(workspaceId: string, input: CreateArtifactInput): Promise<Artifact>;
  addVersion(
    workspaceId: string,
    artifactId: string,
    input: { content: string; prompt?: string },
  ): Promise<Artifact | null>;
  update(
    workspaceId: string,
    artifactId: string,
    patch: Partial<Pick<Artifact, 'title' | 'currentVersionId' | 'pinnedNodeId' | 'capabilities'>>,
  ): Promise<Artifact | null>;
  delete(workspaceId: string, artifactId: string): Promise<boolean>;
  getCurrentVersionContent(
    workspaceId: string,
    artifactId: string,
  ): Promise<{ content: string; type: ArtifactType; title: string } | null>;
}

const FILE_VERSION = 1;
const GLOBAL_ARTIFACT_SCOPE = '__global_chat__';
const SAFE_SCOPE_RE = /^[A-Za-z0-9_.:-]+$/;

interface ArtifactsFile {
  version: number;
  artifacts: Artifact[];
}

function isEnoent(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: string }).code === 'ENOENT';
}

function assertSafeScopeId(workspaceId: string): string {
  const trimmed = workspaceId.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..') || !SAFE_SCOPE_RE.test(trimmed)) {
    throw new Error(`Invalid artifact workspaceId: "${workspaceId}"`);
  }
  return trimmed;
}

async function atomicWrite(finalPath: string, body: string): Promise<void> {
  const dir = dirname(finalPath);
  const tmp = join(dir, `${basename(finalPath)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(tmp, body, 'utf-8');
  await fs.rename(tmp, finalPath);
}

/**
 * Pure-Node, host-neutral Artifact store shared by Electron Main and vps-daemon.
 * Persists `<rootDir>/<workspaceId>/artifacts.json` using atomic writes.
 */
export function createArtifactStore(options: ArtifactStoreOptions): ArtifactStore {
  const rootDir = resolve(options.rootDir);
  const notify = (event: ArtifactChangeEvent): void => {
    try {
      options.onChange?.(event);
    } catch {
      // Isolate host notification errors.
    }
  };

  const artifactsPath = (workspaceId: string): string => {
    const safeId = assertSafeScopeId(workspaceId);
    return join(rootDir, safeId, 'artifacts.json');
  };

  const readArtifacts = async (workspaceId: string): Promise<Artifact[]> => {
    let raw: string;
    try {
      raw = await fs.readFile(artifactsPath(workspaceId), 'utf-8');
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
    try {
      const parsed = JSON.parse(raw) as ArtifactsFile;
      return Array.isArray(parsed.artifacts) ? parsed.artifacts : [];
    } catch {
      return [];
    }
  };

  const writeArtifacts = async (workspaceId: string, artifacts: Artifact[]): Promise<void> => {
    const file: ArtifactsFile = { version: FILE_VERSION, artifacts };
    await atomicWrite(artifactsPath(workspaceId), JSON.stringify(file, null, 2));
  };

  return {
    async list(workspaceId: string): Promise<Artifact[]> {
      return readArtifacts(workspaceId);
    },

    async listAll(): Promise<ArtifactSummary[]> {
      let entries: Dirent[];
      try {
        entries = await fs.readdir(rootDir, { withFileTypes: true });
      } catch (err) {
        if (isEnoent(err)) return [];
        throw err;
      }
      const summaries: ArtifactSummary[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dir = entry.name;
        if ((dir.startsWith('__') && dir !== GLOBAL_ARTIFACT_SCOPE) || dir.startsWith('.')) continue;
        if (!SAFE_SCOPE_RE.test(dir)) continue;
        const artifacts = await readArtifacts(dir);
        for (const a of artifacts) {
          summaries.push({
            id: a.id,
            workspaceId: a.workspaceId,
            type: a.type,
            title: a.title,
            versionCount: a.versions.length,
            ...(a.pinnedNodeId ? { pinnedNodeId: a.pinnedNodeId } : {}),
            createdAt: a.createdAt,
            updatedAt: a.updatedAt,
          });
        }
      }
      summaries.sort((a, b) => b.updatedAt - a.updatedAt);
      return summaries;
    },

    async get(workspaceId: string, artifactId: string): Promise<Artifact | null> {
      const all = await readArtifacts(workspaceId);
      return all.find((a) => a.id === artifactId) ?? null;
    },

    async create(workspaceId: string, input: CreateArtifactInput): Promise<Artifact> {
      const safeId = assertSafeScopeId(workspaceId);
      const all = await readArtifacts(safeId);
      const now = Date.now();
      const versionId = randomUUID();
      const artifact: Artifact = {
        id: `art-${now}-${Math.random().toString(36).slice(2, 8)}`,
        workspaceId: safeId,
        type: input.type,
        title: input.title || 'Untitled artifact',
        versions: [
          {
            id: versionId,
            content: input.content,
            prompt: input.prompt,
            createdAt: now,
          },
        ],
        currentVersionId: versionId,
        source: input.source,
        ...(input.capabilities?.length ? { capabilities: input.capabilities } : {}),
        createdAt: now,
        updatedAt: now,
      };
      all.push(artifact);
      await writeArtifacts(safeId, all);
      notify({ workspaceId: safeId, artifactId: artifact.id, kind: 'create' });
      return artifact;
    },

    async addVersion(
      workspaceId: string,
      artifactId: string,
      input: { content: string; prompt?: string },
    ): Promise<Artifact | null> {
      const safeId = assertSafeScopeId(workspaceId);
      const all = await readArtifacts(safeId);
      const idx = all.findIndex((a) => a.id === artifactId);
      if (idx === -1) return null;
      const now = Date.now();
      const versionId = randomUUID();
      const updated: Artifact = {
        ...all[idx],
        versions: [...all[idx].versions, { id: versionId, content: input.content, prompt: input.prompt, createdAt: now }],
        currentVersionId: versionId,
        updatedAt: now,
      };
      all[idx] = updated;
      await writeArtifacts(safeId, all);
      notify({ workspaceId: safeId, artifactId, kind: 'update' });
      return updated;
    },

    async update(
      workspaceId: string,
      artifactId: string,
      patch: Partial<Pick<Artifact, 'title' | 'currentVersionId' | 'pinnedNodeId' | 'capabilities'>>,
    ): Promise<Artifact | null> {
      const safeId = assertSafeScopeId(workspaceId);
      const all = await readArtifacts(safeId);
      const idx = all.findIndex((a) => a.id === artifactId);
      if (idx === -1) return null;
      if (patch.currentVersionId && !all[idx].versions.some((v) => v.id === patch.currentVersionId)) {
        return all[idx];
      }
      const updated: Artifact = {
        ...all[idx],
        ...patch,
        updatedAt: Date.now(),
      };
      all[idx] = updated;
      await writeArtifacts(safeId, all);
      notify({ workspaceId: safeId, artifactId, kind: 'update' });
      return updated;
    },

    async delete(workspaceId: string, artifactId: string): Promise<boolean> {
      const safeId = assertSafeScopeId(workspaceId);
      const all = await readArtifacts(safeId);
      const next = all.filter((a) => a.id !== artifactId);
      if (next.length === all.length) return false;
      await writeArtifacts(safeId, next);
      notify({ workspaceId: safeId, artifactId, kind: 'delete' });
      return true;
    },

    async getCurrentVersionContent(
      workspaceId: string,
      artifactId: string,
    ): Promise<{ content: string; type: ArtifactType; title: string } | null> {
      const artifact = await this.get(workspaceId, artifactId);
      if (!artifact) return null;
      const version = artifact.versions.find((v) => v.id === artifact.currentVersionId)
        ?? artifact.versions[artifact.versions.length - 1];
      if (!version) return null;
      return { content: version.content, type: artifact.type, title: artifact.title };
    },
  };
}
