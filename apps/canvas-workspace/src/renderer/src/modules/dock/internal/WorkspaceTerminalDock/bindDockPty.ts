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
  let receivedLiveData = false;
  if (external && result.reused && document.documentElement.dataset.pulseWeb !== 'true') {
    void api.getScrollback?.(sessionId).then((snap) => {
      if (receivedLiveData || !snap?.ok || !snap.text) return;
      const decoded = decodeStructuredWorkerSnapshot(snap.text);
      const text = decoded
        ? decoded.logLines.join('\r\n')
        : snap.text.replace(/\r?\n/g, '\r\n');
      if (text) replay(text);
    }).catch(() => {});
  }
  const removeData = api.onData(sessionId, (data) => {
    receivedLiveData = true;
    onData(data);
  });
  const removeExit = api.onExit(sessionId, onExit);
  return () => {
    removeData();
    removeExit();
    if (!external || result.leaseId) api.kill(sessionId, external ? result.leaseId : undefined);
  };
}

export const MIN_WORKER_DOCK_ROWS = 24;
const LEGACY_WORKER_COLS = 120;
const LEGACY_WORKER_ROWS = 32;

export interface DockGeometryTrackerOptions {
  external?: boolean;
  passiveInitially?: boolean;
  initialRemote?: { cols?: number; rows?: number };
  refitToContainer?: () => void;
}

export function createDockGeometryTracker(
  api: CanvasWorkspaceApi['pty'],
  sessionId: string,
  term: { cols: number; rows: number; resize?: (cols: number, rows: number) => void },
  options: DockGeometryTrackerOptions | boolean = false,
) {
  const opts: DockGeometryTrackerOptions =
    typeof options === 'boolean' ? { passiveInitially: options } : options;
  const external = Boolean(opts.external);
  let hasUserInput = !opts.passiveInitially;
  let stale = Boolean(opts.passiveInitially);
  let suppressLocalResize = false;
  let sawFirstChunk = false;
  let remoteSize: { cols: number; rows: number } | null = null;

  const resizeLocalSilently = (cols: number, rows: number) => {
    if (typeof term.resize !== 'function') return;
    if (term.cols === cols && term.rows === rows) return;
    suppressLocalResize = true;
    try {
      term.resize(cols, rows);
    } finally {
      suppressLocalResize = false;
    }
  };

  const adoptRemoteGeometry = (cols?: number, rows?: number) => {
    if (typeof cols !== 'number' || !Number.isFinite(cols) || cols < 2) return;
    const safeRows =
      typeof rows === 'number' && Number.isFinite(rows) && rows >= 2
        ? rows
        : remoteSize?.rows ?? Math.max(external ? MIN_WORKER_DOCK_ROWS : 1, term.rows);
    remoteSize = { cols, rows: safeRows };
    if (cols !== term.cols || safeRows !== term.rows) {
      stale = true;
      resizeLocalSilently(cols, safeRows);
    }
  };

  if (opts.initialRemote?.cols) {
    adoptRemoteGeometry(opts.initialRemote.cols, opts.initialRemote.rows);
  }

  const unsub = api.onRemoteResize?.(sessionId, ({ cols, rows }) => {
    if (cols !== term.cols || rows !== term.rows) {
      hasUserInput = false;
      adoptRemoteGeometry(cols, rows);
    } else {
      remoteSize = { cols, rows };
    }
  });

  return {
    noteFirstOutput: () => {
      if (sawFirstChunk) return;
      sawFirstChunk = true;
      if (external && opts.passiveInitially && !remoteSize) {
        adoptRemoteGeometry(LEGACY_WORKER_COLS, LEGACY_WORKER_ROWS);
      }
    },
    reclaimOnInput: () => {
      hasUserInput = true;
      if (!stale) return;
      stale = false;
      opts.refitToContainer?.();
      const safeRows = external ? Math.max(MIN_WORKER_DOCK_ROWS, term.rows) : term.rows;
      if (safeRows !== term.rows) resizeLocalSilently(term.cols, safeRows);
      api.resize(sessionId, term.cols, safeRows);
    },
    handleLocalResize: (cols: number, rows: number) => {
      if (suppressLocalResize) return;
      if (!hasUserInput && remoteSize) {
        stale = true;
        resizeLocalSilently(remoteSize.cols, remoteSize.rows);
        return;
      }
      stale = false;
      const safeRows = external ? Math.max(MIN_WORKER_DOCK_ROWS, rows) : rows;
      if (safeRows !== rows) resizeLocalSilently(cols, safeRows);
      api.resize(sessionId, cols, safeRows);
    },
    reclaimIfStale: () => {
      if (!stale) return;
      stale = false;
      const safeRows = external ? Math.max(MIN_WORKER_DOCK_ROWS, term.rows) : term.rows;
      if (safeRows !== term.rows) resizeLocalSilently(term.cols, safeRows);
      api.resize(sessionId, term.cols, safeRows);
    },
    clearStale: () => {
      stale = false;
    },
    dispose: () => {
      unsub?.();
    },
  };
}

export interface AttachDockPtySessionOptions {
  api: CanvasWorkspaceApi['pty'];
  sessionId: string;
  workspaceId?: string;
  externalPtySessionId?: string;
  subscribeWorker?: (
    id: string,
    onData: (data: string) => void,
    onExit: (code: number) => void,
  ) => () => void;
  term: {
    cols: number;
    rows: number;
    resize?: (cols: number, rows: number) => void;
    onData: (listener: (data: string) => void) => { dispose: () => void };
    onResize: (listener: (size: { cols: number; rows: number }) => void) => { dispose: () => void };
    write: (data: string) => void;
    writeln: (data: string) => void;
  };
  isCurrentTerm: () => boolean;
  resolveSpawnCwd: () => string | undefined;
  refitToContainer: () => void;
  onOutput: (data: string) => void;
  onExit: (code: number) => void;
  onInput: (data: string) => void;
  onDismissBootImmediate: () => void;
}

export async function attachDockPtySession({
  api,
  sessionId,
  workspaceId,
  externalPtySessionId,
  subscribeWorker,
  term,
  isCurrentTerm,
  resolveSpawnCwd,
  refitToContainer,
  onOutput,
  onExit,
  onInput,
  onDismissBootImmediate,
}: AttachDockPtySessionOptions): Promise<(() => void) | null> {
  const external = Boolean(externalPtySessionId || subscribeWorker);
  let geometry: ReturnType<typeof createDockGeometryTracker> | null = null;
  const showOutput = (data: string) => {
    geometry?.noteFirstOutput();
    onOutput(data);
  };
  let detach: () => void;
  const spawnedCols = term.cols;
  const spawnedRows = external ? Math.max(MIN_WORKER_DOCK_ROWS, term.rows) : term.rows;

  if (subscribeWorker) {
    geometry = createDockGeometryTracker(api, sessionId, term, {
      external: true,
      passiveInitially: true,
      refitToContainer,
    });
    detach = subscribeWorker(sessionId, showOutput, onExit);
    onDismissBootImmediate();
  } else {
    const result = await api.spawn(sessionId, spawnedCols, spawnedRows, resolveSpawnCwd(), workspaceId);
    if (!isCurrentTerm()) {
      if (result.ok && result.leaseId) api.kill(sessionId, result.leaseId);
      return null;
    }
    if (!result.ok) {
      onDismissBootImmediate();
      term.writeln(`\x1b[31mFailed to spawn shell: ${result.error}\x1b[0m`);
      return null;
    }
    if (externalPtySessionId && result.reused) onDismissBootImmediate();
    geometry = createDockGeometryTracker(api, sessionId, term, {
      external,
      passiveInitially: Boolean(result.reused),
      initialRemote: result.reused ? { cols: result.cols, rows: result.rows } : undefined,
      refitToContainer,
    });
    detach = bindDockPty(
      api,
      sessionId,
      Boolean(externalPtySessionId),
      result,
      showOutput,
      onExit,
      (text) => {
        if (isCurrentTerm()) term.write(text);
      },
    );
    if (!result.reused && (term.cols !== spawnedCols || term.rows !== spawnedRows)) {
      api.resize(
        sessionId,
        term.cols,
        external ? Math.max(MIN_WORKER_DOCK_ROWS, term.rows) : term.rows,
      );
    }
  }

  const activeGeometry = geometry;
  const inputDisposable = term.onData((data) => {
    activeGeometry.reclaimOnInput();
    api.write(sessionId, data);
    onInput(data);
  });
  const resizeDisposable = term.onResize(({ cols, rows }) => {
    activeGeometry.handleLocalResize(cols, rows);
  });

  return () => {
    detach();
    activeGeometry.dispose();
    inputDisposable.dispose();
    resizeDisposable.dispose();
  };
}

