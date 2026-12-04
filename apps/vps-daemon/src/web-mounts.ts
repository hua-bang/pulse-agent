import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface WebMountRecord {
  workspaceId: string;
  endpoint: string;
  token: string;
  workspaceName?: string;
  shareLabel?: string;
  senderName?: string;
  updatedAt: number;
}

const MAX_MOUNTS = 100;

function normalizeEndpoint(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function sanitizeMount(raw: unknown, now: number): WebMountRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  const workspaceId = typeof entry.workspaceId === 'string' ? entry.workspaceId.trim() : '';
  const endpoint = typeof entry.endpoint === 'string' ? normalizeEndpoint(entry.endpoint) : '';
  const token = typeof entry.token === 'string' ? entry.token.trim() : '';
  if (!workspaceId || !endpoint || !token) return null;
  if (!/^https?:\/\//i.test(endpoint)) return null;

  const workspaceName =
    typeof entry.workspaceName === 'string' && entry.workspaceName.trim()
      ? entry.workspaceName.trim().slice(0, 120)
      : undefined;
  const shareLabel =
    typeof entry.shareLabel === 'string' && entry.shareLabel.trim()
      ? entry.shareLabel.trim().slice(0, 80)
      : undefined;
  const senderName =
    typeof entry.senderName === 'string' && entry.senderName.trim()
      ? entry.senderName.trim().slice(0, 80)
      : undefined;
  const updatedAt =
    typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) && entry.updatedAt > 0
      ? Math.floor(entry.updatedAt)
      : now;

  return {
    workspaceId,
    endpoint,
    token,
    ...(workspaceName ? { workspaceName } : {}),
    ...(shareLabel ? { shareLabel } : {}),
    ...(senderName ? { senderName } : {}),
    updatedAt,
  };
}

function dedupeMounts(items: WebMountRecord[]): WebMountRecord[] {
  const byId = new Map<string, WebMountRecord>();
  for (const item of items) {
    const prev = byId.get(item.workspaceId);
    if (!prev || item.updatedAt >= prev.updatedAt) {
      byId.set(item.workspaceId, {
        ...prev,
        ...item,
        ...(item.workspaceName || prev?.workspaceName
          ? { workspaceName: item.workspaceName || prev?.workspaceName }
          : {}),
        ...(item.shareLabel || prev?.shareLabel
          ? { shareLabel: item.shareLabel || prev?.shareLabel }
          : {}),
        ...(item.senderName || prev?.senderName
          ? { senderName: item.senderName || prev?.senderName }
          : {}),
      });
    }
  }
  return Array.from(byId.values()).slice(0, MAX_MOUNTS);
}

/**
 * Persists the admin's mounted external/shared web workspaces on the primary VPS
 * so any browser signing in with the same VPS Admin Token restores the same list.
 */
export class WebMountStore {
  private readonly filePath: string;
  private mounts: WebMountRecord[] = [];
  private loaded = false;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, 'web-mounts.json');
  }

  async load(): Promise<WebMountRecord[]> {
    if (this.loaded) return this.list();
    this.loaded = true;
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { mounts?: unknown }).mounts)
          ? (parsed as { mounts: unknown[] }).mounts
          : [];
      const now = Date.now();
      const valid = list
        .map((item) => sanitizeMount(item, now))
        .filter((item): item is WebMountRecord => item !== null);
      this.mounts = dedupeMounts(valid);
    } catch {
      this.mounts = [];
    }
    return this.list();
  }

  list(): WebMountRecord[] {
    return this.mounts.map((m) => ({ ...m }));
  }

  async replaceAll(rawMounts: unknown[]): Promise<WebMountRecord[]> {
    await this.load();
    const now = Date.now();
    const valid = rawMounts
      .map((item) => sanitizeMount(item, now))
      .filter((item): item is WebMountRecord => item !== null);
    this.mounts = dedupeMounts(valid);
    await this.persist();
    return this.list();
  }

  async upsert(rawMount: unknown): Promise<WebMountRecord[] | null> {
    await this.load();
    const clean = sanitizeMount(rawMount, Date.now());
    if (!clean) return null;
    this.mounts = dedupeMounts([...this.mounts, clean]);
    await this.persist();
    return this.list();
  }

  async remove(workspaceId: string): Promise<WebMountRecord[]> {
    await this.load();
    const target = workspaceId.trim();
    if (!target) return this.list();
    const next = this.mounts.filter((m) => m.workspaceId !== target);
    if (next.length !== this.mounts.length) {
      this.mounts = next;
      await this.persist();
    }
    return this.list();
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    await writeFile(tmpPath, JSON.stringify({ version: 1, mounts: this.mounts }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(tmpPath, this.filePath);
  }
}
