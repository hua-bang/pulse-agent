import { afterEach, describe, expect, it, vi } from 'vitest';
import { subscribeRemoteChanges } from './remote';

describe('subscribeRemoteChanges', () => {
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    (globalThis as { document?: unknown }).document = originalDocument;
    (globalThis as { window?: unknown }).window = originalWindow;
    vi.restoreAllMocks();
  });

  it('attaches HTTP status to /v1/events errors and wakes pending backoff immediately on online/visibilitychange', async () => {
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const fakeDoc = {
      hidden: false,
      addEventListener: (type: string, cb: () => void) => {
        const set = docListeners.get(type) ?? new Set();
        set.add(cb);
        docListeners.set(type, set);
      },
      removeEventListener: (type: string, cb: () => void) => {
        docListeners.get(type)?.delete(cb);
      },
    };
    const fakeWin = {
      addEventListener: (type: string, cb: () => void) => {
        const set = winListeners.get(type) ?? new Set();
        set.add(cb);
        winListeners.set(type, set);
      },
      removeEventListener: (type: string, cb: () => void) => {
        winListeners.get(type)?.delete(cb);
      },
    };
    (globalThis as { document?: unknown }).document = fakeDoc;
    (globalThis as { window?: unknown }).window = fakeWin;

    let attempts = 0;
    const errors: Array<Error & { status?: number }> = [];
    const connected: number[] = [];

    const fetchImpl = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response('Unauthorized', { status: 401 });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"domain":"canvas","scopeId":"ws-1","cursor":"c2"}\n\n',
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const changes: string[] = [];
    const stop = subscribeRemoteChanges(
      {
        endpoint: 'https://vps.example.test',
        token: 'tok-1',
        fetch: fetchImpl as unknown as typeof fetch,
        reconnectDelayMs: 60_000,
        onConnect: () => connected.push(attempts),
      },
      (change) => {
        if (change.cursor) changes.push(change.cursor);
      },
      (err) => {
        errors.push(err as Error & { status?: number });
      },
    );

    await vi.waitFor(() => {
      expect(errors).toHaveLength(1);
    });
    expect(errors[0]?.status).toBe(401);
    expect(attempts).toBe(1);

    // Triggering `online` while visible must cancel the 60s timer and reconnect immediately.
    for (const cb of winListeners.get('online') ?? []) cb();

    await vi.waitFor(() => {
      expect(connected).toEqual([2]);
      expect(changes).toEqual(['c2']);
    });

    stop();
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);
    expect(winListeners.get('online')?.size ?? 0).toBe(0);
  });
});
