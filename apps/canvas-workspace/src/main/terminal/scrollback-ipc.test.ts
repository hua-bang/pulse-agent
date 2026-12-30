import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  on: vi.fn(),
  handle: vi.fn(),
  snapshot: vi.fn(),
  has: vi.fn(),
  write: vi.fn(),
  markInput: vi.fn(),
  markApproval: vi.fn(),
  record: vi.fn(),
  observe: vi.fn(),
  markExited: vi.fn(),
  remoteSubmit: vi.fn(),
  remoteAttach: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: { on: mocks.on, handle: mocks.handle } }));
vi.mock('./pty-manager', () => ({
  hasSession: mocks.has,
  writeToSession: mocks.write,
  registerPtyObserver: mocks.observe,
}));
vi.mock('../remote/pty-bridge', () => ({
  trySubmitRemoteWorkerInput: mocks.remoteSubmit,
  tryAttachRemoteWorkerPty: mocks.remoteAttach,
  tryGetRemotePtyScrollback: vi.fn(),
}));
vi.mock('@pulse-coder/canvas-agent-tools', async (original) => ({
  ...await original<typeof import('@pulse-coder/canvas-agent-tools')>(),
  sharedStructuredWorkerManager: {
    getSnapshot: mocks.snapshot,
    markTerminalInput: mocks.markInput,
    markTerminalApproval: mocks.markApproval,
    markTerminalExited: mocks.markExited,
    recordTerminalFollowUp: mocks.record,
    enablePersistence: vi.fn(),
    ensureHookWatcher: vi.fn(),
  },
}));

import { setupScrollbackIpc } from './scrollback-ipc';
import { appendScrollback, dropRawScrollback } from './session-output';

const id = 'worker:fixture';
const owner = { dispatchId: 'fixture', sessionId: 'chat', startedAt: 12, mode: 'terminal' };
const worker = { ...owner, interactive: true, agentType: 'codex', state: 'idle' };

describe('desktop Worker IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.snapshot.mockReturnValue(worker);
    mocks.has.mockReturnValue(true);
    mocks.write.mockReturnValue(true);
    mocks.remoteSubmit.mockResolvedValue(null);
    mocks.remoteAttach.mockResolvedValue(null);
    setupScrollbackIpc();
  });

  it('replays raw terminal output and detaches without touching the process', () => {
    const sender = Object.assign(new EventEmitter(), { id: 7, send: vi.fn(), isDestroyed: () => false });
    const detach = vi.fn();
    mocks.observe.mockReturnValue(detach);
    const attach = mocks.on.mock.calls.find(([name]) => name === 'pty:attachWorker')![1];
    const close = mocks.on.mock.calls.find(([name]) => name === 'pty:detachWorker')![1];
    appendScrollback(id, '\x1b[32mready');
    attach({ sender }, id);
    dropRawScrollback(id);
    expect(sender.send).toHaveBeenCalledWith('pty:workerData:' + id, '\x1b[32mready');
    const observer = mocks.observe.mock.calls[0][0];
    observer.onData({ id: 'wrong' }, 'other');
    expect(sender.send).toHaveBeenCalledTimes(1);
    observer.onData({ id }, 'next');
    expect(sender.send).toHaveBeenLastCalledWith('pty:workerData:' + id, 'next');
    close({ sender }, id);
    sender.emit('destroyed');
    expect(detach).toHaveBeenCalledTimes(1);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('rejects stale or missing PTYs and records only a successful host write', async () => {
    const submit = mocks.handle.mock.calls.find(([name]) => name === 'pty:submitWorker')![1];
    for (const change of [{ startedAt: 11 }, { sessionId: 'old' }, { mode: 'structured' }, { dispatchId: 'other' }]) {
      expect(await submit({}, id, 'check\r', { ...owner, ...change })).toBe('rejected');
    }
    mocks.has.mockReturnValueOnce(false);
    expect(await submit({}, id, 'check\r', owner)).toBe('rejected');
    expect(mocks.markExited).toHaveBeenCalledWith(id, null);
    expect(mocks.write).not.toHaveBeenCalled();
    mocks.write.mockReturnValueOnce(false);
    expect(await submit({}, id, 'check\r', owner)).toBe('rejected');
    expect(mocks.record).not.toHaveBeenCalled();
    expect(await submit({}, id, 'check\r', owner)).toBe('accepted');
    expect(mocks.write).toHaveBeenLastCalledWith(id, '\x1b[200~check\x1b[201~\r');
    expect(mocks.markInput).toHaveBeenCalledWith(id, 'check\r');
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(id, 'check\r');
  });

  it('handles approval submissions without framing, ownership flip, or fake user follow-up', async () => {
    const submit = mocks.handle.mock.calls.find(([name]) => name === 'pty:submitWorker')![1];
    expect(await submit({}, id, 'y\r', owner, 'approval')).toBe('accepted');
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith(id, 'y\r');
    expect(mocks.markApproval).toHaveBeenCalledExactlyOnceWith(id);
    expect(mocks.markInput).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('proxies submitWorker and attachWorker to remote/pty-bridge when session is not local', async () => {
    mocks.snapshot.mockReturnValue(null);
    mocks.has.mockReturnValue(false);
    mocks.remoteSubmit.mockResolvedValue('accepted');
    const submit = mocks.handle.mock.calls.find(([name]) => name === 'pty:submitWorker')![1];
    expect(await submit({}, id, 'y\r', owner, 'approval', 'ws-remote')).toBe('accepted');
    expect(mocks.remoteSubmit).toHaveBeenCalledWith('ws-remote', id, 'y\r', owner, 'approval');

    const sender = Object.assign(new EventEmitter(), { id: 9, send: vi.fn(), isDestroyed: () => false });
    const remoteStop = vi.fn();
    mocks.remoteAttach.mockImplementation(async (_ws, _id, cbs) => {
      cbs.onData('remote-chunk');
      return remoteStop;
    });
    const attach = mocks.on.mock.calls.find(([name]) => name === 'pty:attachWorker')![1];
    const close = mocks.on.mock.calls.find(([name]) => name === 'pty:detachWorker')![1];
    attach({ sender }, id, 'ws-remote');
    await vi.waitFor(() => {
      expect(mocks.remoteAttach).toHaveBeenCalledWith('ws-remote', id, expect.any(Object));
      expect(sender.send).toHaveBeenCalledWith('pty:workerData:' + id, 'remote-chunk');
    });
    close({ sender }, id, 'ws-remote');
    expect(remoteStop).toHaveBeenCalledTimes(1);
  });
});
