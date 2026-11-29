import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { isPathWithin } from './auth.js';
import type { AuthPrincipal } from './shares.js';

const FILE_NAME = 'workspace-dirs.json';

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

/**
 * Per-workspace working directory for agent runs. One daemon can serve
 * several workspaces, each bound to its own folder on the VPS. The owner's
 * desktop sends the folder with each chat start; the daemon remembers it, so
 * web and shared members (who do not know the folder) run in the same place.
 * Falls back to the daemon-wide `PULSE_VPS_WORKDIR`.
 */
export class WorkspaceDirRegistry {
  private dirs: Record<string, string> = {};
  private loaded: Promise<void> | null = null;

  constructor(
    private readonly dataDir: string,
    private readonly defaultDir: string,
  ) {}

  /** The directory a run in `workspaceId` uses. */
  async resolve(workspaceId: string, requested: unknown, principal: AuthPrincipal): Promise<string> {
    await this.load();
    const candidate = typeof requested === 'string' && isAbsolute(requested.trim())
      ? resolve(requested.trim())
      : '';
    // Share tokens stay inside the daemon folder, as for file browsing.
    const allowed = candidate
      && (principal.kind === 'admin' || isPathWithin(this.defaultDir, candidate))
      && (await isDirectory(candidate));
    if (allowed) {
      if (principal.kind === 'admin' && this.dirs[workspaceId] !== candidate) {
        this.dirs[workspaceId] = candidate;
        await this.save().catch(() => undefined);
      }
      return candidate;
    }
    const remembered = this.dirs[workspaceId];
    if (remembered && (await isDirectory(remembered))) return remembered;
    return this.defaultDir;
  }

  private load(): Promise<void> {
    this.loaded ??= readFile(join(this.dataDir, FILE_NAME), 'utf8')
      .then((raw) => {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        for (const [id, dir] of Object.entries(parsed)) {
          if (typeof dir === 'string' && isAbsolute(dir)) this.dirs[id] = dir;
        }
      })
      .catch(() => undefined);
    return this.loaded;
  }

  private async save(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    const path = join(this.dataDir, FILE_NAME);
    await writeFile(`${path}.tmp`, `${JSON.stringify(this.dirs, null, 2)}\n`, 'utf8');
    await rename(`${path}.tmp`, path);
  }
}
