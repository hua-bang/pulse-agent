import { hasPendingReference } from '../../utils/hasPendingReference';
import type { ConversationSendInput } from '../../../../../../../shared/conversation-runtime';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEventHandler } from 'react';
import type {
  RemoteVpsChatRoomActiveTurn,
  RemoteVpsChatRoomQueuedItem,
} from '../../../../../../../shared/api/remote-vps';
import type { AgentChatMessage, ToolCallStatus } from '../../../../../types';
import { useAppShell } from '../../../../../shared/appShell';
import { setSelfSenderName } from '../../../../../shared/remotePresence';
import { useI18n } from '../../../../../i18n';
import { requestConversationAttach } from '../../../runtime/conversationAttachRequest';
import { buildSharedDisplayMessages } from './sharedChatRoomHelpers';

interface UseSharedChatRoomOptions {
  editableRef?: React.RefObject<HTMLDivElement>;
  workspaceId: string;
  conversationId: string;
  messages: readonly AgentChatMessage[];
  streamingTools?: readonly ToolCallStatus[];
  loading: boolean;
  input: string;
  mentionOpen: boolean;
  onSubmit: () => Promise<boolean>;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
  sendMessage: (message: string, input?: ConversationSendInput) => Promise<boolean> | boolean | void;
  reloadSession: (sessionId?: string) => Promise<unknown> | void;
}

export interface SharedChatRoomState {
  chatRoomActive: boolean;
  activeTurn: RemoteVpsChatRoomActiveTurn | null;
  queue: RemoteVpsChatRoomQueuedItem[];
  typingPeers: string[];
  displayMessages: AgentChatMessage[];
  /** True when a peer's turn or queued turn is active in this conversation while local loading is false. */
  peerStreaming: boolean;
  cancelQueued: (itemId: string) => void;
  onSubmit: () => Promise<boolean>;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
}

export function useSharedChatRoom({
  editableRef,
  workspaceId,
  conversationId,
  messages,
  loading,
  input,
  onSubmit,
  onKeyDown,
  sendMessage,
  reloadSession,
}: UseSharedChatRoomOptions): SharedChatRoomState {
  const { t } = useI18n();
  const { notify } = useAppShell();
  const [isRemote, setIsRemote] = useState(false);
  const [supported, setSupported] = useState(true);
  const [activeTurn, setActiveTurn] = useState<RemoteVpsChatRoomActiveTurn | null>(null);
  const [queue, setQueue] = useState<RemoteVpsChatRoomQueuedItem[]>([]);
  const [typingPeers, setTypingPeers] = useState<string[]>([]);

  const loadingRef = useRef(loading);
  const activeTurnRef = useRef(activeTurn);
  const reloadSessionRef = useRef(reloadSession);
  const sendMessageRef = useRef(sendMessage);
  useLayoutEffect(() => {
    loadingRef.current = loading;
    activeTurnRef.current = activeTurn;
    reloadSessionRef.current = reloadSession;
    sendMessageRef.current = sendMessage;
  }, [activeTurn, loading, reloadSession, sendMessage]);
  const peerEndedWhileBusyRef = useRef(false);
  const reloadPending = useRef<Promise<unknown> | undefined>(undefined);
  const reloadHistory = useCallback(() => {
    const pending = reloadSessionRef.current(conversationId);
    reloadPending.current = pending || undefined;
    return reloadPending.current;
  }, [conversationId]);
  const room = useMemo(() => ({ workspaceId, conversationId }), [workspaceId, conversationId]);
  const currentRoom = useRef<typeof room | null>(null);
  const failedItems = useRef(new Set<string>());
  useLayoutEffect(() => {
    currentRoom.current = room;
    reloadPending.current = undefined;
    peerEndedWhileBusyRef.current = false;
    failedItems.current.clear();
    return () => {
      currentRoom.current = null;
    };
  }, [room]);

  useEffect(() => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.getConfig || !workspaceId) {
      setIsRemote((prev) => (prev ? false : prev));
      return;
    }
    let cancelled = false;
    let bootTimer: number | null = null;

    const checkRemote = () => {
      void Promise.all([
        api.getConfig(workspaceId).catch(() => ({ ok: false as const, config: undefined })),
        api.getLocalHostStatus?.().catch(() => ({ ok: false as const, running: false })),
      ]).then(([cfgRes, localRes]) => {
        if (cancelled) return;
        const hasWorkspaceRemote = Boolean(cfgRes.ok && cfgRes.config);
        const hasMachineShare = Boolean(localRes?.ok && localRes.running);
        const nextRemote = hasWorkspaceRemote || hasMachineShare;
        setIsRemote(nextRemote);
      });
    };

    checkRemote();
    // Local-host may auto-start 1-2s after the renderer mounts, or be enabled later.
    bootTimer = window.setTimeout(checkRemote, 2_500);
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return;
      checkRemote();
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      cancelled = true;
      if (bootTimer !== null) window.clearTimeout(bootTimer);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [workspaceId]);

  useEffect(() => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!isRemote || !workspaceId || !conversationId || !api?.subscribeChatRoom || !api?.onChatRoomEvent) {
      setActiveTurn((prev) => (prev === null ? prev : null));
      setQueue((prev) => (prev.length === 0 ? prev : []));
      setTypingPeers((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let cancelled = false;
    let settleReloadTimer: number | null = null;
    const clearSettleTimer = () => {
      if (settleReloadTimer !== null) {
        window.clearTimeout(settleReloadTimer);
        settleReloadTimer = null;
      }
    };

    setSupported(true);
    setActiveTurn((prev) => (prev === null ? prev : null));
    setQueue((prev) => (prev.length === 0 ? prev : []));
    setTypingPeers((prev) => (prev.length === 0 ? prev : []));

    let revision = 0;
    const syncRoomState = (reconcileMissedEnd: boolean) => {
      const request = ++revision;
      void api.getChatRoomState?.(workspaceId, conversationId).then((res) => {
        if (cancelled || !res || request !== revision) return;
        if (res.selfName) setSelfSenderName(workspaceId, res.selfName);
        if (res.fallback) {
          setSupported(false);
          return;
        }
        if (res.ok) {
          setSupported(true);
          setActiveTurn(res.activeTurn);
          setQueue(res.queue);
          // Reload persisted history on wake/focus/reconnect so messages completed while SSE
          // was asleep or throttled (including idle peers and auto-woken worker relays) sync cleanly.
          if (reconcileMissedEnd && !res.activeTurn && !loadingRef.current) {
            void reloadHistory()?.catch(() => undefined);
          }
        }
      }).catch(() => undefined);
    };

    void api.subscribeChatRoom(workspaceId);
    syncRoomState(false);

    const onWakeOrReconnect = () => {
      if (document.visibilityState === 'hidden') return;
      syncRoomState(true);
    };
    window.addEventListener('focus', onWakeOrReconnect);
    window.addEventListener('online', onWakeOrReconnect);
    document.addEventListener('visibilitychange', onWakeOrReconnect);

    const unsubscribe = api.onChatRoomEvent((event) => {
      if (cancelled) return;
      if (event.workspaceId !== workspaceId) return;
      if (event.reconnected) {
        syncRoomState(true);
        return;
      }
      if (event.conversationId !== conversationId) return;
      revision += 1;
      setSupported(true);
      if (event.activeTurn) clearSettleTimer();
      setQueue(event.queue);
      if (event.typingPeers !== undefined) setTypingPeers(event.typingPeers);
      if (event.turnEnded) {
        // A short queued daemon run can finish before this client attaches to its stream.
        const reconcile = !event.endedBySelf || Boolean(activeTurnRef.current?.runId);
        if (reconcile && !loadingRef.current) {
          const reloadPromise = reloadHistory();
          // Hold the last streamed peer bubble briefly until reloadSession finishes so the reply
          // does not flash away if the sender's final storage commit lands slightly after release.
          const endedTurn = activeTurnRef.current;
          if (event.activeTurn === null && endedTurn && !endedTurn.self && reloadPromise) {
            void reloadPromise.catch(() => undefined).finally(() => {
              if (!cancelled && activeTurnRef.current === endedTurn) setActiveTurn(null);
            });
          } else {
            void reloadPromise?.catch(() => undefined);
            setActiveTurn(event.activeTurn);
          }
          clearSettleTimer();
          settleReloadTimer = window.setTimeout(() => {
            settleReloadTimer = null;
            if (!cancelled && !loadingRef.current && !activeTurnRef.current) {
              void reloadSessionRef.current(event.conversationId);
            }
          }, 600);
        } else {
          setActiveTurn(event.activeTurn);
          if (reconcile) {
            peerEndedWhileBusyRef.current = true;
          }
        }
        return;
      }
      setActiveTurn(event.activeTurn);
    });

    return () => {
      cancelled = true;
      clearSettleTimer();
      window.removeEventListener('focus', onWakeOrReconnect);
      window.removeEventListener('online', onWakeOrReconnect);
      document.removeEventListener('visibilitychange', onWakeOrReconnect);
      unsubscribe();
      void api.unsubscribeChatRoom?.(workspaceId);
    };
  }, [conversationId, isRemote, reloadHistory, workspaceId]);

  // The room may advance to the next daemon run before this surface gets chat-complete.
  // Attach even when we queued the run ourselves, after the previous observer settles.
  useEffect(() => {
    if (loading || activeTurn?.conversationId !== conversationId) return;
    const runId = activeTurn.runId ?? (activeTurn.self ? undefined : activeTurn.desktopRunId);
    if (!runId) return;
    const attach = () => requestConversationAttach(workspaceId, conversationId, runId);
    attach();
    const retry = window.setInterval(attach, 3_000);
    return () => window.clearInterval(retry);
  }, [activeTurn?.conversationId, activeTurn?.desktopRunId, activeTurn?.runId, activeTurn?.self, conversationId, loading, workspaceId]);

  const lastTypingPingRef = useRef(0);
  const wasTypingRef = useRef(false);
  useEffect(() => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!isRemote || !supported || !workspaceId || !conversationId || !api?.setChatRoomTyping) return;
    const active = Boolean(input.trim());
    if (!active) {
      if (wasTypingRef.current) {
        wasTypingRef.current = false;
        void api.setChatRoomTyping(workspaceId, conversationId, false).catch(() => undefined);
      }
      return;
    }
    const now = Date.now();
    if (!wasTypingRef.current || now - lastTypingPingRef.current >= 2_000) {
      wasTypingRef.current = true;
      lastTypingPingRef.current = now;
      void api.setChatRoomTyping(workspaceId, conversationId, true).catch(() => undefined);
    }
    const idleTimer = window.setTimeout(() => {
      if (wasTypingRef.current) {
        wasTypingRef.current = false;
        void api.setChatRoomTyping?.(workspaceId, conversationId, false).catch(() => undefined);
      }
    }, 3_200);
    return () => window.clearTimeout(idleTimer);
  }, [conversationId, input, isRemote, supported, workspaceId]);

  useEffect(() => {
    if (!loading && peerEndedWhileBusyRef.current) {
      peerEndedWhileBusyRef.current = false;
      void reloadHistory()?.catch(() => undefined);
    }
  }, [loading, reloadHistory]);

  const head = queue[0];
  const claiming = useRef<typeof room | null>(null);
  const reportFailure = useRef(() => {});
  reportFailure.current = () => notify({ tone: 'error', title: t('chat.queue.failed') });
  useEffect(() => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!isRemote || !supported || !api?.claimChatRoom || !conversationId || !workspaceId) return;
    if (loading || activeTurn || !head?.self || head.runId || failedItems.current.has(head.id)) return;
    let cancelled = false;
    const claim = async () => {
      try {
        await reloadPending.current;
      } catch {
        // Leave the item queued when the preceding history could not be loaded.
        if (!cancelled) reportFailure.current();
        return;
      }
      if (cancelled) return;
      if (currentRoom.current !== room || claiming.current === room || loadingRef.current) return;
      claiming.current = room;
      try {
        const res = await api.claimChatRoom?.(workspaceId, conversationId, { popNext: true });
        if (!res?.ok || !res.claimed || !res.nextItem) return;
        const item = res.nextItem;
        if (currentRoom.current === room && !loadingRef.current && item.id === head.id) {
          if (res.activeTurn !== undefined) setActiveTurn(res.activeTurn);
          if (res.queue) setQueue(res.queue);
          try {
            const accepted = await sendMessageRef.current(item.message, item.input);
            if (accepted !== false) return;
          } catch {
            // A rejected send needs the same lease cleanup as a refused send.
          }
        }

        // popNext removed the item. Put it back under the original lease before releasing.
        try {
          const restored = await api.enqueueChatRoom?.(workspaceId, conversationId, item.message, item.input);
          if (currentRoom.current === room && restored?.queuedItem) {
            failedItems.current.add(restored.queuedItem.id);
          }
          if (!restored?.queuedItem || currentRoom.current === room) reportFailure.current();
        } finally {
          await api.releaseChatRoom?.(workspaceId, conversationId);
        }
      } catch {
        reportFailure.current();
      } finally {
        if (claiming.current === room) claiming.current = null;
      }
    };
    const timer = window.setTimeout(() => void claim(), 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeTurn, conversationId, head?.id, head?.runId, head?.self, isRemote, loading, room, supported, workspaceId]);

  const wrappedOnSubmit = useCallback(async () => {
    if (hasPendingReference(editableRef?.current)) return false;
    if (wasTypingRef.current) {
      wasTypingRef.current = false;
      void window.canvasWorkspace.remoteVps?.setChatRoomTyping?.(workspaceId, conversationId, false).catch(() => undefined);
    }
    return onSubmit();
  }, [conversationId, editableRef, onSubmit, workspaceId]);

  const cancelQueued = useCallback(
    (itemId: string) => {
      const api = window.canvasWorkspace?.remoteVps;
      if (!api?.cancelChatRoomQueued || !workspaceId || !conversationId) return;
      failedItems.current.delete(itemId);
      void api.cancelChatRoomQueued(workspaceId, conversationId, itemId).catch(() => undefined);
    },
    [conversationId, workspaceId],
  );

  const turnMatchesView = Boolean(activeTurn && activeTurn.conversationId === conversationId);
  const hasPeerTurn = Boolean(isRemote && !loading && turnMatchesView && activeTurn && !activeTurn.self);
  const peerStreaming = Boolean(isRemote && !loading && (hasPeerTurn || queue.length > 0));

  const displayMessages = useMemo<AgentChatMessage[]>(
    () => (isRemote ? buildSharedDisplayMessages(messages, activeTurn, hasPeerTurn, queue) : (messages as AgentChatMessage[])),
    [activeTurn, hasPeerTurn, isRemote, messages, queue],
  );

  if (!isRemote) {
    return {
      chatRoomActive: false,
      activeTurn: null,
      queue: [],
      typingPeers: [],
      displayMessages: messages as AgentChatMessage[],
      peerStreaming: false,
      cancelQueued,
      onSubmit,
      onKeyDown,
    };
  }

  return {
    chatRoomActive: supported,
    activeTurn,
    queue,
    typingPeers,
    displayMessages,
    peerStreaming,
    cancelQueued,
    onSubmit: wrappedOnSubmit,
    onKeyDown,
  };
}
