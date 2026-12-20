/**
 * IPC for the in-memory session output (see session-output.ts). Loaded
 * lazily from bootstrap to keep the handlers out of the main bundle.
 * Worker views: pty:attachWorker and pty:detachWorker use pty:workerData:{id}
 * and pty:workerExit:{id}. pty:submitWorker acknowledges host receipt only.
 * Channels: `pty:snapshot` (send, renderer → main), `pty:getScrollback` (invoke).
 */
import { ipcMain } from 'electron';
import type { WorkerInputIdentity } from '../../shared/api/workspace-api';
import { hasSession, registerPtyObserver, writeToSession } from './pty-manager';
import { formatWorkerSubmission, sharedStructuredWorkerManager } from '@pulse-coder/canvas-agent-tools';
import { getSessionScrollback, publishSessionSnapshot, readRawTerminalOutput } from './session-output';

export function setupScrollbackIpc(): void {
  // Subscribers do not claim a dock lease. Closing a view only detaches its observer.
  const listeners = new Map<string, () => void>();
  const reconcileDeadTerminal = (id: string, alive = hasSession(id)) => {
    const snap = sharedStructuredWorkerManager.getSnapshot(id);
    if (snap && snap.mode === 'terminal' && snap.finishedAt === undefined && !alive) {
      sharedStructuredWorkerManager.markTerminalExited(id, null);
      return sharedStructuredWorkerManager.getSnapshot(id);
    }
    return snap;
  };
  ipcMain.on('pty:attachWorker', ({ sender }, id: string) => {
    const alive = hasSession(id);
    const snapshot = reconcileDeadTerminal(id, alive);
    if (!snapshot?.sessionId || snapshot.mode !== 'terminal' || snapshot.finishedAt !== undefined || !alive) {
      sender.send(`pty:workerExit:${id}`, -1);
      return;
    }
    const key = `${sender.id}:${id}`;
    listeners.get(key)?.();
    const detach = () => {
      unsubscribe();
      sender.off('destroyed', detach);
      listeners.delete(key);
    };
    const unsubscribe = registerPtyObserver({
      onData: (info, data) => {
        if (info.id === id && !sender.isDestroyed()) sender.send(`pty:workerData:${id}`, data);
      },
      onExit: (info, code) => {
        if (info.id !== id) return;
        detach();
        if (!sender.isDestroyed()) sender.send(`pty:workerExit:${id}`, code);
      },
    });
    listeners.set(key, detach);
    sender.once('destroyed', detach);
    sender.send(`pty:workerData:${id}`, readRawTerminalOutput(id));
  });
  ipcMain.on('pty:detachWorker', ({ sender }, id: string) => listeners.get(`${sender.id}:${id}`)?.());
  ipcMain.handle('pty:submitWorker', (_event, id: string, data: string, owner: WorkerInputIdentity) => {
    const alive = hasSession(id);
    const worker = reconcileDeadTerminal(id, alive);
    if (!worker || !owner?.sessionId || typeof data !== 'string' || !data ||
        worker.sessionId !== owner.sessionId || worker.dispatchId !== owner.dispatchId ||
        worker.startedAt !== owner.startedAt || worker.mode !== owner.mode) return 'rejected';
    if (worker.mode === 'structured') {
      if (alive) return 'rejected';
      return sharedStructuredWorkerManager.sendFollowUp(id, data).ok ? 'accepted' : 'rejected';
    }
    if (worker.finishedAt !== undefined || !alive) return 'rejected';
    const frame = worker.interactive && data.endsWith('\r')
      ? formatWorkerSubmission(worker.agentType, data.slice(0, -1), worker.state)
      : data;
    if (!writeToSession(id, frame)) return 'rejected';
    sharedStructuredWorkerManager.markTerminalInput(id, data);
    if (worker.interactive) sharedStructuredWorkerManager.recordTerminalFollowUp(id, data);
    return 'accepted';
  });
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
      reconcileDeadTerminal(payload.id);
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
