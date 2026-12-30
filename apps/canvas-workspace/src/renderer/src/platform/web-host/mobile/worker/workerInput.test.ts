import { afterEach, describe, expect, it, vi } from 'vitest';
import { submitWorkerInput } from './workerInput';

const worker = { dispatchId: 'a', sessionId: 'chat', startedAt: 10, mode: 'terminal' } as const;
const session = {
  endpoint: 'https://example.invalid',
  token: '',
  role: 'collaborator',
  senderName: 'Test',
  clientId: 'fixture',
} as const;

describe('H5 Worker input delivery', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('does not write for a viewer or editor', async () => {
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    for (const role of ['viewer', 'editor'] as const) {
      expect(await submitWorkerInput({ ...session, role }, 'worker:a', 'text', worker)).toBe(
        'rejected',
      );
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('sends one frame and only reports host acceptance', async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', request);
    expect(await submitWorkerInput(session, 'worker:a', 'check\r', worker)).toBe('accepted');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      'https://example.invalid/v1/pty/worker%3Aa/write',
      expect.objectContaining({ body: JSON.stringify({ data: 'check\r', worker }) }),
    );
  });

  it('forwards optional kind field when specified', async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', request);
    expect(await submitWorkerInput(session, 'worker:a', 'y\r', worker, 'approval')).toBe(
      'accepted',
    );
    expect(request).toHaveBeenCalledWith(
      'https://example.invalid/v1/pty/worker%3Aa/write',
      expect.objectContaining({
        body: JSON.stringify({ data: 'y\r', worker, kind: 'approval' }),
      }),
    );
  });

  it('never retries an ambiguous transport failure or a refused write', async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error('disconnected'))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 502 }));
    vi.stubGlobal('fetch', request);
    for (const result of ['unknown', 'rejected', 'unknown']) {
      expect(await submitWorkerInput(session, 'worker:a', 'text', worker)).toBe(result);
    }
    expect(request).toHaveBeenCalledTimes(3);
  });
});
