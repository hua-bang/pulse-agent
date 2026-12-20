import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationRuntimeService } from '../../agent/conversation-runtime/conversation-service';
import { startDesktopControl } from './desktop-control';
import { registerRemoteChatRoomIpc } from './index';

const handlers = vi.hoisted(
  () => new Map<string, (e: unknown, payload: unknown) => Promise<unknown>>(),
);
const send = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: never) => handlers.set(name, handler) },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send } }] },
}));
vi.mock('../../../plugins/main', () => ({ publishAgentTraceEvent: vi.fn() }));
vi.mock('../client', () => ({
  resolveVpsChatTarget: async () => null,
  resolveRemoteWorkspaceTarget: () => null,
}));
const local = vi.hoisted(() => vi.fn(async () => ({ endpoint: 'http://localhost', token: 'test' })));
vi.mock('../local-host', () => ({
  getRunningLocalHostTarget: local,
}));
vi.mock('../config', () => ({ getRemoteWorkspaceConfig: () => null, resolveRemoteWorkspaceSenderName: () => undefined }));

const room = { workspaceId: 'w', conversationId: 'c' };
const scope = { kind: 'workspace', workspaceId: 'w' } as const;
const invoke = (name: string) =>
  handlers.get(`remote-vps:chatRoom${name}`)!(null, { ...room, message: 'hello' });
const fetchMock = vi.fn<typeof fetch>();
const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
const persist = vi.fn(async () => undefined);
let finish: () => void;
let service: ConversationRuntimeService;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
  requests.length = 0;
  fetchMock.mockImplementation(async (url, init) => {
    const path = String(url).split('/').pop()!;
    requests.push({ path, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, claimed: true, leaseEpoch: 17 });
  });
  registerRemoteChatRoomIpc('desktop');
  const wait = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const agent = {
    chat: async (_: string, text: (s: string) => void, tool: (t: unknown) => void) => {
      text('answer');
      tool({ name: 'read', toolCallId: 't', args: { path: 'README' } });
      await wait;
      return { response: 'answer' };
    },
  };
  service = new ConversationRuntimeService(
    () => agent as never,
    () => ({ create: vi.fn(), loadMessages: async () => [], persist }),
  );
});

afterEach(() => {
  finish();
  service.disposeAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('main process shared conversation', () => {
  it('mirrors a claimed turn without a mounted renderer and holds its lease until persistence', async () => {
    await invoke('Enqueue');
    const turn = service.chat(scope, 'c', 'hello');
    await invoke('Release');
    await vi.advanceTimersByTimeAsync(24_600);
    expect(requests.map((r) => r.path)).toEqual([
      'enqueue',
      'stream',
      'stream',
      'stream',
      'stream',
    ]);
    expect(requests[1].body).toMatchObject({
      ...room,
      clientId: 'desktop',
      leaseEpoch: 17,
      text: 'answer',
      toolName: 'read',
      tools: [{ name: 'read', args: { path: 'README' } }],
      contentBlocks: [
        { type: 'text', text: 'answer' },
        { type: 'tool', toolCallId: 't' },
      ],
    });
    finish();
    expect((await turn).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(requests).toHaveLength(6);
    expect(requests.at(-1)).toMatchObject({ path: 'release', body: { ...room, leaseEpoch: 17 } });
    expect(persist.mock.invocationCallOrder.at(-1)).toBeLessThan(
      fetchMock.mock.invocationCallOrder.at(-1)!,
    );
  });

  it('does not issue overlapping writes or release a stale lease', async () => {
    await invoke('Claim');
    let resolve!: (res: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const turn = service.chat(scope, 'c', 'hello');
    await vi.advanceTimersByTimeAsync(1200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolve(Response.json({}, { status: 409 }));
    await vi.advanceTimersByTimeAsync(22_000);
    finish();
    await turn;
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps direct local turns private and reports a failed enqueue', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    expect(await invoke('Enqueue')).toEqual({ ok: false });
    const turn = service.chat(scope, 'c', 'hello');
    await vi.advanceTimersByTimeAsync(9000);
    finish();
    await turn;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks all rooms to reconcile when an idle SSE feed reconnects', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(': connected\n\n'))
      .mockResolvedValueOnce(new Response(new ReadableStream()));
    await invoke('Subscribe');
    await vi.advanceTimersByTimeAsync(10);
    expect(send).toHaveBeenCalledWith(
      'remote-vps:chat-room-event',
      expect.objectContaining({
        workspaceId: 'w',
        reconnected: true,
      }),
    );
    await invoke('Unsubscribe');
  });
});

it('follows and controls a phone run through the LAN daemon while desktop execution stays local', async () => {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  fetchMock.mockImplementationOnce(async () => Response.json({
    active: { runId: 'phone', text: 'Hi', status: 'running', seq: 1, prompt: 'go', tools: [] },
  })).mockImplementationOnce(async () => new Response(stream.readable));
  const attached = await service.attachRemoteRun(scope, 'c', {});
  expect(attached?.snapshot.draft?.content).toBe('Hi');
  expect(await service.answerRemoteClarification(scope, 'c', 'q', 'yes', 'phone')).toBe(true);
  expect(requests.at(-1)?.body).toMatchObject({ workspaceId: 'w', sessionId: 'c', runId: 'phone', requestId: 'q' });
  fetchMock.mockImplementationOnce(async () => Response.json({ aborted: true }));
  expect(await service.abortRemoteRun(scope, 'c', 'phone')).toBe(true);
  expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe('http://localhost/v1/agent/abort');
  await writer.write(new TextEncoder().encode('id: 2\nevent: complete\ndata: {"ok":true,"stopped":true}\n\n'));
  expect(await attached?.done).toMatchObject({ stopped: true });
  expect(persist).not.toHaveBeenCalled();
});

it('returns the private submission only to the desktop claiming its own queued item', async () => {
  const item = { id: 'q', message: '📎', clientId: 'desktop' };
  const input = { message: '', attachments: [{ id: 'file', path: '/private/path' }] };
  fetchMock.mockResolvedValueOnce(Response.json({ queuedItem: item, snapshot: { queue: [item] } }));
  const result = await handlers.get('remote-vps:chatRoomEnqueue')!(null, { ...room, message: '', input });
  expect(result).toMatchObject({ queuedItem: item });
  expect(fetchMock.mock.calls[0][1]?.body).not.toContain('/private/path');
  fetchMock.mockResolvedValueOnce(Response.json({ claimed: true, nextItem: item, leaseEpoch: 17 }));
  expect(await invoke('Claim')).toMatchObject({ nextItem: { input } });
  await invoke('Release');
});

it('delivers fenced desktop commands on loopback and acknowledges only the live question', async () => {
  const host = { endpoint: 'http://127.0.0.1:9000', token: 'owner', workspaceId: 'w', remoteWorkspaceId: 'w' };
  local.mockResolvedValueOnce(host);
  const controls = {
    read: () => ({
      key: { storeId: 'w', sessionId: 'c' }, status: 'running' as const, streamingTools: [],
      messages: [], draft: { role: 'assistant' as const, content: 'text', timestamp: 1 },
      clarification: { id: 'q', question: 'Proceed?' }, sequence: 1, error: null, runId: null,
    }),
    answer: vi.fn(() => true),
    abort: vi.fn(() => true),
  };
  const commands = [
    { id: '1', kind: 'clarify', requestId: 'old', answer: 'no' },
    { id: '2', kind: 'clarify', requestId: 'q', answer: 'yes' },
    { id: '3', kind: 'abort' },
  ];
  fetchMock.mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push({ path: String(url), body });
    return Response.json({ ok: true, command: body.action === 'update' ? commands.shift() : undefined });
  });
  const stop = startDesktopControl(Promise.resolve(host), 'c', { clientId: 'client', leaseEpoch: 9 }, controls);
  await vi.advanceTimersByTimeAsync(1_600);
  await stop({ response: 'text', stopped: true });
  expect(controls.answer.mock.calls).toEqual([['q', 'yes']]);
  expect(controls.abort).toHaveBeenCalledTimes(1);
  expect(requests.filter(r => r.body.action === 'ack').map(r => r.body.accepted)).toEqual([false, true, true]);
  expect(requests.at(-1)?.body).toMatchObject({ action: 'finish', leaseEpoch: 9, stopped: true });
  expect(new Set(requests.map(r => r.body.runId)).size).toBe(1);
  const another = startDesktopControl(Promise.resolve(host), 'c', { clientId: 'client', leaseEpoch: 9 }, controls);
  await vi.advanceTimersByTimeAsync(500);
  await another();
  expect(requests).toHaveLength(7);
});
