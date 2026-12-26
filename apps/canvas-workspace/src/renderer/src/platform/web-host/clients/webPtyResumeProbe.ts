const PROBE_TIMEOUT_MS = 2500;

/**
 * Probe open PTY WebSockets when the mobile browser resumes from background
 * (`visibilitychange`) or regains network (`online`). Half-open zombie sockets
 * that fail to answer `{ type: 'ping' }` within `PROBE_TIMEOUT_MS` are closed
 * so `webPtyClient` reconnects cleanly.
 */
export function bindWebPtyResumeProbe(
  sockets: Map<string, WebSocket>,
  onReconnect: (id: string) => void,
): { markAlive: (id: string) => void; clear: (id: string) => void } {
  const probeTimers = new Map<string, number>();

  const clear = (id: string) => {
    const timer = probeTimers.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      probeTimers.delete(id);
    }
  };

  const probeAll = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    for (const [id, ws] of [...sockets.entries()]) {
      if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
        onReconnect(id);
        continue;
      }
      if (ws.readyState !== WebSocket.OPEN || probeTimers.has(id)) continue;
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
  }

  return { markAlive: clear, clear };
}
