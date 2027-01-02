import { randomUUID } from 'node:crypto';
import { BrowserWindow, ipcMain } from 'electron';
import type {
  RemoteVpsChatRoomActiveTurn,
  RemoteVpsChatRoomEvent,
  RemoteVpsChatRoomQueuedItem,
} from '../../../shared/api/remote-vps';

const activeStreams = new Map<string, { refCount: number; abort: AbortController }>();
const activeLeaseEpochByKey = new Map<string, number>();

const CHAT_ROOM_RPC_TIMEOUT_MS = 8_000;
const CHAT_ROOM_STREAM_IDLE_TIMEOUT_MS = 45_000;
const CHAT_ROOM_RECONNECT_BASE_MS = 1_000;
const CHAT_ROOM_RECONNECT_MAX_MS = 15_000;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function leaseKey(workspaceId: string, conversationId: string): string {
  return `${workspaceId}::${conversationId}`;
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

async function vpsChatActive(workspaceId: string): Promise<boolean> {
  const { isVpsChatActive } = await import('../client');
  return isVpsChatActive(workspaceId);
}

function broadcastEvent(event: RemoteVpsChatRoomEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('remote-vps:chat-room-event', event);
    }
  }
}

async function resolveChatRoomTarget(
  workspaceId: string,
): Promise<{ endpoint: string; token: string; remoteWorkspaceId: string } | null> {
  const [{ resolveRemoteWorkspaceTarget }, { getRunningLocalHostTarget }] = await Promise.all([
    import('../client'),
    import('../local-host'),
  ]);
  const configured = await resolveRemoteWorkspaceTarget(workspaceId, 'storage');
  if (configured) return configured;
  const local = await getRunningLocalHostTarget();
  if (!local) return null;
  return { endpoint: local.endpoint, token: local.token, remoteWorkspaceId: workspaceId };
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
    signal: AbortSignal.timeout(CHAT_ROOM_RPC_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, body };
}

async function runSseLoop(workspaceId: string, selfId: string, abort: AbortController): Promise<void> {
  let missingTargetAttempts = 0;
  let consecutiveFailures = 0;
  try {
    while (!abort.signal.aborted) {
      const attemptAbort = new AbortController();
      const onOuterAbort = () => attemptAbort.abort();
      abort.signal.addEventListener('abort', onOuterAbort, { once: true });
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const armWatchdog = () => {
        if (idleTimer) clearTimeout(idleTimer);
        // Server sends `: ping\n\n` every 20s; silence past 45s indicates a half-open socket.
        idleTimer = setTimeout(() => attemptAbort.abort(), CHAT_ROOM_STREAM_IDLE_TIMEOUT_MS);
        idleTimer.unref?.();
      };

      try {
        const target = await resolveChatRoomTarget(workspaceId);
        if (!target) {
          missingTargetAttempts += 1;
          if (missingTargetAttempts >= 5) return;
          await sleepAbortable(2_000, abort.signal);
          continue;
        }
        missingTargetAttempts = 0;
        armWatchdog();
        const res = await fetch(
          `${target.endpoint}/v1/chat-room/events?workspaceId=${encodeURIComponent(target.remoteWorkspaceId)}`,
          {
            headers: { Authorization: `Bearer ${target.token}`, Accept: 'text/event-stream' },
            signal: attemptAbort.signal,
          },
        );
        if (!res.ok || !res.body) {
          if (res.status === 404 || res.status === 401 || res.status === 403) return;
          const delay = Math.min(
            CHAT_ROOM_RECONNECT_MAX_MS,
            CHAT_ROOM_RECONNECT_BASE_MS * 2 ** Math.min(consecutiveFailures, 4),
          );
          consecutiveFailures += 1;
          await sleepAbortable(delay, abort.signal);
          continue;
        }
        consecutiveFailures = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!abort.signal.aborted) {
          armWatchdog();
          const { done, value } = await reader.read();
          if (done) break;
          armWatchdog();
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
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
        abort.signal.removeEventListener('abort', onOuterAbort);
      }

      if (abort.signal.aborted) return;
      const delay = Math.min(
        CHAT_ROOM_RECONNECT_MAX_MS,
        CHAT_ROOM_RECONNECT_BASE_MS * 2 ** Math.min(consecutiveFailures, 4),
      );
      consecutiveFailures += 1;
      await sleepAbortable(delay, abort.signal);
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
          {
            headers: { Authorization: `Bearer ${target.token}` },
            signal: AbortSignal.timeout(CHAT_ROOM_RPC_TIMEOUT_MS),
          },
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
        return { ok: false, fallback: true, activeTurn: null, queue: [] };
      }
    },
  );

  ipcMain.handle(
    'remote-vps:chatRoomEnqueue',
    async (_e, p: { workspaceId: string; conversationId: string; message: string }) => {
      // The daemon queues and dispatches these turns itself: send directly.
      if (await vpsChatActive(p.workspaceId)) return { ok: true, fallback: true };
      try {
        const res = await postChatRoom(p.workspaceId, 'enqueue', selfClientId, {
          conversationId: p.conversationId,
          message: p.message,
        });
        if (!res || res.status === 404) return { ok: true, fallback: true };
        if (res.status === 403) return { ok: false, forbidden: true };
        if (res.status >= 400) return { ok: false, fallback: true };
        const claimed = Boolean(res.body.claimed);
        if (claimed && typeof res.body.leaseEpoch === 'number') {
          activeLeaseEpochByKey.set(leaseKey(p.workspaceId, p.conversationId), res.body.leaseEpoch);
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
        return { ok: true, fallback: true };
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
          activeLeaseEpochByKey.set(leaseKey(p.workspaceId, p.conversationId), res.body.leaseEpoch);
        }
        return {
          ok: true,
          claimed,
          nextItem: res.body.nextItem
            ? { ...res.body.nextItem, self: isSelfClientId(res.body.nextItem.clientId, selfClientId) }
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
        attachments?: unknown[];
      },
    ) => {
      // The daemon mirrors its own runs into the room; a desktop preview would fight it.
      if (await vpsChatActive(p.workspaceId)) return { ok: true };
      try {
        const key = leaseKey(p.workspaceId, p.conversationId);
        const leaseEpoch = activeLeaseEpochByKey.get(key);
        const res = await postChatRoom(p.workspaceId, 'stream', selfClientId, {
          conversationId: p.conversationId,
          text: p.text,
          ...(p.toolName ? { toolName: p.toolName } : {}),
          ...(Array.isArray(p.tools) && p.tools.length > 0 ? { tools: p.tools } : {}),
          ...(Array.isArray(p.contentBlocks) && p.contentBlocks.length > 0 ? { contentBlocks: p.contentBlocks } : {}),
          ...(Array.isArray(p.attachments) && p.attachments.length > 0 ? { attachments: p.attachments } : {}),
          ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
        });
        if (res?.status === 409) {
          activeLeaseEpochByKey.delete(key);
          return { ok: false, staleLease: true };
        }
        return { ok: Boolean(res && res.status < 400) };
      } catch {
        return { ok: false };
      }
    },
  );

  ipcMain.handle(
    'remote-vps:chatRoomRelease',
    async (_e, p: { workspaceId: string; conversationId: string }) => {
      const key = leaseKey(p.workspaceId, p.conversationId);
      const leaseEpoch = activeLeaseEpochByKey.get(key);
      activeLeaseEpochByKey.delete(key);
      try {
        const res = await postChatRoom(p.workspaceId, 'release', selfClientId, {
          conversationId: p.conversationId,
          ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
        });
        return { ok: Boolean(res && res.status < 400) };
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
