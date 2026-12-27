import { reportRemoteConnectionState } from '../mobile/remoteConnectionState';

const CHAT_ROOM_IDLE_TIMEOUT_MS = 45_000;

export interface ChatRoomSseOptions {
  endpoint: string;
  authHeader: Record<string, string>;
  workspaceId: string;
  abort: AbortController;
  onPayload: (payload: Record<string, unknown>, workspaceId: string) => void;
  onCleanup: () => void;
}

/**
 * Resilient SSE subscriber for non-multiplexed `/v1/chat-room/events` with:
 * - 45s idle watchdog so half-open mobile sockets after iOS lock abort cleanly.
 * - Immediate retry wake on `visibilitychange` (visible), `online`, and `pageshow`.
 */
export async function runChatRoomSseStream(opts: ChatRoomSseOptions): Promise<void> {
  const { endpoint, authHeader, workspaceId, abort, onPayload, onCleanup } = opts;
  let failures = 0;

  const waitRetry = () => {
    const delay = Math.min(30_000, 3_000 * 2 ** Math.min(failures, 4));
    failures += 1;
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onWake);
        }
        if (typeof window !== 'undefined') {
          window.removeEventListener('online', onWake);
          window.removeEventListener('pageshow', onWake);
        }
        abort.signal.removeEventListener('abort', done);
        resolve();
      };
      const onWake = () => {
        if (typeof document !== 'undefined' && document.hidden) return;
        failures = 0;
        done();
      };
      const timer = setTimeout(done, delay);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onWake);
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('online', onWake);
        window.addEventListener('pageshow', onWake);
      }
      abort.signal.addEventListener('abort', done, { once: true });
    });
  };

  try {
    while (!abort.signal.aborted) {
      const streamAbort = new AbortController();
      const forwardAbort = () => streamAbort.abort();
      abort.signal.addEventListener('abort', forwardAbort, { once: true });
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const armWatchdog = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => streamAbort.abort(), CHAT_ROOM_IDLE_TIMEOUT_MS);
      };

      try {
        armWatchdog();
        const res = await fetch(
          `${endpoint}/v1/chat-room/events?workspaceId=${encodeURIComponent(workspaceId)}`,
          {
            headers: { ...authHeader, Accept: 'text/event-stream' },
            signal: streamAbort.signal,
          },
        );
        if (!res.ok || !res.body) {
          if (res.status === 401) {
            reportRemoteConnectionState('chat-room-sse', 'auth-expired');
            return;
          }
          if (res.status === 403 || res.status === 404) return;
          reportRemoteConnectionState('chat-room-sse', 'reconnecting');
          await waitRetry();
          continue;
        }
        failures = 0;
        reportRemoteConnectionState('chat-room-sse', 'connected');
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!abort.signal.aborted) {
          armWatchdog();
          const { done, value } = await reader.read();
          if (done) break;
          armWatchdog();
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf('\n\n');
          while (idx !== -1) {
            const chunk = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            for (const line of chunk.split('\n')) {
              if (!line.startsWith('data:')) continue;
              try {
                onPayload(JSON.parse(line.slice(5).trim()) as Record<string, unknown>, workspaceId);
              } catch {
                // Ignore malformed SSE frames.
              }
            }
            idx = buffer.indexOf('\n\n');
          }
        }
      } catch {
        if (abort.signal.aborted) return;
        reportRemoteConnectionState('chat-room-sse', 'reconnecting');
        await waitRetry();
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
        abort.signal.removeEventListener('abort', forwardAbort);
      }
    }
  } finally {
    onCleanup();
  }
}
