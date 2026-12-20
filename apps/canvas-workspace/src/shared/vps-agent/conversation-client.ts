import type { AgentChatMessage, AgentChatToolCall, AgentRequestContext } from '../agent-chat';
import type { ConversationKey, ConversationSendInput, ConversationSnapshot } from '../conversation-runtime';
import { fetchVpsActiveRun, type VpsActiveRun, type VpsRunStartBody } from './run-stream';

export function sanitizeRequestContext(ctx?: AgentRequestContext): Record<string, unknown> | undefined {
  if (!ctx || typeof ctx !== 'object') return undefined;
  const selectedNodes = Array.isArray(ctx.selectedNodes)
    ? ctx.selectedNodes.map((n) => ({
        id: n.id,
        title: n.title,
        type: n.type,
        ...(n.workspaceId ? { workspaceId: n.workspaceId } : {}),
      }))
    : undefined;
  const out: Record<string, unknown> = {
    ...(ctx.executionMode ? { executionMode: ctx.executionMode } : {}),
    ...(ctx.scope ? { scope: ctx.scope } : {}),
    ...(selectedNodes && selectedNodes.length > 0 ? { selectedNodes } : {}),
    ...(ctx.quickAction ? { quickAction: ctx.quickAction } : {}),
    ...(ctx.contextSnapshot ? { contextSnapshot: ctx.contextSnapshot } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildVpsTurn(
  input: ConversationSendInput,
  workspaceId: string,
  sessionId: string,
  runId: string,
): VpsRunStartBody {
  const context = sanitizeRequestContext(input.requestContext);
  const attachments = input.attachments?.filter(item => item?.path);
  return {
    workspaceId,
    sessionId,
    runId,
    message: input.message,
    ...(context ? { requestContext: context } : {}),
    ...(input.mentionedWorkspaceIds?.length ? { mentionedWorkspaceIds: input.mentionedWorkspaceIds } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(input.truncateAt !== undefined ? {
      truncateAt: input.truncateAt,
      editBase: input.requestContext?.editBase,
    } : {}),
  };
}

/** Submit once without replacing the current turn's stream observer. */
export async function enqueueVpsTurn(
  connection: { endpoint: string; token: string },
  body: VpsRunStartBody,
  fetchImpl: typeof fetch = fetch,
) {
  const request = JSON.stringify(body);
  const submit = () => fetchImpl(`${connection.endpoint}/v1/agent/chat`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${connection.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: request,
    signal: AbortSignal.timeout(15_000),
  });
  try {
    // A lost acknowledgement can safely retry with the same runId.
    const response = await submit().catch(submit);
    if (response.ok && response.headers.get('content-type')?.includes('text/event-stream')) {
      // Older daemons accept the run and subscribe the HTTP response.
      await response.body?.cancel().catch(() => undefined);
      return { ok: true, runId: body.runId };
    }
    const result = await response.json() as { ok?: boolean; runId?: string; error?: string };
    if (!response.ok || !result.ok || result.runId !== body.runId) {
      return { ok: false, error: result.error ?? 'Queue submission was not confirmed.' };
    }
    return { ok: true, runId: body.runId };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Keep the replay cursor and the state it describes together. Both hosts
 * must seed the follower with the same draft and tool identities.
 */
export async function prepareVpsAttachment(
  connection: { endpoint: string; token: string },
  workspaceId: string,
  key: ConversationKey,
  loadMessages: () => Promise<AgentChatMessage[]>,
  fetchImpl?: typeof fetch,
) {
  const active = await fetchVpsActiveRun(
    connection.endpoint, connection.token, workspaceId, key.sessionId, fetchImpl,
  );
  if (!active) return null;
  const messages = await loadMessages();
  // A completion may have landed between the active-run and history reads.
  if (messages.some(message => message.role === 'assistant' && message.runId === active.runId)) return null;
  const { snapshot, after } = conversationSnapshotFromVpsRun(key, messages, active);
  return {
    snapshot,
    start: { kind: 'follow' as const, runId: active.runId, after, initial: active },
  };
}

/**
 * Conversation snapshot for a surface attaching to a daemon run: durable
 * messages plus the run's reply so far as the draft. `after` is the event id
 * the snapshot covers; follow the run from there.
 */
export function conversationSnapshotFromVpsRun(
  key: ConversationKey,
  messages: AgentChatMessage[],
  run: VpsActiveRun,
): { snapshot: ConversationSnapshot; after: number } {
  // The daemon persists the user turn when the run starts; older daemons do not.
  const last = messages[messages.length - 1];
  const withPrompt = last?.role === 'user' && last.content === run.prompt
    ? messages
    : [...messages, { role: 'user' as const, content: run.prompt, senderName: run.senderName, timestamp: Date.now() }];
  const streamingTools: AgentChatToolCall[] = run.tools.map((tool, index) => ({
    id: index + 1,
    name: tool.name,
    args: tool.args ?? {},
    toolCallId: tool.toolCallId,
    status: tool.status,
    ...(tool.inputStreaming ? { inputStreaming: true } : {}),
    ...(tool.result !== undefined ? { result: tool.result } : {}),
    ...(tool.error !== undefined ? { error: tool.error } : {}),
  }));
  return {
    after: run.seq,
    snapshot: {
      key,
      status: 'running',
      messages: withPrompt,
      streamingTools,
      draft: {
        role: 'assistant',
        content: run.text,
        ...(run.contentBlocks ? { contentBlocks: run.contentBlocks } : {}),
        timestamp: Date.now(),
      },
      clarification: run.pendingClarification ?? null,
      error: null,
      runId: run.runId,
      sequence: run.seq,
    },
  };
}
