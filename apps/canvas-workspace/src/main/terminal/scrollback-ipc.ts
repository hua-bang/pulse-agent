/**
 * IPC for the in-memory session output (see session-output.ts). Loaded
 * lazily from bootstrap to keep the handlers out of the main bundle.
 * Channels: `pty:snapshot` (send, renderer → main), `pty:getScrollback` (invoke).
 */
import { ipcMain } from 'electron';
import { sharedStructuredWorkerManager } from '@pulse-coder/canvas-agent-tools';
import { getSessionScrollback, publishSessionSnapshot } from './session-output';

export function setupScrollbackIpc(): void {
  sharedStructuredWorkerManager.enablePersistence();
  sharedStructuredWorkerManager.ensureHookWatcher();
  ipcMain.on('pty:snapshot', (_event, payload: { id?: unknown; text?: unknown }) => {
    if (typeof payload?.id !== 'string' || !payload.id || typeof payload.text !== 'string') return;
    publishSessionSnapshot(payload.id, payload.text);
  });
  ipcMain.handle(
    'pty:getScrollback',
    async (_event, payload: { id?: unknown; maxChars?: unknown; workspaceId?: unknown }) => {
      if (typeof payload?.id !== 'string' || !payload.id) return { ok: false, error: 'Expected a session id' };
      const maxChars = typeof payload.maxChars === 'number' && payload.maxChars > 0 ? payload.maxChars : undefined;
      const ptySnap = getSessionScrollback(payload.id, maxChars);
      const structured = sharedStructuredWorkerManager.getEncodedScrollback(
        payload.id,
        ptySnap.ok ? ptySnap.text : null,
      );
      if (structured !== null) return { ok: true, text: structured };
      if (ptySnap.ok) return ptySnap;
      if (typeof payload.workspaceId === 'string' && payload.workspaceId) {
        const { tryGetRemotePtyScrollback } = await import('../remote/pty-bridge');
        const remote = await tryGetRemotePtyScrollback(payload.workspaceId, payload.id, maxChars);
        if (remote) return remote;
      }
      return ptySnap;
    },
  );
}
