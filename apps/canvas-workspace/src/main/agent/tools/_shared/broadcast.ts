import { BrowserWindow } from 'electron';
import type { BroadcastPort, BroadcastVisualStreamPayload } from '@pulse-coder/canvas-agent-tools';

const electronBroadcastPort: BroadcastPort = {
  broadcastUpdate(workspaceId, nodeIds) {
    const payload = {
      type: 'canvas:updated' as const,
      workspaceId,
      nodeIds,
      source: 'canvas-agent' as const,
    };
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      win.webContents.send('canvas:external-update', payload);
    }
  },
  broadcastVisualStream(payload) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      win.webContents.send('canvas-agent:visual-stream', payload);
    }
  },
};

let activeBroadcastPort: BroadcastPort = electronBroadcastPort;

/**
 * Replaces the active broadcast adapter (defaults to Electron BrowserWindow IPC).
 * Pass `null` to restore the default Electron adapter.
 */
export function setBroadcastPort(port: BroadcastPort | null): void {
  activeBroadcastPort = port ?? electronBroadcastPort;
}

/**
 * Push a partial visual content snapshot to every renderer window so the
 * chat-side inline visual can morph progressively — used by `visual_render`
 * to drive the streaming preview when the upstream LLM/provider does NOT
 * emit `tool-input-delta` events itself (which is the common case for
 * OpenAI-compatible endpoints fronting non-streaming providers).
 *
 * Renderer correlates the chunk to a tool-call frame by `toolCallId`.
 */
export function broadcastVisualStream(payload: BroadcastVisualStreamPayload): void {
  activeBroadcastPort.broadcastVisualStream?.(payload);
}

export function broadcastUpdate(workspaceId: string, nodeIds: string[]): void {
  activeBroadcastPort.broadcastUpdate(workspaceId, nodeIds);
}
