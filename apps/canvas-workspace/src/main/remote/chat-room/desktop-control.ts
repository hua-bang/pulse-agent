import { randomUUID } from 'node:crypto';
import type { ConversationSnapshot } from '../../../shared/conversation-runtime';
import type { ResolvedRemoteTarget } from '../client';

export interface DesktopControl {
  read: () => ConversationSnapshot | null;
  abort: () => boolean;
  answer: (id: string, answer: string) => boolean;
}

export interface DesktopOutcome {
  response: string;
  stopped?: boolean;
  error?: string;
}

interface Command {
  id: string;
  kind: 'abort' | 'clarify';
  requestId?: string;
  answer?: string;
}

/** A forwarded VPS port can also be loopback. Only trust our own LAN daemon. */
async function localOwner(target: Promise<ResolvedRemoteTarget | null>) {
  const room = await target;
  if (!room?.endpoint.startsWith('http://127.0.0.1:')) return null;
  const { getRunningLocalHostTarget } = await import('../local-host');
  const local = await getRunningLocalHostTarget();
  return local?.endpoint === room.endpoint && local.token === room.token ? room : null;
}

/**
 * Desktop-only turns retain their engine and persistence. The local daemon
 * exposes a private snapshot to its admin and hands back commands in the
 * update response. Never put approvals or answers on the public room feed.
 */
export function startDesktopControl(
  target: Promise<ResolvedRemoteTarget | null>,
  sessionId: string,
  lease: { clientId: string; leaseEpoch: number },
  controls: DesktopControl,
) {
  const owner = localOwner(target).catch(() => null);
  const runId = `desktop-${randomUUID()}`;
  let sequence = -1;
  let closed = false;
  let sending: Promise<void> | undefined;

  async function post(host: ResolvedRemoteTarget, action: string, fields: Record<string, unknown>) {
    const response = await fetch(`${host.endpoint}/v1/agent/desktop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${host.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...lease, workspaceId: host.remoteWorkspaceId, sessionId, runId, action, ...fields }),
      signal: AbortSignal.timeout(3_000),
      redirect: 'error',
    });
    if (!response.ok) {
      if (action === 'update' && [403, 404, 409].includes(response.status)) clearInterval(timer);
      return null;
    }
    return await response.json() as { ok: boolean; command?: Command };
  }

  async function update() {
    const host = await owner;
    if (!host || closed) return;
    const snapshot = controls.read();
    if (!snapshot?.draft) return;
    const result = await post(host, 'update', sequence === snapshot.sequence ? {} : {
      text: snapshot.draft.content,
      tools: snapshot.streamingTools,
      contentBlocks: snapshot.draft.contentBlocks ?? [],
      pendingClarification: snapshot.clarification,
    });
    if (!result?.ok) return;
    sequence = snapshot.sequence;
    const command = result.command;
    if (!command || closed) return;
    const current = controls.read();
    const accepted = Boolean(current?.draft && (
      command.kind === 'abort' ? controls.abort()
        : command.kind === 'clarify' && command.requestId && command.requestId === current.clarification?.id
          && typeof command.answer === 'string' && controls.answer(command.requestId, command.answer)
    ));
    await post(host, 'ack', { commandId: command.id, accepted });
  }

  const timer = setInterval(() => {
    if (sending || closed) return;
    sending = update().catch(() => undefined).finally(() => { sending = undefined; });
  }, 500);
  timer.unref();
  void owner.then(host => { if (!host) clearInterval(timer); });

  return async (outcome?: DesktopOutcome) => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    await sending;
    const host = await owner;
    if (host && sequence >= 0) {
      await post(host, 'finish', {
        text: outcome?.response || undefined,
        stopped: outcome?.stopped,
        error: outcome?.error,
        pendingClarification: null,
      }).catch(() => undefined);
    }
  };
}
