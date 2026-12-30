import { submitWorkerInput } from './mobile/worker/workerInput';
import { reportRemoteConnectionState } from './mobile/remoteConnectionState';
import type { WebWorkerPty } from '../../shared/workerTerminalEvents';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import { bindWebPtyResumeProbe } from './clients/webPtyResumeProbe';
import { createWebPtySessionRegistry } from './clients/webPtySessionRegistry';
import {
  createWebPtyQueryHelpers,
  replayPtyScrollback,
  runWebPtySseStream,
} from './clients/webPtySseStream';
import type { WebHostAuthSession } from './types';

type PtyApi = CanvasWorkspaceApi['pty'];

export function createWebPtyClient(
  session: WebHostAuthSession,
  getActiveWorkspaceId: () => string | undefined,
): PtyApi & WebWorkerPty {
  const streamControllers = new Map<string, AbortController>();
  const snapshots = new Map<string, string>();
  const activeLeases = new Map<string, string>();
  const sockets = new Map<string, WebSocket>();
  const pendingWrites = new Map<string, string>();
  const pendingResizes = new Map<string, { cols: number; rows: number }>();
  const flushingWrites = new Set<string>();
  const exitedSessions = new Set<string>();
  const fullReplayPending = new Set<string>();
  const replayOnNextDataListener = new Set<string>();
  const lastOffsets = new Map<string, number>();
  let leaseSeq = 0;
  let wsUnsupported = typeof WebSocket === 'undefined';

  const authHeaders = () => ({
    Authorization: `Bearer ${session.token}`,
    'Content-Type': 'application/json',
  });

  const closeTransport = (id: string) => {
    resumeProbe.clear(id);
    fullReplayPending.delete(id);
    replayOnNextDataListener.delete(id);
    const ws = sockets.get(id);
    if (ws) {
      sockets.delete(id);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    const ctrl = streamControllers.get(id);
    if (ctrl) {
      ctrl.abort();
      streamControllers.delete(id);
    }
  };

  const registry = createWebPtySessionRegistry((id) => {
    resumeProbe.clear(id);
    queueMicrotask(() => {
      if (registry.hasDataListeners(id)) return;
      registry.clearPendingData(id);
      closeTransport(id);
    });
  });

  const isStreamActive = (id: string): boolean => {
    const ws = sockets.get(id);
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return true;
    }
    return streamControllers.has(id);
  };

  const resumeProbe = bindWebPtyResumeProbe(
    sockets,
    (id) => {
      if (!exitedSessions.has(id) && registry.hasDataListeners(id)) {
        registry.clearReconnect(id);
        startStream(id, lastOffsets.get(id) === undefined);
      }
    },
    () => registry.flushReconnects(),
  );

  const toWsUrl = (id: string, includeScrollback: boolean): string => {
    const base = session.endpoint.replace(/^http/i, (m) =>
      m.toLowerCase() === 'https' ? 'wss' : 'ws',
    );
    const qs = new URLSearchParams({ token: session.token });
    const since = includeScrollback ? undefined : lastOffsets.get(id);
    if (since !== undefined) qs.set('since', String(since));
    else if (!includeScrollback) qs.set('scrollback', '0');
    return `${base}/v1/pty/${encodeURIComponent(id)}/ws?${qs.toString()}`;
  };

  const flushHttpWrites = async (id: string): Promise<void> => {
    if (flushingWrites.has(id)) return;
    flushingWrites.add(id);
    try {
      while (true) {
        const ws = sockets.get(id);
        if (ws && ws.readyState === WebSocket.OPEN) {
          const chunk = pendingWrites.get(id);
          if (chunk) {
            pendingWrites.delete(id);
            ws.send(JSON.stringify({ type: 'input', data: chunk }));
          }
          break;
        }
        const chunk = pendingWrites.get(id);
        if (!chunk) break;
        pendingWrites.delete(id);
        await fetch(`${session.endpoint}/v1/pty/${encodeURIComponent(id)}/write`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ data: chunk }),
        }).catch(() => undefined);
      }
    } finally {
      flushingWrites.delete(id);
      if (pendingWrites.has(id)) {
        void flushHttpWrites(id);
      }
    }
  };

  function startSseStream(id: string, includeScrollback = true): void {
    const existing = streamControllers.get(id);
    if (existing) existing.abort();
    const controller = new AbortController();
    streamControllers.set(id, controller);
    exitedSessions.delete(id);
    const since = includeScrollback ? undefined : lastOffsets.get(id);
    if (since === undefined && includeScrollback) fullReplayPending.add(id);
    else fullReplayPending.delete(id);
    registry.clearReconnect(id);
    const qs = since !== undefined ? `?since=${since}` : includeScrollback ? '' : '?scrollback=0';
    const url = `${session.endpoint}/v1/pty/${encodeURIComponent(id)}/stream${qs}`;
    void runWebPtySseStream({
      url,
      token: session.token,
      signal: controller.signal,
      onOpen: () => {
        if (streamControllers.get(id) !== controller) return;
        registry.resetAttempts(id);
        registry.setState(id, { status: 'live', transport: 'sse' });
      },
      onData: (data, offset) => {
        fullReplayPending.delete(id);
        if (typeof offset === 'number') lastOffsets.set(id, offset);
        if (data) registry.emitData(id, data);
      },
      onResize: (cols, rows) => {
        registry.setRemoteSize(id, cols, rows);
      },
      onExit: (exitCode) => {
        fullReplayPending.delete(id);
        exitedSessions.add(id);
        registry.setState(id, {
          status: 'exited',
          exitCode,
          reason: exitCode < 0 ? 'not_found' : 'process',
        });
        registry.emitExit(id, exitCode);
      },
      onError: (status, message) => {
        if (status === 404) return;
        if (status === 401) reportRemoteConnectionState('pty', 'auth-expired');
        if (status === 401 || status === 403) {
          fullReplayPending.delete(id);
          exitedSessions.add(id);
          registry.setState(id, { status: 'error', message, retryable: false });
        }
      },
      onComplete: (sawExit, fatal) => {
        if (streamControllers.get(id) !== controller) return;
        streamControllers.delete(id);
        fullReplayPending.delete(id);
        if (
          !controller.signal.aborted &&
          !sawExit &&
          !fatal &&
          !exitedSessions.has(id) &&
          registry.hasDataListeners(id)
        ) {
          registry.scheduleReconnect(id, () => {
            if (
              !streamControllers.has(id) &&
              !sockets.has(id) &&
              !exitedSessions.has(id) &&
              registry.hasDataListeners(id)
            ) {
              startStream(id, lastOffsets.get(id) === undefined);
            }
          });
        }
      },
    });
  }

  function startStream(id: string, includeScrollback = true): void {
    registry.clearReconnect(id);
    registry.setState(id, { status: 'connecting' });
    if (includeScrollback) fullReplayPending.add(id);
    else fullReplayPending.delete(id);
    const existingCtrl = streamControllers.get(id);
    if (existingCtrl) {
      existingCtrl.abort();
      streamControllers.delete(id);
    }
    if (wsUnsupported) {
      startSseStream(id, includeScrollback);
      return;
    }
    const existingWs = sockets.get(id);
    if (existingWs) {
      sockets.delete(id);
      resumeProbe.clear(id);
      try {
        existingWs.close();
      } catch {
        /* ignore */
      }
    }
    exitedSessions.delete(id);

    let ws: WebSocket;
    try {
      ws = new WebSocket(toWsUrl(id, includeScrollback));
    } catch {
      wsUnsupported = true;
      startSseStream(id, includeScrollback);
      return;
    }
    sockets.set(id, ws);
    let opened = false;
    let sawExit = false;

    ws.onopen = () => {
      if (sockets.get(id) !== ws) return;
      opened = true;
      registry.resetAttempts(id);
      registry.setState(id, { status: 'live', transport: 'ws' });
      resumeProbe.markAlive(id);
      const queuedResize = pendingResizes.get(id);
      if (queuedResize) {
        pendingResizes.delete(id);
        ws.send(JSON.stringify({ type: 'resize', ...queuedResize }));
      }
      const queuedInput = pendingWrites.get(id);
      if (queuedInput) {
        pendingWrites.delete(id);
        ws.send(JSON.stringify({ type: 'input', data: queuedInput }));
      }
    };

    ws.onmessage = (event) => {
      if (sockets.get(id) !== ws || typeof event.data !== 'string') return;
      resumeProbe.markAlive(id);
      try {
        const parsed = JSON.parse(event.data) as {
          type?: string;
          data?: string;
          offset?: number;
          exitCode?: number;
          cols?: number;
          rows?: number;
        };
        if (parsed.type === 'pong') {
          resumeProbe.markPongSupported(id);
          return;
        }
        if (parsed.type === 'data' && typeof parsed.data === 'string') {
          fullReplayPending.delete(id);
          if (typeof parsed.offset === 'number') lastOffsets.set(id, parsed.offset);
          if (parsed.data) registry.emitData(id, parsed.data);
        } else if (
          parsed.type === 'resize' &&
          typeof parsed.cols === 'number' &&
          typeof parsed.rows === 'number'
        ) {
          resumeProbe.markPongSupported(id);
          registry.setRemoteSize(id, parsed.cols, parsed.rows);
        } else if (parsed.type === 'exit') {
          sawExit = true;
          fullReplayPending.delete(id);
          exitedSessions.add(id);
          const code = typeof parsed.exitCode === 'number' ? parsed.exitCode : 0;
          registry.setState(id, { status: 'exited', exitCode: code, reason: 'process' });
          registry.emitExit(id, code);
        }
      } catch {
        // Ignore malformed frames.
      }
    };

    ws.onclose = () => {
      if (sockets.get(id) !== ws) return;
      sockets.delete(id);
      fullReplayPending.delete(id);
      resumeProbe.clear(id);
      if (sawExit || exitedSessions.has(id)) return;
      if (!opened) {
        startSseStream(id, includeScrollback);
        const queuedResize = pendingResizes.get(id);
        if (queuedResize) {
          pendingResizes.delete(id);
          client.resize(id, queuedResize.cols, queuedResize.rows);
        }
        if (pendingWrites.has(id)) void flushHttpWrites(id);
        return;
      }
      if (registry.hasDataListeners(id)) {
        registry.scheduleReconnect(id, () => {
          if (
            !sockets.has(id) &&
            !streamControllers.has(id) &&
            !exitedSessions.has(id) &&
            registry.hasDataListeners(id)
          ) {
            startStream(id, lastOffsets.get(id) === undefined);
          }
        });
      }
    };
  }

  const client: PtyApi = {
    spawn: async (id, cols, rows, cwd, workspaceId, env) => {
      if (session.role === 'viewer') {
        return { ok: false, error: 'Read-only viewer role cannot open remote terminals.' };
      }
      const targetWs = session.workspaceId || workspaceId || getActiveWorkspaceId();
      try {
        const res = await fetch(`${session.endpoint}/v1/pty/spawn`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            id,
            ...(targetWs ? { workspaceId: targetWs } : {}),
            ...(typeof cols === 'number' ? { cols } : {}),
            ...(typeof rows === 'number' ? { rows } : {}),
            ...(cwd ? { cwd } : {}),
            ...(env ? { env } : {}),
          }),
        });
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          pid?: number;
          reused?: boolean;
          cols?: number;
          rows?: number;
          error?: string;
        };
        if (!res.ok || !body.ok) {
          return { ok: false, error: body.error || `PTY spawn failed (HTTP ${res.status})` };
        }
        if (typeof body.cols === 'number' && typeof body.rows === 'number') {
          registry.setRemoteSize(id, body.cols, body.rows);
        }
        const leaseId = `web-${id}-${++leaseSeq}`;
        activeLeases.set(id, leaseId);
        if (isStreamActive(id)) {
          if (!fullReplayPending.has(id)) {
            replayOnNextDataListener.add(id);
          }
        } else {
          startStream(id, true);
        }
        return {
          ok: true,
          pid: body.pid,
          reused: body.reused,
          leaseId,
          cols: body.cols,
          rows: body.rows,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    write: (id, data) => {
      if (session.role === 'viewer') return;
      const ws = sockets.get(id);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
        return;
      }
      pendingWrites.set(id, (pendingWrites.get(id) ?? '') + data);
      if (ws && ws.readyState === WebSocket.CONNECTING) return;
      queueMicrotask(() => {
        void flushHttpWrites(id);
      });
    },
    resize: (id, cols, rows) => {
      if (session.role === 'viewer') return;
      const ws = sockets.get(id);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols, rows }));
        return;
      }
      if (ws && ws.readyState === WebSocket.CONNECTING) {
        pendingResizes.set(id, { cols, rows });
        return;
      }
      void fetch(`${session.endpoint}/v1/pty/${encodeURIComponent(id)}/resize`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ cols, rows }),
      }).catch(() => undefined);
    },
    kill: (id, leaseId, workspaceId) => {
      if (leaseId) {
        if (activeLeases.get(id) && activeLeases.get(id) !== leaseId) return;
        activeLeases.delete(id);
        if (registry.hasDataListeners(id)) return;
        lastOffsets.delete(id);
        registry.clearPendingData(id);
        pendingWrites.delete(id);
        pendingResizes.delete(id);
        closeTransport(id);
        return;
      }
      if (session.role === 'viewer') return;
      activeLeases.delete(id);
      lastOffsets.delete(id);
      registry.clearPendingData(id);
      pendingWrites.delete(id);
      pendingResizes.delete(id);
      registry.clearReconnect(id);
      closeTransport(id);
      exitedSessions.add(id);
      registry.setState(id, { status: 'exited', exitCode: 0, reason: 'stopped' });
      const targetWs = workspaceId || session.workspaceId || getActiveWorkspaceId();
      void fetch(`${session.endpoint}/v1/pty/${encodeURIComponent(id)}/kill`, {
        method: 'POST',
        headers: authHeaders(),
        ...(targetWs ? { body: JSON.stringify({ workspaceId: targetWs }) } : {}),
      }).catch(() => undefined);
    },
    ...createWebPtyQueryHelpers(session.endpoint, session.token, snapshots),
    publishSnapshot: (id, text) => {
      snapshots.set(id, text);
    },
    onData: (id, callback) => {
      let active = true;
      const unsub = registry.onData(id, callback);
      if (replayOnNextDataListener.delete(id)) {
        replayPtyScrollback(client.getScrollback, id, () => active, callback);
      }
      return () => {
        active = false;
        unsub();
      };
    },
    onExit: (id, callback) => registry.onExit(id, callback),
    onState: (id, callback) => registry.onState(id, callback),
    onRemoteResize: (id, callback) => registry.onRemoteResize(id, callback),
    reconnect: (id) => {
      if (session.role === 'viewer') return;
      exitedSessions.delete(id);
      registry.resetAttempts(id);
      registry.clearReconnect(id);
      startStream(id, lastOffsets.get(id) === undefined);
    },
  };

  return {
    ...client,
    workerRuntime: session.role === 'admin' || session.role === 'collaborator',
    submitWorkerInput: (id, data, worker, kind) =>
      submitWorkerInput(session, id, data, worker, kind),
    subscribe(id, onData, onExit, _workspaceId) {
      if (session.role === 'viewer') return () => {};
      let active = true;
      const wasStreaming = isStreamActive(id);
      const needsLocalReplay = wasStreaming && !fullReplayPending.has(id);
      replayOnNextDataListener.delete(id);
      const removeData = client.onData(id, onData);
      const removeExit = client.onExit(id, onExit);
      if (needsLocalReplay) {
        replayPtyScrollback(client.getScrollback, id, () => active, onData);
      } else if (!wasStreaming) {
        startStream(id, true);
      }
      return () => {
        active = false;
        removeData();
        removeExit();
      };
    },
  };
}
