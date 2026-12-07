import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';

type ResumeWorkerFn = NonNullable<CanvasWorkspaceApi['pty']['resumeWorker']>;
type ResumeWorkerReq = Parameters<ResumeWorkerFn>[0];
type ResumeWorkerRes = Awaited<ReturnType<ResumeWorkerFn>>;

export async function resumeRemoteWorker(
  endpoint: string,
  token: string,
  req: ResumeWorkerReq,
): Promise<ResumeWorkerRes> {
  try {
    const res = await fetch(`${endpoint}/v1/pty/worker-resume`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(req),
    });
    const body = (await res.json().catch(() => ({}))) as ResumeWorkerRes;
    if (!res.ok) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
    return {
      ok: Boolean(body.ok),
      ptySessionId: body.ptySessionId,
      alive: body.alive,
      resumed: body.resumed,
      fallbackFresh: body.fallbackFresh,
      error: body.error,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
