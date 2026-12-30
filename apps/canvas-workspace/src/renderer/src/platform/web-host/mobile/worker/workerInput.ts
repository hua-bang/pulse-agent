import type { WebWorkerPty, WorkerInputIdentity } from '../../../../shared/workerTerminalEvents';
import type { WebHostAuthSession } from '../../types';

export async function submitWorkerInput(
  session: WebHostAuthSession,
  id: string,
  data: string,
  worker: WorkerInputIdentity,
  kind?: 'followup' | 'approval',
): ReturnType<WebWorkerPty['submitWorkerInput']> {
  if (session.role !== 'admin' && session.role !== 'collaborator') return 'rejected';
  try {
    // A single POST cannot interleave text and Enter with a second local write.
    // The daemon confirms receipt only. Never retry an ambiguous write.
    const res = await fetch(`${session.endpoint}/v1/pty/${encodeURIComponent(id)}/write`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(kind ? { data, worker, kind } : { data, worker }),
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 403 || res.status === 404 || res.status === 409) return 'rejected';
    if (!res.ok) return 'unknown';
    const result: { ok?: boolean } = await res.json();
    return result.ok === true ? 'accepted' : 'unknown';
  } catch {
    return 'unknown';
  }
}
