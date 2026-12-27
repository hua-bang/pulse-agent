import { decodeStructuredWorkerSnapshot } from '@pulse-coder/canvas-agent-tools/worker-dispatch';

export function formatReplayScrollback(raw: string | undefined): string {
  if (!raw) return '';
  const decoded = decodeStructuredWorkerSnapshot(raw);
  return decoded ? decoded.logLines.join('\r\n') : raw;
}

export interface WebPtySseStreamOptions {
  url: string;
  token: string;
  signal: AbortSignal;
  onOpen?: () => void;
  onData: (data: string, offset?: number) => void;
  onResize?: (cols: number, rows: number) => void;
  onExit: (exitCode: number) => void;
  onError?: (status: number, message: string) => void;
  onComplete: (sawExit: boolean, fatal?: boolean) => void;
}

export function computePtyReconnectDelayMs(attempt: number): number {
  const clamped = Math.max(0, Math.min(4, attempt));
  return Math.min(10_000, 1000 * 2 ** clamped);
}

/**
 * Read a daemon `/v1/pty/:id/stream` SSE response, parse `data`/`resize`/`exit`
 * events, distinguish 404 / 401 / 403 / 5xx errors, and notify `onComplete`.
 */
export async function runWebPtySseStream({
  url,
  token,
  signal,
  onOpen,
  onData,
  onResize,
  onExit,
  onError,
  onComplete,
}: WebPtySseStreamOptions): Promise<void> {
  let sawExit = false;
  let fatal = false;
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'text/event-stream',
      },
      signal,
    });
    if (!res.ok || !res.body) {
      if (res.status === 404) {
        sawExit = true;
        fatal = true;
        onError?.(404, 'PTY session not found');
        onExit(-1);
      } else if (res.status === 401 || res.status === 403) {
        fatal = true;
        onError?.(res.status, res.status === 401 ? 'Unauthorized' : 'Forbidden');
      } else {
        onError?.(res.status, `Stream error (HTTP ${res.status})`);
      }
      return;
    }
    onOpen?.();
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
                cols?: number;
                rows?: number;
              };
              if (eventName === 'data' && typeof parsed.data === 'string') {
                onData(parsed.data, parsed.offset);
              } else if (
                eventName === 'resize' &&
                typeof parsed.cols === 'number' &&
                typeof parsed.rows === 'number'
              ) {
                onResize?.(parsed.cols, parsed.rows);
              } else if (eventName === 'exit') {
                sawExit = true;
                onExit(typeof parsed.exitCode === 'number' ? parsed.exitCode : 0);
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
  } catch (err) {
    if (!signal.aborted) {
      onError?.(0, err instanceof Error ? err.message : 'Network error');
    }
  } finally {
    onComplete(sawExit, fatal);
  }
}

export function createWebPtyQueryHelpers(
  endpoint: string,
  token: string,
  snapshots: Map<string, string>,
) {
  const headers = { Authorization: `Bearer ${token}` };
  return {
    getCwd: async (id: string) => {
      try {
        const res = await fetch(`${endpoint}/v1/pty/${encodeURIComponent(id)}/cwd`, { headers });
        if (!res.ok) return { ok: false, cwd: null };
        const body = (await res.json()) as { ok?: boolean; cwd?: string | null };
        return { ok: Boolean(body.ok), cwd: body.cwd ?? null };
      } catch {
        return { ok: false, cwd: null };
      }
    },
    getScrollback: async (id: string, maxChars?: number) => {
      try {
        const q = typeof maxChars === 'number' ? `?maxChars=${maxChars}` : '';
        const res = await fetch(`${endpoint}/v1/pty/${encodeURIComponent(id)}/scrollback${q}`, {
          headers,
        });
        if (!res.ok) {
          const cached = snapshots.get(id);
          return cached !== undefined
            ? { ok: true, text: cached }
            : { ok: false, error: `HTTP ${res.status}` };
        }
        const body = (await res.json()) as { ok?: boolean; text?: string; error?: string };
        return { ok: Boolean(body.ok), text: body.text, error: body.error };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    checkCommand: async (command: string) => {
      try {
        const res = await fetch(
          `${endpoint}/v1/runtime/check-command?command=${encodeURIComponent(command)}`,
          { headers },
        );
        if (!res.ok) return { ok: false, available: false };
        const body = (await res.json()) as { ok?: boolean; available?: boolean; path?: string };
        return { ok: Boolean(body.ok), available: Boolean(body.available), path: body.path };
      } catch {
        return { ok: false, available: false };
      }
    },
  };
}

export function replayPtyScrollback(
  getScrollback: (id: string) => Promise<{ ok: boolean; text?: string }>,
  id: string,
  isActive: () => boolean,
  deliver: (chunk: string) => void,
): void {
  void getScrollback(id).then((res) => {
    const text = res.ok ? formatReplayScrollback(res.text) : '';
    if (isActive() && text) {
      try {
        deliver(text);
      } catch {
        // Isolate subscriber errors.
      }
    }
  });
}

