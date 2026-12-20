import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentChatMessage, ChatImageAttachment } from '../../../shared/agent-chat';
import type { ConversationKey, ConversationSendInput, ConversationSnapshot } from '../../../shared/conversation-runtime';
import {
  abortVpsRun,
  answerVpsClarification,
  followVpsRun,
  VpsRunStartError,
  type VpsRunHandlers,
  type VpsRunResult,
  type VpsRunStartBody,
} from '../../../shared/vps-agent/run-stream';
import { buildVpsTurn, prepareVpsAttachment } from '../../../shared/vps-agent/conversation-client';
import type { ResolvedRemoteTarget } from '../../remote/client';
import { RUNTIME_DISPOSED, type TurnRunnerContext, type TurnRunnerResult } from './conversation-runtime';

import type { VpsFollowerDeps, VpsRunnerDeps } from '../../remote/chat-room/execution';
export type { VpsFollowerDeps, VpsRunnerDeps } from '../../remote/chat-room/execution';

/** Runtime-built prompt prefix for shared workspaces; the daemon records the sender itself. */
const stripSenderPrefix = (message: string, senderName: string | undefined) => {
  const prefix = senderName ? `[${senderName}]: ` : '';
  return prefix && message.startsWith(prefix) ? message.slice(prefix.length) : message;
};

const refreshOf = (deps: VpsFollowerDeps) => async () => {
  const target = await deps.resolveTarget();
  return target ? { endpoint: target.endpoint, token: target.token } : null;
};

/**
 * Wire the follower to the stop button. Abort asks the daemon to stop the
 * run and keeps following, so the stopped reply still arrives; if the daemon
 * cannot be reached, stop following instead.
 */
function bindAbort(
  signal: AbortSignal,
  deps: VpsFollowerDeps,
  run: { workspaceId: string; sessionId: string; runId: string },
  detach: AbortController,
): void {
  const onAbort = () => {
    // Disposal closes the subscription. Only the stop command cancels a hosted run.
    if (signal.reason === RUNTIME_DISPOSED) {
      detach.abort();
      return;
    }
    void (async () => {
      const target = await deps.resolveTarget().catch(() => null);
      if (!target) throw new Error('VPS unreachable');
      await abortVpsRun(target.endpoint, target.token, run, deps.fetchImpl);
    })().catch(() => detach.abort());
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
}

const handlersOf = (ctx: TurnRunnerContext): VpsRunHandlers => ({
  onText: (delta) => ctx.onText?.(delta),
  onReasoning: (delta) => ctx.onReasoning?.(delta),
  onToolCall: (call) => ctx.onToolCall?.({ name: call.name, args: call.args, toolCallId: call.toolCallId }),
  onToolResult: (result) => ctx.onToolResult?.({
    name: result.name,
    result: result.result,
    toolCallId: result.toolCallId,
    status: result.status,
    ...(result.error ? { error: result.error } : {}),
  }),
  onToolInputStart: (chunk) => ctx.onToolInputStart?.(chunk),
  onToolInputDelta: (chunk) => ctx.onToolInputDelta?.(chunk),
  onToolInputEnd: (chunk) => ctx.onToolInputEnd?.(chunk),
  onClarifyResolved: ctx.onClarificationResolved,
  onClarifyRequest: (req) => {
    void ctx.onClarificationRequest?.(req);
  },
});

function toTurnResult(result: VpsRunResult): TurnRunnerResult {
  if (result.stopped) return { response: result.response, runId: result.runId, stopped: true };
  if (!result.ok) {
    return { response: result.response, runId: result.runId, code: result.code, error: result.error ?? 'VPS run failed' };
  }
  return { response: result.response, runId: result.runId };
}

/** Desktop image-save mirrors generated images asynchronously. Never send a local path. */
async function remoteAttachments(
  target: ResolvedRemoteTarget,
  attachments: ChatImageAttachment[],
  fetchImpl: typeof fetch,
): Promise<ChatImageAttachment[]> {
  if (attachments.length > 8) throw new Error('A VPS turn supports up to eight images.');
  const prefix = `pulse-remote:///${target.remoteWorkspaceId}/`;
  const localPrefix = join(homedir(), '.pulse-coder', 'canvas', target.workspaceId, 'images', 'img-');
  return Promise.all(attachments.map(async image => {
    const relative = image.path.startsWith(prefix)
      ? image.path.slice(prefix.length)
      : image.path.startsWith(localPrefix)
        ? `images/img-${image.path.slice(localPrefix.length)}`
        : '';
    if (!/^(images|assets)\/[^/\\?#%]+$/.test(relative) || relative.includes('..') ||
        image.status === 'uploading' || image.status === 'failed') {
      throw new Error('The image must be uploaded to this VPS workspace before sending.');
    }
    const path = prefix + relative;
    // The raw endpoint verifies file access before returning headers. Skip downloading the image.
    try {
      const res = await fetchImpl(`${target.endpoint}/v1/files?uri=${encodeURIComponent(path)}&raw=1`, {
        headers: { Authorization: `Bearer ${target.token}` },
        signal: AbortSignal.timeout(5_000),
      });
      await res.body?.cancel();
      if (!res.ok) throw new Error();
    } catch {
      throw new Error('The image is not available on this VPS yet. Check the upload and retry.');
    }
    return {
      id: image.id,
      path,
      fileName: (image.fileName || relative).split(/[\\/]/).pop(),
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
    };
  }));
}

/** Queued and immediately started desktop turns use the same daemon request. */
export async function buildDesktopVpsBody(
  deps: VpsRunnerDeps,
  target: ResolvedRemoteTarget,
  sessionId: string,
  input: ConversationSendInput,
  runId: string = input.trace?.runId ?? randomUUID(),
): Promise<VpsRunStartBody> {
  const attachments = input.attachments?.length
    ? await remoteAttachments(target, input.attachments, deps.fetchImpl ?? fetch)
    : undefined;
  const senderName = deps.senderName();
  return {
    ...buildVpsTurn({ ...input, attachments }, target.remoteWorkspaceId, sessionId, runId),
    ...(target.cwd ? { cwd: target.cwd } : {}),
    clientId: deps.clientId,
    ...(senderName ? { senderName } : {}),
  };
}

/**
 * Runner seam for workspaces whose chat runs on the VPS daemon. The daemon
 * owns the run, its queue, and persistence (pair with `persistence: 'runner'`);
 * the desktop follows the run's event log and survives stream drops.
 * Only verified remote images are included.
 */
export function createVpsConversationRunner(
  deps: VpsRunnerDeps,
): (ctx: TurnRunnerContext) => Promise<TurnRunnerResult> {
  return async (ctx) => {
    const target = await deps.resolveTarget();
    if (!target) return { response: '', error: 'The VPS for this workspace is not reachable.' };
    const sessionId = ctx.expectedSessionId;
    if (!sessionId) return { response: '', error: 'A VPS chat turn needs a conversation id.' };
    try {
      const body = await buildDesktopVpsBody(deps, target, sessionId, {
        attachments: ctx.attachments,
        message: stripSenderPrefix(ctx.message, deps.senderName()),
        truncateAt: ctx.truncateAt,
        requestContext: ctx.requestContext,
        mentionedWorkspaceIds: ctx.mentionedWorkspaceIds,
      }, ctx.performanceTiming?.runId);
      if (ctx.signal.aborted) return { response: '', stopped: true };
      const detach = new AbortController();
      bindAbort(ctx.signal, deps, { workspaceId: target.remoteWorkspaceId, sessionId, runId: body.runId }, detach);
      const result = await followVpsRun({
        endpoint: target.endpoint,
        token: target.token,
        start: { kind: 'start', body },
        signal: detach.signal,
        refreshEndpoint: refreshOf(deps),
        handlers: handlersOf(ctx),
        fetchImpl: deps.fetchImpl,
      });
      return toTurnResult(result);
    } catch (err) {
      const code = err instanceof VpsRunStartError ? err.code : undefined;
      return { response: '', ...(code ? { code } : {}), error: err instanceof Error ? err.message : String(err) };
    }
  };
}

export interface RemoteRunAttachment {
  snapshot: ConversationSnapshot;
  /** Resolves when the run completes (or following stops). */
  done: Promise<VpsRunResult>;
}

/**
 * Attach to a run another member (or an earlier desktop session) started on
 * the daemon. Returns null when the conversation has no running run.
 */
export async function attachRemoteRun(
  deps: VpsFollowerDeps,
  key: ConversationKey,
  loadMessages: () => Promise<AgentChatMessage[]>,
  handlers: VpsRunHandlers,
  signal?: AbortSignal,
): Promise<RemoteRunAttachment | null> {
  const target = await deps.resolveTarget();
  if (!target) return null;
  const attachment = await prepareVpsAttachment(
    target, target.remoteWorkspaceId, key, loadMessages, deps.fetchImpl,
  );
  if (!attachment || signal?.aborted) return null;
  const done = followVpsRun({
    endpoint: target.endpoint,
    token: target.token,
    start: attachment.start,
    signal,
    refreshEndpoint: refreshOf(deps),
    handlers,
    fetchImpl: deps.fetchImpl,
  });
  return { snapshot: attachment.snapshot, done };
}

/** Ask the daemon to stop a conversation's running run. */
export async function abortRemoteRun(deps: VpsFollowerDeps, sessionId: string, runId?: string): Promise<boolean> {
  const target = await deps.resolveTarget().catch(() => null);
  if (!target) return false;
  return await abortVpsRun(target.endpoint, target.token, {
    workspaceId: target.remoteWorkspaceId,
    sessionId,
    ...(runId ? { runId } : {}),
  }, deps.fetchImpl).catch(() => false);
}

/** Answer a pending daemon clarification prompt from Desktop. */
export async function answerRemoteClarification(
  deps: VpsFollowerDeps,
  sessionId: string,
  requestId: string,
  answer: string,
  runId?: string,
): Promise<boolean> {
  const target = await deps.resolveTarget().catch(() => null);
  if (!target) return false;
  const res = await answerVpsClarification(
    target.endpoint,
    target.token,
    { workspaceId: target.remoteWorkspaceId, sessionId, requestId, answer, runId },
    deps.fetchImpl,
  ).catch(() => ({ ok: false }));
  return res.ok;
}
