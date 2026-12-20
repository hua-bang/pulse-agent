import { describe, expect, it, vi } from 'vitest';
import { conversationSnapshotFromVpsRun } from './conversation-client';
import { followVpsRun, type VpsActiveRun, VpsRunStartError } from './run-stream';

const frame = (id: number, event: string, data: unknown) => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** A stream that delivers `chunks`, then either ends or fails. */
function sse(chunks: string[], fail = false): Response {
  const encoder = new TextEncoder();
  const pending = [...chunks];
  // Pull-based, so a failure arrives only after every chunk was read.
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = pending.shift();
      if (next !== undefined) controller.enqueue(encoder.encode(next));
      else if (fail) controller.error(new Error('socket hang up'));
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

const start = {
  kind: 'start' as const,
  body: { workspaceId: 'ws', sessionId: 's1', runId: 'r1', message: 'hi' },
};

describe('followVpsRun', () => {
  it('resumes from the last event id after the stream drops', async () => {
    const calls: string[] = [];
    const responses = [
      sse([frame(1, 'started', {}), frame(2, 'text_delta', { delta: 'Hel' })], true),
      sse([frame(3, 'text_delta', { delta: 'lo' }), frame(4, 'complete', { ok: true, runId: 'r1', response: 'Hello' })]),
    ];
    const fetchImpl = (async (url: string) => {
      calls.push(String(url));
      return responses.shift()!;
    }) as unknown as typeof fetch;
    const text: string[] = [];
    const result = await followVpsRun({
      endpoint: 'http://vps',
      token: 't',
      start,
      fetchImpl,
      handlers: { onText: (delta) => text.push(delta) },
    });
    expect(result).toMatchObject({ ok: true, response: 'Hello', runId: 'r1' });
    expect(text.join('')).toBe('Hello');
    expect(calls).toEqual(['http://vps/v1/agent/chat', 'http://vps/v1/agent/runs/r1/events?after=2']);
  });

  it('re-sends the start when the first request never reached the daemon', async () => {
    const calls: string[] = [];
    let attempt = 0;
    const fetchImpl = (async (url: string) => {
      calls.push(String(url));
      attempt += 1;
      if (attempt === 1) throw new TypeError('fetch failed');
      return sse([frame(1, 'complete', { ok: true, runId: 'r1', response: '' })]);
    }) as unknown as typeof fetch;
    const result = await followVpsRun({ endpoint: 'http://vps', token: 't', start, fetchImpl });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(['http://vps/v1/agent/chat', 'http://vps/v1/agent/chat']);
  });

  it('emits only the unseen part of a snapshot', async () => {
    const responses = [
      sse([frame(1, 'text_delta', { delta: 'Hel' }), frame(2, 'tool_call', { toolCallId: 't1', name: 'bash', args: {} })], true),
      sse([
        frame(9, 'snapshot', {
          status: 'done',
          text: 'Hello',
          tools: [{ toolCallId: 't1', name: 'bash', status: 'succeeded', result: 'ok' }],
          complete: { ok: true, runId: 'r1', response: 'Hello' },
        }),
      ]),
    ];
    const fetchImpl = (async () => responses.shift()!) as unknown as typeof fetch;
    const text: string[] = [];
    const toolCalls: string[] = [];
    const toolResults: string[] = [];
    const result = await followVpsRun({
      endpoint: 'http://vps',
      token: 't',
      start: { kind: 'follow', runId: 'r1' },
      fetchImpl,
      handlers: {
        onText: (delta) => text.push(delta),
        onToolCall: (call) => toolCalls.push(call.toolCallId),
        onToolResult: (res) => toolResults.push(`${res.toolCallId}:${res.result}`),
      },
    });
    expect(text).toEqual(['Hel', 'lo']);
    expect(toolCalls).toEqual(['t1']);
    expect(toolResults).toEqual(['t1:ok']);
    expect(result.response).toBe('Hello');
  });

  it('continues an attached draft across a replay gap without repeating text or calls', async () => {
    const initial: VpsActiveRun = {
      runId: 'r1',
      seq: 2,
      prompt: 'hi',
      senderName: 'me',
      clientId: 'c',
      status: 'running',
      text: 'First',
      tools: [{ toolCallId: 'a', name: 'bash', status: 'running' }],
      contentBlocks: [{ type: 'text', text: 'First' }, { type: 'tool', toolId: 1, toolCallId: 'a' }],
    };
    const { snapshot, after } = conversationSnapshotFromVpsRun({ storeId: 'ws', sessionId: 's1' }, [], initial);
    expect(snapshot.draft?.contentBlocks).toEqual(initial.contentBlocks);
    const events: string[] = [];
    await followVpsRun({
      endpoint: 'http://vps',
      token: 't',
      start: { kind: 'follow', runId: 'r1', after, initial },
      fetchImpl: async () => sse([frame(9000, 'snapshot', {
        text: 'FirstNextDone',
        tools: [...initial.tools, { toolCallId: 'b', name: 'bash', status: 'succeeded' }],
        contentBlocks: [
          ...initial.contentBlocks!,
          { type: 'text', text: 'Next' },
          { type: 'tool', toolId: 2, toolCallId: 'b' },
          { type: 'text', text: 'Done' },
        ],
        complete: { ok: true },
      })]),
      handlers: {
        onText: delta => events.push(delta),
        onToolCall: call => events.push(call.toolCallId),
      },
    });
    expect(events).toEqual(['Next', 'b', 'Done']);
  });

  it('surfaces a refused start with the daemon code', async () => {
    const fetchImpl = (async () => new Response(
      JSON.stringify({ ok: false, code: 'agent_not_configured', message: 'not configured' }),
      { status: 503 },
    )) as unknown as typeof fetch;
    await expect(followVpsRun({ endpoint: 'http://vps', token: 't', start, fetchImpl }))
      .rejects.toMatchObject({ name: 'VpsRunStartError', code: 'agent_not_configured', status: 503 });
    expect(VpsRunStartError).toBeDefined();
  });

  it('stops following without error when the caller detaches', async () => {
    const controller = new AbortController();
    const fetchImpl = (async () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    }) as unknown as typeof fetch;
    const result = await followVpsRun({ endpoint: 'http://vps', token: 't', start, fetchImpl, signal: controller.signal });
    expect(result).toMatchObject({ ok: false, stopped: true, error: 'Detached' });
  });

  it('reconnects instead of immediately failing after a mobile sleep wall-clock jump past reconnectWindowMs', async () => {
    let now = 1_000;
    const origNow = Date.now;
    Date.now = () => now;
    try {
      let attempt = 0;
      const fetchImpl = (async () => {
        attempt += 1;
        if (attempt === 1) {
          // Simulate phone sleeping for 5 minutes (> reconnectWindowMs) before SSE throws.
          now += 300_000;
          throw new Error('network suspended');
        }
        return sse([
          frame(2, 'text_delta', { delta: 'recovered' }),
          frame(3, 'complete', { ok: true, runId: 'r1', response: 'recovered' }),
        ]);
      }) as unknown as typeof fetch;

      const result = await followVpsRun({
        endpoint: 'http://vps',
        token: 't',
        start: { kind: 'follow', runId: 'r1' },
        fetchImpl,
        reconnectWindowMs: 120_000,
      });
      expect(attempt).toBe(2);
      expect(result).toMatchObject({ ok: true, runId: 'r1', response: 'recovered' });
    } finally {
      Date.now = origNow;
    }
  });

  it('reconciles a clarification answered during a replay gap and preserves edit rejection codes', async () => {
    const onClarifyResolved = vi.fn();
    const result = await followVpsRun({
      endpoint: 'http://vps', token: 't', start,
      fetchImpl: async () => sse([
        frame(1, 'clarify_request', { id: 'q', question: 'Ready?' }),
        frame(9000, 'snapshot', { text: '', tools: [], pendingClarification: null }),
        frame(9001, 'complete', { ok: false, error: 'changed', code: 'CHAT_RECOVERY_REJECTED' }),
      ]),
      handlers: { onClarifyResolved },
    });
    expect(onClarifyResolved).toHaveBeenCalledWith('q');
    expect(result.code).toBe('CHAT_RECOVERY_REJECTED');
  });

  it('bounds repeated HTTP success with empty streams', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () => sse([]));
      const pending = followVpsRun({ endpoint: 'http://vps', token: 't', start, fetchImpl, reconnectWindowMs: 100 });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(await pending).toMatchObject({ code: 'vps_unreachable' });
    } finally {
      vi.useRealTimers();
    }
  });
});
