/**
 * Electron Main thin adapter over `@pulse-coder/storage/artifacts`.
 * Keeps `BrowserWindow` change broadcasting inside Electron while sharing
 * the pure-Node persistence store with `apps/vps-daemon`.
 */
import { BrowserWindow } from 'electron';
import {
  createArtifactStore,
  type Artifact,
  type ArtifactChangeEvent,
  type ArtifactSummary,
  type ArtifactType,
  type CreateArtifactInput,
} from '@pulse-coder/storage/artifacts';
import { STORE_DIR } from '../canvas/persistence/paths';

export type { Artifact, ArtifactSummary, ArtifactType, ArtifactVersion } from '@pulse-coder/storage';

function broadcast(event: ArtifactChangeEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send('artifact:change', event);
  }
}

const store = createArtifactStore({
  rootDir: STORE_DIR,
  onChange: broadcast,
});

export const listArtifacts = (workspaceId: string): Promise<Artifact[]> =>
  store.list(workspaceId);

export const listAllArtifactSummaries = (): Promise<ArtifactSummary[]> =>
  store.listAll();

export const getArtifact = (workspaceId: string, artifactId: string): Promise<Artifact | null> =>
  store.get(workspaceId, artifactId);

export const createArtifact = (workspaceId: string, input: CreateArtifactInput): Promise<Artifact> =>
  store.create(workspaceId, input);

export const addArtifactVersion = (
  workspaceId: string,
  artifactId: string,
  input: { content: string; prompt?: string },
): Promise<Artifact | null> =>
  store.addVersion(workspaceId, artifactId, input);

export const updateArtifact = (
  workspaceId: string,
  artifactId: string,
  patch: Partial<Pick<Artifact, 'title' | 'currentVersionId' | 'pinnedNodeId' | 'capabilities'>>,
): Promise<Artifact | null> =>
  store.update(workspaceId, artifactId, patch);

export const deleteArtifact = (workspaceId: string, artifactId: string): Promise<boolean> =>
  store.delete(workspaceId, artifactId);

export const getCurrentVersionContent = (
  workspaceId: string,
  artifactId: string,
): Promise<{ content: string; type: ArtifactType; title: string } | null> =>
  store.getCurrentVersionContent(workspaceId, artifactId);
