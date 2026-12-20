import type { AgentChatContentBlock, AgentChatToolCall } from '../../../shared/agent-chat';
import type { RemoteVpsChatRoomToolPreview } from '../../../shared/api/remote-vps';
import { startDesktopControl, type DesktopControl, type DesktopOutcome } from './desktop-control';
import type { ResolvedRemoteTarget } from '../client';

export async function resolveChatRoomTarget(
  workspaceId: string,
): Promise<ResolvedRemoteTarget | null> {
  const [{ resolveRemoteWorkspaceTarget }, { getRunningLocalHostTarget }] = await Promise.all([
    import('../client'),
    import('../local-host'),
  ]);
  const configured = await resolveRemoteWorkspaceTarget(workspaceId, 'storage');
  if (configured) return configured;
  const local = await getRunningLocalHostTarget();
  if (!local) return null;
  return { workspaceId, endpoint: local.endpoint, token: local.token, remoteWorkspaceId: workspaceId };
}

type RoomPost = (
  path: 'stream' | 'release',
  payload: Record<string, unknown>,
) => Promise<number | undefined>;

interface LeaseIdentity {
  clientId: string;
  leaseEpoch: number;
}

const pending = new Map<string, { post: RoomPost; identity: LeaseIdentity }>();
const key = (workspaceId: string, conversationId: string) =>
  `${workspaceId}\u0000${conversationId}`;

// Only claimed turns have a lease. Keep background and unshared turns private.
export function rememberRoomLease(
  workspaceId: string,
  conversationId: string,
  post: RoomPost,
  identity: LeaseIdentity,
): void {
  pending.set(key(workspaceId, conversationId), { post, identity });
}

export function takeRoomLease(workspaceId: string, conversationId: string): RoomPost | undefined {
  const id = key(workspaceId, conversationId);
  const post = pending.get(id);
  pending.delete(id);
  return post?.post;
}

export async function streamPendingLease(
  workspaceId: string,
  conversationId: string,
  preview: Record<string, unknown>,
): Promise<number | undefined> {
  const id = key(workspaceId, conversationId);
  const post = pending.get(id);
  if (!post) return undefined;
  const status = await post.post('stream', preview);
  if (status === 409 && pending.get(id) === post) pending.delete(id);
  return status;
}

/** Transfer the lease to the running turn. The window may now switch sessions or close. */
export function startLocalRoomTurn(
  workspaceId: string,
  conversationId: string,
  controls: DesktopControl,
): ((outcome?: DesktopOutcome) => Promise<void>) | undefined {
  const lease = pending.get(key(workspaceId, conversationId));
  if (!lease) return undefined;
  pending.delete(key(workspaceId, conversationId));
  const { post, identity } = lease;
  const { read } = controls;
  const finish = startDesktopControl(
    resolveChatRoomTarget(workspaceId), conversationId, identity, controls,
  );
  let lastSequence = -1;
  let lastSentAt = 0;
  let retryAfter = 0;
  let stale = false;
  let sending: Promise<void> | undefined;

  // Serialize previews so slow requests cannot roll back newer text or overtake release.
  const push = async () => {
    const snapshot = read();
    const sequence = snapshot?.sequence ?? 0;
    if (sequence === lastSequence && Date.now() - lastSentAt < 8_000) return;
    const status = await post('stream', {
      text: snapshot?.draft?.content.slice(-4000) ?? '',
      toolName: findRunningToolName(snapshot?.streamingTools),
      tools: toToolPreviews(snapshot?.streamingTools),
      contentBlocks: toContentBlockPreviews(snapshot?.draft?.contentBlocks),
    });
    if (status === 409) {
      stale = true;
      clearInterval(timer);
      void finish();
    }
    if (status && status < 400) {
      lastSequence = sequence;
      lastSentAt = Date.now();
    } else {
      retryAfter = Date.now() + 1_000;
    }
  };
  const timer = setInterval(() => {
    if (sending || Date.now() < retryAfter) return;
    sending = push()
      .catch(() => {
        retryAfter = Date.now() + 1_000;
      })
      .finally(() => {
        sending = undefined;
      });
  }, 150);
  timer.unref();
  return async outcome => {
    clearInterval(timer);
    await Promise.all([sending, finish(outcome)]);
    if (!stale) await post('release', {}).catch(() => undefined);
  };
}

function findRunningToolName(tools?: readonly AgentChatToolCall[]): string | undefined {
  if (!tools || tools.length === 0) return undefined;
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    if (tools[i].status === 'running' && tools[i].name) return tools[i].name;
  }
  return undefined;
}

function toToolPreviews(
  tools?: readonly AgentChatToolCall[],
): RemoteVpsChatRoomToolPreview[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.slice(-40).map((tc) => {
    let args: Record<string, unknown> | undefined;
    if (tc.args && typeof tc.args === 'object') {
      const compact: Record<string, unknown> = {};
      let n = 0;
      for (const [k, v] of Object.entries(tc.args)) {
        if (n >= 6) break;
        if (typeof v === 'string') {
          compact[k] = v.length > 180 ? `${v.slice(0, 180)}…` : v;
          n += 1;
        } else if (typeof v === 'number' || typeof v === 'boolean') {
          compact[k] = v;
          n += 1;
        }
      }
      if (n > 0) args = compact;
    }
    const compactResult =
      (tc.name === 'worker_dispatch' || tc.name === 'delegate_to_workspace') &&
      typeof tc.result === 'string' &&
      tc.result.trim()
        ? tc.result.slice(0, 800)
        : undefined;
    return {
      id: tc.id,
      ...(tc.toolCallId ? { toolCallId: tc.toolCallId } : {}),
      name: tc.name,
      status:
        tc.status === 'running' ? 'running' : tc.status === 'succeeded' ? 'succeeded' : 'failed',
      ...(args ? { args } : {}),
      ...(compactResult ? { result: compactResult } : {}),
      ...(tc.startedAt !== undefined ? { startedAt: tc.startedAt } : {}),
      ...(tc.finishedAt !== undefined ? { finishedAt: tc.finishedAt } : {}),
    };
  });
}

function toContentBlockPreviews(
  blocks?: readonly AgentChatContentBlock[],
): AgentChatContentBlock[] | undefined {
  if (!blocks || blocks.length === 0) return undefined;
  return blocks.slice(-60).map((block) => {
    if (block.type === 'text') return { type: 'text', text: block.text.slice(-4000) };
    if (block.type === 'thinking') {
      return {
        type: 'thinking',
        text: block.text.slice(-4000),
        ...(block.startedAt !== undefined ? { startedAt: block.startedAt } : {}),
        ...(block.finishedAt !== undefined ? { finishedAt: block.finishedAt } : {}),
      };
    }
    return {
      type: 'tool',
      toolId: block.toolId,
      ...(block.toolCallId ? { toolCallId: block.toolCallId } : {}),
    };
  });
}
