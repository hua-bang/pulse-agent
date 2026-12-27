const PROBE_TIMEOUT_MS = 2500;

/**
 * Probe open PTY WebSockets when the mobile browser resumes from background
 * (`visibilitychange`) or regains network (`online`).
 *
 * Only enforces the 2.5s `pong` kill timer on sessions whose daemon has proven
 * application-level ping/resize support (`markPongSupported`), so connecting
 * a new Web frontend to an older un-restarted `vps-daemon` never falsely drops
 * healthy WebSockets on tab/app switches.
 */
export function bindWebPtyResumeProbe(
  sockets: Map<string, WebSocket>,
  onReconnect: (id: string) => void,
  onWake?: () => void,
): {
  markAlive: (id: string) => void;
  markPongSupported: (id: string) => void;
  clear: (id: string) => void;
} {
  const probeTimers = new Map<string, number>();
  const pongSupported = new Set<string>();

  const cancelTimer = (id: string) => {
    const timer = probeTimers.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      probeTimers.delete(id);
    }
  };

  const clear = (id: string) => {
    cancelTimer(id);
    pongSupported.delete(id);
  };

  const probeAll = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    onWake?.();
    for (const [id, ws] of [...sockets.entries()]) {
      if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
        onReconnect(id);
        continue;
      }
      if (ws.readyState !== WebSocket.OPEN || probeTimers.has(id)) continue;
      if (!pongSupported.has(id)) continue;
      try {
        ws.send(JSON.stringify({ type: 'ping' }));
      } catch {
        onReconnect(id);
        continue;
      }
      const timer = window.setTimeout(() => {
        probeTimers.delete(id);
        if (sockets.get(id) === ws) {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          onReconnect(id);
        }
      }, PROBE_TIMEOUT_MS);
      probeTimers.set(id, timer);
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', probeAll);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', probeAll);
    window.addEventListener('pageshow', probeAll);
  }

  return {
    markAlive: cancelTimer,
    markPongSupported: (id: string) => {
      pongSupported.add(id);
      cancelTimer(id);
    },
    clear,
  };
}
