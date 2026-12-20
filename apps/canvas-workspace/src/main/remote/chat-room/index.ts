import { resolveChatRoomTarget, rememberRoomLease, streamPendingLease, takeRoomLease } from './local-turn';
import type { ConversationSendInput } from '../../../shared/conversation-runtime';
import { rememberTurnExecution, resolveVpsRunnerDeps } from './execution';
import { randomUUID } from 'node:crypto';
import { BrowserWindow, ipcMain } from 'electron';
import type {
  RemoteVpsChatRoomActiveTurn,
  RemoteVpsChatRoomEvent,
  RemoteVpsChatRoomQueuedItem,
} from '../../../shared/api/remote-vps';

const activeStreams = new Map<string, { refCount: number; abort: AbortController }>();

function registerLease(workspaceId: string, conversationId: string, selfId: string, leaseEpoch: number): void {
  rememberRoomLease(workspaceId, conversationId, async (path, preview) => {
    const res = await postChatRoom(workspaceId, path, selfId, {
      ...preview,
      conversationId,
      leaseEpoch,
    });
    return res?.status;
  }, { clientId: selfId, leaseEpoch });
}

function isSelfClientId(clientId: string | undefined, selfId: string): boolean {
  return Boolean(clientId && (clientId === selfId || clientId.endsWith(`:${selfId}`)));
}

function markSelfTurn(
  turn: RemoteVpsChatRoomActiveTurn | null | undefined,
  selfId: string,
): RemoteVpsChatRoomActiveTurn | null {
  return turn ? { ...turn, self: isSelfClientId(turn.clientId, selfId) } : null;
}

function markSelfQueue(
  queue: RemoteVpsChatRoomQueuedItem[] | undefined,
  selfId: string,
): RemoteVpsChatRoomQueuedItem[] {
  return Array.isArray(queue)
    ? queue.map((item) => ({ ...item, self: isSelfClientId(item.clientId, selfId) }))
    : [];
}

// Keep private context and local attachment paths off the shared room feed.
const queuedTurns = new Map<string, ConversationSendInput>();
const queuedKey = (workspace: string, conversation: string, id: string) =>
  JSON.stringify([workspace, conversation, id]);

function broadcastEvent(event: RemoteVpsChatRoomEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('remote-vps:chat-room-event', event);
    }
  }
}

async function postChatRoom(
  workspaceId: string,
  path: string,
  clientId: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, any> } | null> {
  const [target, { resolveRemoteWorkspaceSenderName }] = await Promise.all([
    resolveChatRoomTarget(workspaceId),
    import('../config'),
  ]);
  if (!target) return null;
  const senderName = resolveRemoteWorkspaceSenderName(workspaceId);
  const res = await fetch(`${target.endpoint}/v1/chat-room/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${target.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      workspaceId: target.remoteWorkspaceId,
      clientId,
      ...(senderName ? { senderName } : {}),
      ...payload,
    }),
    signal: AbortSignal.timeout(4_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, body };
}

async function runSseLoop(workspaceId: string, selfId: string, abort: AbortController): Promise<void> {
  let missingTargetAttempts = 0;
  let attempted = false;
  try {
    while (!abort.signal.aborted) {
      const reconnect = attempted;
      attempted = true;
      try {
        const target = await resolveChatRoomTarget(workspaceId);
        if (!target) {
          missingTargetAttempts += 1;
          if (missingTargetAttempts >= 5) return;
          await new Promise((r) => setTimeout(r, 2_000));
          continue;
        }
        missingTargetAttempts = 0;
        const res = await fetch(
          `${target.endpoint}/v1/chat-room/events?workspaceId=${encodeURIComponent(target.remoteWorkspaceId)}`,
          {
            headers: { Authorization: `Bearer ${target.token}`, Accept: 'text/event-stream' },
            signal: abort.signal,
          },
        );
        if (!res.ok || !res.body) {
          if (res.status === 404 || res.status === 401 || res.status === 403) return;
          await new Promise((r) => setTimeout(r, 3_000));
          continue;
        }
        if (reconnect && !abort.signal.aborted) {
          // Idle rooms have no initial SSE frame. Reconcile missed turn endings too.
          broadcastEvent({ workspaceId, conversationId: '', activeTurn: null, queue: [], reconnected: true });
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!abort.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf('\n\n');
          while (idx !== -1) {
            const chunk = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            for (const line of chunk.split('\n')) {
              if (!line.startsWith('data:')) continue;
              try {
                const parsed = JSON.parse(line.slice(5).trim()) as Omit<RemoteVpsChatRoomEvent, 'typingPeers'> & {
                  type?: string;
                  endedByClientId?: string;
                  typingPeers?: Array<{ clientId: string; senderName: string }>;
                };
                if (parsed.type === 'chat-room' && parsed.conversationId) {
                  const typingPeers = Array.isArray(parsed.typingPeers)
                    ? parsed.typingPeers
                        .filter((p) => !isSelfClientId(p.clientId, selfId))
                        .map((p) => p.senderName)
                    : [];
                  broadcastEvent({
                    workspaceId,
                    conversationId: parsed.conversationId,
                    activeTurn: markSelfTurn(parsed.activeTurn, selfId),
                    queue: markSelfQueue(parsed.queue, selfId),
                    typingPeers,
                    ...(parsed.turnEnded ? { turnEnded: true } : {}),
                    ...(parsed.endedByClientId
                      ? { endedBySelf: isSelfClientId(parsed.endedByClientId, selfId) }
                      : {}),
                  });
                }
              } catch {
                /* ignore malformed frame */
              }
            }
            idx = buffer.indexOf('\n\n');
          }
        }
      } catch {
        if (abort.signal.aborted) return;
        await new Promise((r) => setTimeout(r, 3_000));
      }
    }
  } finally {
    if (activeStreams.get(workspaceId)?.abort === abort) {
      activeStreams.delete(workspaceId);
    }
  }
}

export function registerRemoteChatRoomIpc(selfClientId: string): void {
  ipcMain.handle(
    'remote-vps:chatRoomState',
    async (_e, p: { workspaceId: string; conversationId: string }) => {
      try {
        const [target, { resolveRemoteWorkspaceSenderName }] = await Promise.all([
          resolveChatRoomTarget(p.workspaceId),
          import('../config'),
        ]);
        if (!target) return { ok: true, fallback: true, activeTurn: null, queue: [] };
        const selfName = resolveRemoteWorkspaceSenderName(p.workspaceId);
        const res = await fetch(
          `${target.endpoint}/v1/chat-room/state?workspaceId=${encodeURIComponent(target.remoteWorkspaceId)}&conversationId=${encodeURIComponent(p.conversationId)}`,
          { headers: { Authorization: `Bearer ${target.token}` }, signal: AbortSignal.timeout(4_000) },
        );
        if (res.status === 404) return { ok: true, fallback: true, selfName, activeTurn: null, queue: [] };
        if (!res.ok) return { ok: false, selfName, activeTurn: null, queue: [] };
        const body = (await res.json()) as Record<string, any>;
        return {
          ok: true,
          selfName,
          activeTurn: markSelfTurn(body.activeTurn, selfClientId),
          queue: markSelfQueue(body.queue, selfClientId),
        };
      } catch {
        return { ok: false, activeTurn: null, queue: [] };
      }
    },
  );

  ipcMain.handle(
    'remote-vps:chatRoomEnqueue',
    async (_e, p: { workspaceId: string; conversationId: string; message: string; input?: ConversationSendInput }) => {
      try {
        const runner = await resolveVpsRunnerDeps(
          p.workspaceId, fetch, p.input?.requestContext, p.input?.attachments, p.message,
        );
        if (p.input) rememberTurnExecution(p.workspaceId, p.input, runner);
        if (runner) return { ok: true, fallback: true };
        const res = await postChatRoom(p.workspaceId, 'enqueue', selfClientId, {
          conversationId: p.conversationId,
          message: p.message || (p.input?.attachments?.length ? '📎' : ''),
        });
        if (!res || res.status === 404) return { ok: true, fallback: true };
        if (res.status === 403) return { ok: false, forbidden: true };
        if (res.status >= 400 || (!res.body.claimed && !res.body.queuedItem)) return { ok: false };
        const claimed = Boolean(res.body.claimed);
        if (claimed && typeof res.body.leaseEpoch === 'number') {
          registerLease(p.workspaceId, p.conversationId, selfClientId, res.body.leaseEpoch);
        }
        if (p.input && res.body.queuedItem?.id) {
          queuedTurns.set(queuedKey(p.workspaceId, p.conversationId, res.body.queuedItem.id), p.input);
        }
        return {
          ok: true,
          claimed,
          queuedItem: res.body.queuedItem
            ? { ...res.body.queuedItem, self: isSelfClientId(res.body.queuedItem.clientId, selfClientId) }
            : undefined,
          activeTurn: markSelfTurn(res.body.snapshot?.activeTurn, selfClientId),
          queue: markSelfQueue(res.body.snapshot?.queue, selfClientId),
        };
      } catch {
        return { ok: false };
      }
    },
  );

  ipcMain.handle(
    'remote-vps:chatRoomClaim',
    async (_e, p: { workspaceId: string; conversationId: string; popNext?: boolean }) => {
      try {
        const res = await postChatRoom(p.workspaceId, 'claim', selfClientId, {
          conversationId: p.conversationId,
          popNext: Boolean(p.popNext),
        });
        if (!res || res.status >= 400) return { ok: false, claimed: false };
        const claimed = Boolean(res.body.claimed);
        if (claimed && typeof res.body.leaseEpoch === 'number') {
          registerLease(p.workspaceId, p.conversationId, selfClientId, res.body.leaseEpoch);
        }
        const id = queuedKey(p.workspaceId, p.conversationId, res.body.nextItem?.id);
        const input = queuedTurns.get(id);
        queuedTurns.delete(id);
        if (claimed && input) rememberTurnExecution(p.workspaceId, input, null);
        return {
          ok: true,
          claimed,
          nextItem: res.body.nextItem
            ? { ...res.body.nextItem, input, self: isSelfClientId(res.body.nextItem.clientId, selfClientId) }
            : undefined,
          activeTurn: markSelfTurn(res.body.snapshot?.activeTurn, selfClientId),
          queue: markSelfQueue(res.body.snapshot?.queue, selfClientId),
        };
      } catch {
        return { ok: false, claimed: false };
      }
    },
  );

  ipcMain.handle(
    'remote-vps:chatRoomStream',
    async (
      _e,
      p: {
        workspaceId: string;
        conversationId: string;
        text: string;
        toolName?: string;
        tools?: unknown[];
        contentBlocks?: unknown[];
      },
    ) => {
      try {
        const status = await streamPendingLease(p.workspaceId, p.conversationId, {
          text: p.text,
          toolName: p.toolName,
          tools: p.tools,
          contentBlocks: p.contentBlocks,
        });
        if (status === 409) return { ok: false, staleLease: true };
        return { ok: Boolean(status && status < 400) };
      } catch {
        return { ok: false };
      }
    },
  );

  ipcMain.handle(
    'remote-vps:chatRoomRelease',
    async (_e, p: { workspaceId: string; conversationId: string }) => {
      // The renderer may abandon a claim before submitting. A running turn owns its own release.
      const post = takeRoomLease(p.workspaceId, p.conversationId);
      if (!post) return { ok: true };
      try {
        const status = await post('release', {});
        return { ok: Boolean(status && status < 400) };
      } catch {
        return { ok: false };
      }
    },
  );

  ipcMain.handle(
    'remote-vps:chatRoomCancel',
    async (_e, p: { workspaceId: string; conversationId: string; itemId: string }) => {
      try {
        const res = await postChatRoom(p.workspaceId, 'cancel', selfClientId, {
          conversationId: p.conversationId,
          itemId: p.itemId,
        });
        if (res?.body.removed) queuedTurns.delete(queuedKey(p.workspaceId, p.conversationId, p.itemId));
        return { ok: Boolean(res && res.status < 400), removed: Boolean(res?.body.removed) };
      } catch {
        return { ok: false, removed: false };
      }
    },
  );

  ipcMain.handle(
    'remote-vps:chatRoomTyping',
    async (_e, p: { workspaceId: string; conversationId: string; active: boolean }) => {
      try {
        const res = await postChatRoom(p.workspaceId, 'typing', selfClientId, {
          conversationId: p.conversationId,
          active: Boolean(p.active),
        });
        return { ok: Boolean(res && res.status < 400) };
      } catch {
        return { ok: false };
      }
    },
  );

  ipcMain.handle(
    'remote-vps:chatRoomNote',
    async (_e, p: { workspaceId: string; conversationId: string; message: string }) => {
      try {
        const text = typeof p.message === 'string' ? p.message.trim() : '';
        if (!text) return { ok: false, error: 'Empty message' };
        const [{ getRemoteWorkspaceConfig, resolveRemoteWorkspaceSenderName }, { getRemotePulseStorage }] =
          await Promise.all([import('../config'), import('../client')]);
        if (getRemoteWorkspaceConfig(p.workspaceId)?.shareRole === 'viewer') {
          return { ok: false, forbidden: true };
        }
        let resolved = await getRemotePulseStorage(p.workspaceId);
        let closeFallback: (() => Promise<void>) | undefined;
        if (!resolved) {
          const fallbackTarget = await resolveChatRoomTarget(p.workspaceId);
          if (!fallbackTarget) return { ok: false, error: 'Remote storage unavailable' };
          const { openRemoteStorage } = await import('@pulse-coder/storage/remote');
          const storage = await openRemoteStorage({
            endpoint: fallbackTarget.endpoint,
            token: fallbackTarget.token,
          });
          closeFallback = () => storage.close().catch(() => undefined);
          resolved = {
            storage,
            target: {
              workspaceId: p.workspaceId,
              remoteWorkspaceId: fallbackTarget.remoteWorkspaceId,
              endpoint: fallbackTarget.endpoint,
              token: fallbackTarget.token,
            },
          };
        }
        try {
          const existing = await resolved.storage.conversations.read(
            resolved.target.remoteWorkspaceId,
            p.conversationId,
          );
          if (!existing) return { ok: false, error: 'Conversation not found' };
          const senderName = resolveRemoteWorkspaceSenderName(p.workspaceId);
          const now = Date.now();
          await resolved.storage.conversations.commit({
            scopeId: resolved.target.remoteWorkspaceId,
            sessionId: p.conversationId,
            expectedRevision: existing.revision,
            expectedGeneration: existing.generation,
            metadata: { ...existing.metadata, updatedAt: now },
            appendMessages: [
              {
                id: `message-${randomUUID()}`,
                role: 'user',
                content: text,
                timestamp: now,
                ...(senderName ? { senderName } : {}),
              },
            ],
          });
        } finally {
          await closeFallback?.();
        }
        await postChatRoom(p.workspaceId, 'note', selfClientId, {
          conversationId: p.conversationId,
        }).catch(() => undefined);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('remote-vps:chatRoomSubscribe', async (_e, p: { workspaceId: string }) => {
    const existing = activeStreams.get(p.workspaceId);
    if (existing) {
      existing.refCount += 1;
      return { ok: true };
    }
    const abort = new AbortController();
    activeStreams.set(p.workspaceId, { refCount: 1, abort });
    void runSseLoop(p.workspaceId, selfClientId, abort);
    return { ok: true };
  });

  ipcMain.handle('remote-vps:chatRoomUnsubscribe', async (_e, p: { workspaceId: string }) => {
    const existing = activeStreams.get(p.workspaceId);
    if (!existing) return { ok: true };
    existing.refCount -= 1;
    if (existing.refCount <= 0) {
      activeStreams.delete(p.workspaceId);
      existing.abort.abort();
    }
    return { ok: true };
  });
}
