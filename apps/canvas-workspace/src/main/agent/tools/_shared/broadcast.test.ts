import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

import { broadcastUpdate, broadcastVisualStream, setBroadcastPort } from './broadcast';

describe('broadcast port injection', () => {
  afterEach(() => {
    setBroadcastPort(null);
  });

  it('routes canvas updates and visual streams to the injected BroadcastPort', () => {
    const updates: Array<{ workspaceId: string; nodeIds: string[] }> = [];
    const visuals: Array<{ workspaceId: string; toolCallId: string; content: string; done?: boolean }> = [];

    setBroadcastPort({
      broadcastUpdate(workspaceId, nodeIds) {
        updates.push({ workspaceId, nodeIds });
      },
      broadcastVisualStream(payload) {
        visuals.push(payload);
      },
    });

    broadcastUpdate('ws-1', ['node-a', 'node-b']);
    broadcastVisualStream({
      workspaceId: 'ws-1',
      toolCallId: 'tc-1',
      content: '<div>chart</div>',
      done: true,
    });

    expect(updates).toEqual([{ workspaceId: 'ws-1', nodeIds: ['node-a', 'node-b'] }]);
    expect(visuals).toEqual([
      { workspaceId: 'ws-1', toolCallId: 'tc-1', content: '<div>chart</div>', done: true },
    ]);
  });
});
