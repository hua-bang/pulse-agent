import { createCanvasCompatibilityStore, type LegacyCanvas } from '@pulse-coder/storage/canvas';
import type { PulseStorage } from '@pulse-coder/storage';
import { noopBroadcastPort, type BroadcastPort } from '../ports.js';

export const CORE_CANVAS_TOOL_NAMES = [
  'canvas_list_workspaces',
  'canvas_get_overview',
  'canvas_read_node',
  'canvas_create_node',
  'canvas_update_node',
  'canvas_delete_node',
  'canvas_create_edge',
  'canvas_delete_edge',
  'canvas_arrange_nodes',
] as const;

export type CoreCanvasToolName = (typeof CORE_CANVAS_TOOL_NAMES)[number];

/**
 * Writes a canvas snapshot through `@pulse-coder/storage` while preserving the
 * non-empty overwrite guard (`allowEmpty: true` is passed ONLY when explicitly
 * deleting the last remaining node) and notifying the injected `BroadcastPort`.
 */
export async function writeCanvasGuarded(options: {
  storage: PulseStorage;
  workspaceId: string;
  canvas: LegacyCanvas;
  changedNodeIds?: string[];
  allowEmpty?: boolean;
  broadcast?: BroadcastPort;
}): Promise<void> {
  const store = createCanvasCompatibilityStore(options.storage.canvas);
  await store.writeCanvas(
    options.workspaceId,
    options.canvas,
    options.allowEmpty ? { allowEmpty: true } : undefined,
  );
  (options.broadcast ?? noopBroadcastPort).broadcastUpdate(
    options.workspaceId,
    options.changedNodeIds ?? [],
  );
}
