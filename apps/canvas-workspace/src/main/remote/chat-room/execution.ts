import type { AgentRequestContext, ChatImageAttachment } from '../../../shared/agent-chat';
import { parseFirstRoleMention } from '../../../shared/agent-roles';
import type { ConversationSendInput } from '../../../shared/conversation-runtime';
import type { ResolvedRemoteTarget } from '../client';

export interface VpsFollowerDeps {
  /** Re-resolved per turn and per reconnect: an SSH tunnel can move. */
  resolveTarget: () => Promise<ResolvedRemoteTarget | null>;
  fetchImpl?: typeof fetch;
}

export interface VpsRunnerDeps extends VpsFollowerDeps {
  clientId: string;
  senderName: () => string | undefined;
}

/** The LAN daemon has no access to desktop-only tools or the selected role driver. */
function requiresDesktop(
  context?: AgentRequestContext,
  attachments?: readonly ChatImageAttachment[],
  message?: string,
): boolean {
  return Boolean(
    context?.executionMode === 'ask' ||
      attachments?.length ||
      context?.mcpAppContext ||
      context?.mcpAppMentions?.length ||
      context?.plugins?.length ||
      context?.tabs?.length ||
      context?.domSelections?.length ||
      context?.skills?.length ||
      context?.scheduledTasks?.length ||
      context?.tags?.length ||
      context?.canvases?.length ||
      (message && (message.startsWith('[Worker Event]') || parseFirstRoleMention(message))),
  );
}

/** Re-evaluate automatic LAN execution on every turn. An explicit VPS binding takes precedence. */
export async function resolveVpsRunnerDeps(
  workspaceId: string,
  fetchImpl: typeof fetch = fetch,
  requestContext?: AgentRequestContext,
  attachments?: readonly ChatImageAttachment[],
  message?: string,
): Promise<VpsRunnerDeps | null> {
  const [{ resolveVpsChatTarget }, config] = await Promise.all([
    import('../client'),
    import('../config'),
  ]);
  const allowLan = !requiresDesktop(requestContext, attachments, message);
  const binding = config.getRemoteWorkspaceConfig(workspaceId);
  const explicit = binding && config.isVpsChatRuntimeEnabled(binding);
  const target = await resolveVpsChatTarget(workspaceId, allowLan, binding);
  if (!target) {
    if (explicit) throw new Error('The configured conversation host is unavailable.');
    return null;
  }
  if (!explicit) {
    try {
      const res = await fetchImpl(
        `${target.endpoint}/v1/agent/status?workspaceId=${encodeURIComponent(target.remoteWorkspaceId)}`,
        {
          headers: { Authorization: `Bearer ${target.token}` },
          signal: AbortSignal.timeout(1_500),
        },
      );
      if (!res.ok || (await res.json())?.configured !== true) return null;
    } catch {
      return null;
    }
  }
  return {
    // A LAN run must never move to a newly configured external host during a reconnect.
    resolveTarget: explicit ? () => resolveVpsChatTarget(workspaceId, false) : async () => target,
    clientId: config.REMOTE_PROCESS_CLIENT_ID,
    senderName: () => config.resolveRemoteWorkspaceSenderName(workspaceId),
    fetchImpl,
  };
}

// Keep a reservation and its send on the same execution host, including offline/local decisions.
// A claimed queue item is always local and can outlive the initial reservation.
const reservations = new Map<string, { runner: VpsRunnerDeps | null; expiry: NodeJS.Timeout }>();

function reservationId(workspaceId: string, input: ConversationSendInput): string | undefined {
  const runId = input.trace?.runId;
  const sessionId = input.requestContext?.expectedConversationSessionId;
  if (!runId || !sessionId) return undefined;
  return JSON.stringify([
    workspaceId,
    sessionId,
    runId,
    requiresDesktop(input.requestContext, input.attachments, input.message),
  ]);
}

export function rememberTurnExecution(
  workspaceId: string,
  input: ConversationSendInput,
  runner: VpsRunnerDeps | null,
): void {
  const id = reservationId(workspaceId, input);
  if (!id) return;
  clearTimeout(reservations.get(id)?.expiry);
  const expiry = setTimeout(() => reservations.delete(id), 30_000);
  expiry.unref();
  reservations.set(id, { runner, expiry });
}

export async function resolveTurnExecution(workspaceId: string, input: ConversationSendInput) {
  const id = reservationId(workspaceId, input);
  const reservation = id && reservations.get(id);
  if (id && reservation) {
    clearTimeout(reservation.expiry);
    reservations.delete(id);
    return reservation.runner;
  }
  return resolveVpsRunnerDeps(
    workspaceId,
    fetch,
    input.requestContext,
    input.attachments,
    input.message,
  );
}
