import type { PtyConnectionState } from '../../../../../shared/api/workspace-api';
import { computePtyReconnectDelayMs } from './webPtySseStream';

export interface PtyRemoteSize {
  cols: number;
  rows: number;
}

/**
 * Per-session subscriber and state registry for `webPtyClient`.
 * Isolates listener fan-out, buffered startup data, connection state,
 * remote geometry snapshots, and exponential-backoff reconnect timers.
 */
export function createWebPtySessionRegistry(onLastDataListenerRemoved: (id: string) => void) {
  const dataListeners = new Map<string, Set<(data: string) => void>>();
  const exitListeners = new Map<string, Set<(exitCode: number) => void>>();
  const stateListeners = new Map<string, Set<(state: PtyConnectionState) => void>>();
  const resizeListeners = new Map<string, Set<(size: PtyRemoteSize) => void>>();
  const pendingData = new Map<string, string[]>();
  const connectionStates = new Map<string, PtyConnectionState>();
  const remoteSizes = new Map<string, PtyRemoteSize>();
  const reconnectAttempts = new Map<string, number>();
  const reconnectTimers = new Map<string, { timer: number; run: () => void }>();

  const emitTo = <T>(map: Map<string, Set<(v: T) => void>>, id: string, value: T) => {
    const set = map.get(id);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb(value);
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  const addListener = <T>(
    map: Map<string, Set<(v: T) => void>>,
    id: string,
    cb: (v: T) => void,
  ): (() => void) => {
    let set = map.get(id);
    if (!set) {
      set = new Set();
      map.set(id, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) map.delete(id);
    };
  };

  const clearReconnect = (id: string) => {
    const pending = reconnectTimers.get(id);
    if (pending !== undefined) {
      window.clearTimeout(pending.timer);
      reconnectTimers.delete(id);
    }
  };

  return {
    hasDataListeners: (id: string) => (dataListeners.get(id)?.size ?? 0) > 0,
    clearPendingData: (id: string) => pendingData.delete(id),
    clearReconnect,
    resetAttempts: (id: string) => reconnectAttempts.delete(id),

    flushReconnects() {
      for (const [id, pending] of [...reconnectTimers.entries()]) {
        window.clearTimeout(pending.timer);
        reconnectTimers.delete(id);
        reconnectAttempts.delete(id);
        pending.run();
      }
    },

    emitData(id: string, chunk: string) {
      const set = dataListeners.get(id);
      if (!set || set.size === 0) {
        const queued = pendingData.get(id) ?? [];
        queued.push(chunk);
        pendingData.set(id, queued);
        return;
      }
      emitTo(dataListeners, id, chunk);
    },

    emitExit(id: string, exitCode: number) {
      emitTo(exitListeners, id, exitCode);
    },

    setState(id: string, state: PtyConnectionState) {
      connectionStates.set(id, state);
      emitTo(stateListeners, id, state);
    },

    setRemoteSize(id: string, cols: number, rows: number) {
      const prev = remoteSizes.get(id);
      if (prev && prev.cols === cols && prev.rows === rows) return;
      const next = { cols, rows };
      remoteSizes.set(id, next);
      emitTo(resizeListeners, id, next);
    },

    scheduleReconnect(id: string, run: () => void) {
      clearReconnect(id);
      const attempt = (reconnectAttempts.get(id) ?? 0) + 1;
      reconnectAttempts.set(id, attempt);
      const delay = computePtyReconnectDelayMs(attempt - 1);
      connectionStates.set(id, { status: 'reconnecting', attempt });
      emitTo(stateListeners, id, { status: 'reconnecting', attempt });
      const timer = window.setTimeout(() => {
        reconnectTimers.delete(id);
        run();
      }, delay);
      reconnectTimers.set(id, { timer, run });
    },

    onData(id: string, callback: (data: string) => void): () => void {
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
          pendingData.delete(id);
          clearReconnect(id);
          onLastDataListenerRemoved(id);
        }
      };
    },

    onExit: (id: string, cb: (code: number) => void) => addListener(exitListeners, id, cb),

    onState(id: string, cb: (state: PtyConnectionState) => void): () => void {
      const unsub = addListener(stateListeners, id, cb);
      const current = connectionStates.get(id);
      if (current) {
        try {
          cb(current);
        } catch {
          // Isolate subscriber errors.
        }
      }
      return unsub;
    },

    onRemoteResize(id: string, cb: (size: PtyRemoteSize) => void): () => void {
      const unsub = addListener(resizeListeners, id, cb);
      const current = remoteSizes.get(id);
      if (current) {
        try {
          cb(current);
        } catch {
          // Isolate subscriber errors.
        }
      }
      return unsub;
    },
  };
}
