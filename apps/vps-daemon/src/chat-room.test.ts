import { describe, expect, it } from 'vitest';
import { ChatRoomHub, sanitizeContentBlocks, sanitizeToolPreviews } from './chat-room.js';

describe('ChatRoomHub tool previews and concurrent turn serialization', () => {
  it('sanitizes and preserves full tool previews and contentBlocks on updateStream', () => {
    const hub = new ChatRoomHub();
    const first = hub.enqueue('ws-1', 'conv-1', {
      clientId: 'admin:mac-1',
      senderName: 'Mac',
      message: '再深度分析下',
    }, 100);
    expect(first.claimed).toBe(true);

    const tools = sanitizeToolPreviews([
      { id: 1, name: 'canvas_read_node', status: 'succeeded', args: { nodeId: 'node-1', nested: { drop: true } }, startedAt: 101, finishedAt: 105 },
      { id: 2, name: 'image_analyze', status: 'running', startedAt: 106 },
    ]);
    const contentBlocks = sanitizeContentBlocks([
      { type: 'thinking', text: '先检查仓库结构', startedAt: 100, finishedAt: 102 },
      { type: 'text', text: '这次重点看产品定位' },
      { type: 'tool', toolId: 2 },
    ]);
    const updated = hub.updateStream('ws-1', 'conv-1', {
      clientId: 'admin:mac-1',
      senderName: 'Mac',
      text: '这次重点看产品定位',
      toolName: 'image_analyze',
      tools,
      contentBlocks,
      leaseEpoch: first.leaseEpoch,
    }, 110);

    expect(updated.stale).toBeUndefined();
    expect(updated.snapshot.activeTurn?.tools).toEqual([
      { id: 1, name: 'canvas_read_node', status: 'succeeded', args: { nodeId: 'node-1' }, startedAt: 101, finishedAt: 105 },
      { id: 2, name: 'image_analyze', status: 'running', startedAt: 106 },
    ]);
    expect(updated.snapshot.activeTurn?.contentBlocks).toEqual([
      { type: 'thinking', text: '先检查仓库结构', startedAt: 100, finishedAt: 102 },
      { type: 'text', text: '这次重点看产品定位' },
      { type: 'tool', toolId: 2 },
    ]);
  });

  it('queues concurrent senders in FIFO order and detects external leases for other clients', () => {
    const hub = new ChatRoomHub();
    const first = hub.enqueue('ws-1', 'conv-1', {
      clientId: 'admin:mac-1',
      senderName: 'Mac',
      message: 'turn 1',
    }, 100);
    expect(first.claimed).toBe(true);
    expect(hub.hasExternalLease('ws-1', 'conv-1', 'admin:mac-1', 105)).toBe(false);
    expect(hub.hasExternalLease('ws-1', 'conv-1', 'share:web-2', 105)).toBe(true);

    const second = hub.enqueue('ws-1', 'conv-1', {
      clientId: 'share:web-2',
      senderName: 'Web',
      message: 'turn 2',
    }, 105);
    expect(second.claimed).toBe(false);
    expect(second.queuedItem?.message).toBe('turn 2');
    expect(second.snapshot.queue).toHaveLength(1);

    const third = hub.enqueue('ws-1', 'conv-1', {
      clientId: 'admin:mac-1',
      senderName: 'Mac',
      message: 'turn 3',
    }, 106);
    expect(third.claimed).toBe(false);
    expect(third.snapshot.queue.map((q) => q.message)).toEqual(['turn 2', 'turn 3']);

    const released = hub.release('ws-1', 'conv-1', 'admin:mac-1', first.leaseEpoch, 120);
    expect(released.stale).toBeUndefined();
    expect(released.snapshot.turnEnded).toBe(true);
    expect(released.snapshot.activeTurn).toBeNull();
    expect(hub.hasExternalLease('ws-1', 'conv-1', 'share:web-2', 120)).toBe(false);

    const claimedSecond = hub.claim('ws-1', 'conv-1', {
      clientId: 'share:web-2',
      senderName: 'Web',
      popNext: true,
    }, 125);
    expect(claimedSecond.claimed).toBe(true);
    expect(claimedSecond.nextItem?.message).toBe('turn 2');
    expect(claimedSecond.snapshot.queue.map((q) => q.message)).toEqual(['turn 3']);
  });
});
