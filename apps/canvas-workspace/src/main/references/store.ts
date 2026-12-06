/**
 * Reference store — Desktop Main adapter over `@pulse-coder/storage/references`.
 * Preserves remote-workspace-files delegation when the workspace is mounted
 * from a remote VPS, falling back to the shared local `ReferenceStore`.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createReferenceStore,
  type ReferenceEntry as StoredReferenceEntry,
} from '@pulse-coder/storage/references';
import type { ReferenceEntry } from '../../shared/references';

const STORE_ROOT = join(homedir(), '.pulse-coder', 'canvas');
const localStore = createReferenceStore({ rootDir: STORE_ROOT });

export async function listReferences(workspaceId: string): Promise<ReferenceEntry[]> {
  try {
    const { readRemoteWorkspaceText } = await import('../remote/workspace-files');
    const remote = await readRemoteWorkspaceText(workspaceId, 'references.json');
    if (remote) {
      if (!remote.exists) return [];
      const parsed = JSON.parse(remote.content) as { references?: ReferenceEntry[] };
      return Array.isArray(parsed.references) ? parsed.references : [];
    }
  } catch (err) {
    console.warn(`[reference-store] remote read failed for "${workspaceId}":`, err);
  }
  try {
    return (await localStore.list(workspaceId)) as ReferenceEntry[];
  } catch (err) {
    console.warn(`[reference-store] failed to read references.json for "${workspaceId}":`, err);
    return [];
  }
}

export async function saveReferences(
  workspaceId: string,
  references: ReferenceEntry[],
): Promise<void> {
  const body = JSON.stringify({ version: 1, references }, null, 2);
  try {
    const { writeRemoteWorkspaceText } = await import('../remote/workspace-files');
    if (await writeRemoteWorkspaceText(workspaceId, 'references.json', body)) {
      return;
    }
  } catch {
    // Fall back to local disk when remote write is unavailable.
  }
  await localStore.save(workspaceId, references as StoredReferenceEntry[]);
}
