import { expect, it, vi } from 'vitest';
import { createWebRemoteVpsApi } from './chatRoomClient';

it('notifies subscribers when the room stream reconnects without any active rooms', async () => {
  const api = createWebRemoteVpsApi({
    endpoint: 'https://vps.test',
    token: 'test',
    role: 'admin',
    senderName: 'Owner',
    clientId: 'c1',
  });
  const second = new TransformStream<Uint8Array, Uint8Array>();
  const fetchRoom = vi.fn()
    .mockResolvedValueOnce(new Response(': connected\n\n'))
    .mockResolvedValueOnce(new Response(second.readable));
  vi.stubGlobal('fetch', fetchRoom);
  const listener = vi.fn();
  const unsubscribe = api.onChatRoomEvent?.(listener);
  try {
    await api.subscribeChatRoom?.('ws');
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    expect(fetchRoom).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws', reconnected: true }));
  } finally {
    unsubscribe?.();
    await api.unsubscribeChatRoom?.('ws');
    await second.writable.close();
    vi.unstubAllGlobals();
  }
});
