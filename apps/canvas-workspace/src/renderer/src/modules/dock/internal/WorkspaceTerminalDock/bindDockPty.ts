import { decodeStructuredWorkerSnapshot } from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import type { CanvasWorkspaceApi } from '../../../../../../shared/api/workspace-api';

export function bindDockPty(
  api: CanvasWorkspaceApi['pty'],
  sessionId: string,
  external: boolean,
  result: { reused?: boolean; leaseId?: string },
  onData: (data: string) => void,
  onExit: (code: number) => void,
  replay: (text: string) => void,
) {
  if (external && result.reused && document.documentElement.dataset.pulseWeb !== 'true') {
    void api.getScrollback?.(sessionId).then((snap) => {
      if (!snap?.ok || !snap.text) return;
      replay(decodeStructuredWorkerSnapshot(snap.text)?.logLines.join('\r\n') ?? snap.text);
    }).catch(() => {});
  }
  const removeData = api.onData(sessionId, onData);
  const removeExit = api.onExit(sessionId, onExit);
  return () => {
    removeData();
    removeExit();
    if (!external || result.leaseId) api.kill(sessionId, external ? result.leaseId : undefined);
  };
}

export function createDockGeometryTracker(
  api: CanvasWorkspaceApi['pty'],
  sessionId: string,
  term: { cols: number; rows: number },
  initialStale = false,
) {
  let stale = initialStale;
  const unsub = api.onRemoteResize?.(sessionId, ({ cols, rows }) => {
    if (cols !== term.cols || rows !== term.rows) stale = true;
  });
  return {
    reclaimIfStale: () => {
      if (!stale) return;
      stale = false;
      api.resize(sessionId, term.cols, term.rows);
    },
    clearStale: () => {
      stale = false;
    },
    dispose: () => {
      unsub?.();
    },
  };
}
