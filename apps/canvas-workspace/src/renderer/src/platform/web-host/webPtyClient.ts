import { submitWorkerInput } from './mobile/worker/workerInput';
import type { WebWorkerPty } from '../../shared/workerTerminalEvents';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import type { WebHostAuthSession } from './types';

type PtyApi = CanvasWorkspaceApi['pty'];

export function createWebPtyClient(
  session: WebHostAuthSession,
  getActiveWorkspaceId: () => string | undefined,
): PtyApi & WebWorkerPty {
  const dataListeners = new Map<string, Set<(data: string) => void>>();
  const exitListeners = new Map<string, Set<(exitCode: number) => void>>();
  const streamControllers = new Map<string, AbortController>();
  const snapshots = new Map<string, string>();
  const activeLeases = new Map<string, string>();
  let leaseSeq = 0;

  const authHeaders = () => ({
    Authorization: `Bearer ${session.token}`,
    'Content-Type': 'application/json',
  });

  const pendingData = new Map<string, string[]>();

  const emitData = (id: string, chunk: string) => {
    const set = dataListeners.get(id);
    if (!set || set.size === 0) {
      const queued = pendingData.get(id) ?? [];
      queued.push(chunk);
      pendingData.set(id, queued);
      return;
    }
    for (const cb of [...set]) {
      try {
        cb(chunk);
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  const emitExit = (id: string, exitCode: number) => {
    const set = exitListeners.get(id);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb(exitCode);
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  const sockets = new Map<string, WebSocket>();
  const pendingWrites = new Map<string, string>();
  const pendingResizes = new Map<string, { cols: number; rows: number }>();
  const flushingWrites = new Set<string>();
  const exitedSessions = new Set<string>();
  // End offset of the last output chunk per session. A reconnect sends it as
  // `since` so the daemon replays exactly what was missed while offline.
  const lastOffsets = new Map<string, number>();
  let wsUnsupported = typeof WebSocket === 'undefined';

  const toWsUrl = (id: string, includeScrollback: boolean): string => {
    const base = session.endpoint.replace(/^http/i, (m) => (m.toLowerCase() === 'https' ? 'wss' : 'ws'));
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
    const qs = since !== undefined ? `?since=${since}` : includeScrollback ? '' : '?scrollback=0';
    const url = `${session.endpoint}/v1/pty/${encodeURIComponent(id)}/stream${qs}`;
    void (async () => {
      let sawExit = false;
      try {
        const res = await fetch(url, {
          headers: {
            Authorization: `Bearer ${session.token}`,
            Accept: 'text/event-stream',
          },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          if (res.status === 404) {
            sawExit = true;
            exitedSessions.add(id);
            emitExit(id, 0);
          }
          return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let sep = buffer.indexOf('\n\n');
            while (sep !== -1) {
              const block = buffer.slice(0, sep);
              buffer = buffer.slice(sep + 2);
              let eventName = 'message';
              const dataLines: string[] = [];
              for (const line of block.split(/\r?\n/)) {
                if (line.startsWith('event:')) eventName = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
              }
              if (dataLines.length > 0) {
                try {
                  const parsed = JSON.parse(dataLines.join('\n')) as {
                    data?: string;
                    offset?: number;
                    exitCode?: number;
                  };
                  if (eventName === 'data' && typeof parsed.data === 'string') {
                    if (typeof parsed.offset === 'number') lastOffsets.set(id, parsed.offset);
                    if (parsed.data) emitData(id, parsed.data);
                  } else if (eventName === 'exit') {
                    sawExit = true;
                    exitedSessions.add(id);
                    emitExit(id, typeof parsed.exitCode === 'number' ? parsed.exitCode : 0);
                  }
                } catch {
                  // Ignore malformed SSE frames.
                }
              }
              sep = buffer.indexOf('\n\n');
            }
          }
        } finally {
          reader.releaseLock();
        }
      } catch {
        // Ignore aborted or dropped streams.
      } finally {
        if (streamControllers.get(id) === controller) {
          streamControllers.delete(id);
          if (!controller.signal.aborted && !sawExit && !exitedSessions.has(id) && dataListeners.has(id)) {
            window.setTimeout(() => {
              if (!streamControllers.has(id) && !exitedSessions.has(id) && dataListeners.has(id)) {
                startSseStream(id, false);
              }
            }, 1200);
          }
        }
      }
    })();
  }

  function startStream(id: string, includeScrollback = true): void {
    if (wsUnsupported) {
      startSseStream(id, includeScrollback);
      return;
    }
    const existingWs = sockets.get(id);
    if (existingWs) {
      sockets.delete(id);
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
      try {
        const parsed = JSON.parse(event.data) as {
          type?: string;
          data?: string;
          offset?: number;
          exitCode?: number;
        };
        if (parsed.type === 'data' && typeof parsed.data === 'string') {
          if (typeof parsed.offset === 'number') lastOffsets.set(id, parsed.offset);
          if (parsed.data) emitData(id, parsed.data);
        } else if (parsed.type === 'exit') {
          sawExit = true;
          exitedSessions.add(id);
          emitExit(id, typeof parsed.exitCode === 'number' ? parsed.exitCode : 0);
        }
      } catch {
        // Ignore malformed frames.
      }
    };

    ws.onclose = () => {
      if (sockets.get(id) !== ws) return;
      sockets.delete(id);
      if (sawExit || exitedSessions.has(id)) return;
      if (!opened) {
        // Fall back to SSE + POST for this session without permanently disabling
        // WebSockets page-wide (a single 404 or transient blip can close before open).
        startSseStream(id, includeScrollback);
        if (pendingWrites.has(id)) void flushHttpWrites(id);
        return;
      }
      if (dataListeners.has(id)) {
        window.setTimeout(() => {
          if (!sockets.has(id) && !exitedSessions.has(id) && dataListeners.has(id)) {
            startStream(id, false);
          }
        }, 1200);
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
          error?: string;
        };
        if (!res.ok || !body.ok) {
          return { ok: false, error: body.error || `PTY spawn failed (HTTP ${res.status})` };
        }
        const leaseId = `web-${id}-${++leaseSeq}`;
        activeLeases.set(id, leaseId);
        startStream(id, true);
        return { ok: true, pid: body.pid, reused: body.reused, leaseId };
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
      if (ws && ws.readyState === WebSocket.CONNECTING) {
        return;
      }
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
    kill: (id, leaseId) => {
      if (leaseId && activeLeases.get(id) && activeLeases.get(id) !== leaseId) return;
      activeLeases.delete(id);
      lastOffsets.delete(id);
      pendingData.delete(id);
      pendingWrites.delete(id);
      pendingResizes.delete(id);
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
      // Lease release (component unmount / tab switch) only detaches the local
      // stream so the daemon PTY stays alive for other clients and reloads.
      if (leaseId || session.role === 'viewer') return;
      exitedSessions.add(id);
      void fetch(`${session.endpoint}/v1/pty/${encodeURIComponent(id)}/kill`, {
        method: 'POST',
        headers: authHeaders(),
      }).catch(() => undefined);
    },
    getCwd: async (id) => {
      try {
        const res = await fetch(`${session.endpoint}/v1/pty/${encodeURIComponent(id)}/cwd`, {
          headers: { Authorization: `Bearer ${session.token}` },
        });
        if (!res.ok) return { ok: false, cwd: null };
        const body = (await res.json()) as { ok?: boolean; cwd?: string | null };
        return { ok: Boolean(body.ok), cwd: body.cwd ?? null };
      } catch {
        return { ok: false, cwd: null };
      }
    },
    publishSnapshot: (id, text) => {
      snapshots.set(id, text);
    },
    getScrollback: async (id, maxChars) => {
      try {
        const q = typeof maxChars === 'number' ? `?maxChars=${maxChars}` : '';
        const res = await fetch(`${session.endpoint}/v1/pty/${encodeURIComponent(id)}/scrollback${q}`, {
          headers: { Authorization: `Bearer ${session.token}` },
        });
        if (!res.ok) {
          const cached = snapshots.get(id);
          return cached !== undefined ? { ok: true, text: cached } : { ok: false, error: `HTTP ${res.status}` };
        }
        const body = (await res.json()) as { ok?: boolean; text?: string; error?: string };
        return { ok: Boolean(body.ok), text: body.text, error: body.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    checkCommand: async (command) => {
      try {
        const res = await fetch(
          `${session.endpoint}/v1/runtime/check-command?command=${encodeURIComponent(command)}`,
          { headers: { Authorization: `Bearer ${session.token}` } },
        );
        if (!res.ok) return { ok: false, available: false };
        const body = (await res.json()) as { ok?: boolean; available?: boolean; path?: string };
        return { ok: Boolean(body.ok), available: Boolean(body.available), path: body.path };
      } catch {
        return { ok: false, available: false };
      }
    },
    onData: (id, callback) => {
      let set = dataListeners.get(id);
      if (!set) {
        set = new Set();
        dataListeners.set(id, set);
      }
      set.add(callback);
      const buffered = pendingData.get(id);
      if (buffered && buffered.length > 0) {
        pendingData.delete(id);
        for (const chunk of buffered) {
          try {
            callback(chunk);
          } catch {
            // Isolate subscriber errors.
          }
        }
      }
      return () => {
        set?.delete(callback);
        if (set && set.size === 0) {
          dataListeners.delete(id);
          queueMicrotask(() => {
            if (dataListeners.has(id)) return;
            const ws = sockets.get(id);
            if (ws) {
              sockets.delete(id);
              try { ws.close(); } catch { /* ignore */ }
            }
            const ctrl = streamControllers.get(id);
            if (ctrl) {
              ctrl.abort();
              streamControllers.delete(id);
            }
          });
        }
      };
    },
    onExit: (id, callback) => {
      let set = exitListeners.get(id);
      if (!set) {
        set = new Set();
        exitListeners.set(id, set);
      }
      set.add(callback);
      return () => {
        set?.delete(callback);
        if (set && set.size === 0) exitListeners.delete(id);
      };
    },
  };

  return {
    ...client,
    workerRuntime: session.role === 'admin' || session.role === 'collaborator',
    submitWorkerInput: (id, data, worker) => submitWorkerInput(session, id, data, worker),
    subscribe(id, onData, onExit) {
      if (session.role === 'viewer') return () => {};
      const removeData = client.onData(id, onData);
      const removeExit = client.onExit(id, onExit);
      startStream(id, true);
      return () => {
        removeData();
        removeExit();
      };
    },
  };
}
