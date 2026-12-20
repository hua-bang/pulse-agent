import { hasPendingReference } from '../../utils/hasPendingReference';
import { isMobileWebViewport } from '../../../../../shared/canvasMotion';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEventHandler } from 'react';
import type {
  RemoteVpsChatRoomActiveTurn,
  RemoteVpsChatRoomQueuedItem,
  RemoteVpsChatRoomToolPreview,
} from '../../../../../../../shared/api/remote-vps';
import type { AgentChatMessage, ToolCallStatus } from '../../../../../types';
import { useAppShell } from '../../../../../shared/appShell';
import { setSelfSenderName } from '../../../../../shared/remotePresence';
import { useI18n } from '../../../../../i18n';
import { isImeComposing } from '../../../../../utils/ime';
import { requestConversationAttach } from '../../../runtime/conversationAttachRequest';
import { buildSharedDisplayMessages, findRunningToolName, toContentBlockPreviews, toToolPreviews } from './sharedChatRoomHelpers';
import type { AgentChatContentBlock } from '../../../../../../../shared/agent-chat';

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
  sendMessage: (message: string) => Promise<boolean> | boolean | void;
  clearInput: () => void;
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
  streamingTools,
  loading,
  input,
  mentionOpen,
  onSubmit,
  onKeyDown,
  sendMessage,
  clearInput,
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
  loadingRef.current = loading;
  const activeTurnRef = useRef(activeTurn);
  activeTurnRef.current = activeTurn;
  const reloadSessionRef = useRef(reloadSession);
  reloadSessionRef.current = reloadSession;
  const sendMessageRef = useRef(sendMessage);
  sendMessageRef.current = sendMessage;
  const claimingRef = useRef(false);
  const peerEndedWhileBusyRef = useRef(false);
  const heldTurnRef = useRef(false);
  const claimedConvIdRef = useRef<string | null>(null);

  const lastAssistantMsg = messages.length > 0 && messages[messages.length - 1].role === 'assistant'
    ? messages[messages.length - 1]
    : null;
  const lastUserMsg = (() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'user') return messages[i];
    }
    return null;
  })();
  const lastAssistant = lastAssistantMsg?.content ?? '';
  const latestTextRef = useRef(lastAssistant);
  latestTextRef.current = lastAssistant;
  const latestToolRef = useRef<string | undefined>(undefined);
  latestToolRef.current = findRunningToolName(streamingTools);
  const latestToolsRef = useRef<RemoteVpsChatRoomToolPreview[] | undefined>(undefined);
  latestToolsRef.current = toToolPreviews(streamingTools);
  const latestBlocksRef = useRef<AgentChatContentBlock[] | undefined>(undefined);
  latestBlocksRef.current = toContentBlockPreviews(lastAssistantMsg?.contentBlocks);
  const latestAttachmentsRef = useRef(lastUserMsg?.attachments);
  latestAttachmentsRef.current = lastUserMsg?.attachments && lastUserMsg.attachments.length > 0
    ? lastUserMsg.attachments
    : undefined;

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

  const tryClaimNext = useCallback(
    (nextQueue: RemoteVpsChatRoomQueuedItem[], waitReload?: Promise<unknown>) => {
      const api = window.canvasWorkspace?.remoteVps;
      if (!api?.claimChatRoom || !workspaceId || !conversationId) return;
      if (claimingRef.current || loadingRef.current) return;
      if (!nextQueue[0]?.self) return;
      claimingRef.current = true;
      void Promise.resolve(waitReload).catch(() => undefined).then(() => {
        window.setTimeout(() => {
          void api.claimChatRoom?.(workspaceId, conversationId, { popNext: true }).then((res) => {
            claimingRef.current = false;
            if (!res?.ok || !res.claimed || !res.nextItem) return;
            heldTurnRef.current = true;
            claimedConvIdRef.current = conversationId;
            if (res.activeTurn !== undefined) setActiveTurn(res.activeTurn);
            if (res.queue) setQueue(res.queue);
            void sendMessageRef.current(res.nextItem.message);
          }).catch(() => {
            claimingRef.current = false;
          });
        }, 120);
      });
    },
    [conversationId, workspaceId],
  );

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

    const syncRoomState = (reconcileMissedEnd: boolean) => {
      void api.getChatRoomState?.(workspaceId, conversationId).then((res) => {
        if (cancelled || !res) return;
        if (res.selfName) setSelfSenderName(workspaceId, res.selfName);
        if (res.fallback) {
          setSupported(false);
          return;
        }
        if (res.ok) {
          setActiveTurn(res.activeTurn);
          setQueue(res.queue);
          if (res.activeTurn?.runId && !res.activeTurn.self && !loadingRef.current) {
            requestConversationAttach(conversationId);
          }
          // Reload persisted history on wake/focus/reconnect so messages completed while SSE
          // was asleep or throttled (including idle peers and auto-woken worker relays) sync cleanly.
          if (reconcileMissedEnd && !res.activeTurn && !loadingRef.current) {
            void reloadSessionRef.current(conversationId);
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
      if (event.workspaceId !== workspaceId || event.conversationId !== conversationId) return;
      if (event.activeTurn) clearSettleTimer();
      setQueue(event.queue);
      if (event.typingPeers !== undefined) setTypingPeers(event.typingPeers);
      if (event.activeTurn?.runId && !event.activeTurn.self && !loadingRef.current) {
        requestConversationAttach(conversationId);
      }
      if (event.turnEnded) {
        let reloadPromise: Promise<unknown> | undefined;
        if (!event.endedBySelf && !loadingRef.current) {
          const r = reloadSessionRef.current(event.conversationId);
          if (r && typeof (r as Promise<unknown>).then === 'function') reloadPromise = r as Promise<unknown>;
          // Hold the last streamed peer bubble briefly until reloadSession finishes so the reply
          // does not flash away if the sender's final storage commit lands slightly after release.
          const endedTurn = activeTurnRef.current;
          if (event.activeTurn === null && endedTurn && !endedTurn.self && reloadPromise) {
            void reloadPromise.catch(() => undefined).finally(() => {
              if (!cancelled && activeTurnRef.current === endedTurn) setActiveTurn(null);
            });
          } else {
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
          if (!event.endedBySelf) {
            peerEndedWhileBusyRef.current = true;
          }
        }
        if (!event.activeTurn && event.queue[0]?.self) {
          tryClaimNext(event.queue, reloadPromise);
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
  }, [conversationId, isRemote, tryClaimNext, workspaceId]);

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
    const api = window.canvasWorkspace?.remoteVps;
    if (!isRemote || !supported || !workspaceId || !conversationId || !api?.streamChatRoom) return;

    if (!loading) {
      if (peerEndedWhileBusyRef.current) {
        peerEndedWhileBusyRef.current = false;
        void reloadSessionRef.current(conversationId);
      }
      if (heldTurnRef.current && (!claimedConvIdRef.current || claimedConvIdRef.current === conversationId)) {
        const releaseConvId = claimedConvIdRef.current ?? conversationId;
        heldTurnRef.current = false;
        claimedConvIdRef.current = null;
        void api.releaseChatRoom?.(workspaceId, releaseConvId).catch(() => undefined);
      }
      return;
    }

    if (claimedConvIdRef.current && claimedConvIdRef.current !== conversationId) {
      void api.releaseChatRoom?.(workspaceId, claimedConvIdRef.current).catch(() => undefined);
    }
    heldTurnRef.current = true;
    claimedConvIdRef.current = conversationId;
    let lastSent = '';
    let lastTool: string | undefined;
    let lastToolsSig = '';
    let lastBlocksSig = '';
    let lastPushAt = 0;

    const push = (force = false) => {
      const preview = latestTextRef.current.slice(-4000);
      const toolName = latestToolRef.current;
      const tools = latestToolsRef.current;
      const contentBlocks = latestBlocksRef.current;
      const attachments = latestAttachmentsRef.current;
      const toolsSig = tools ? JSON.stringify(tools) : '';
      const blocksSig = contentBlocks ? JSON.stringify(contentBlocks) : '';
      const now = Date.now();
      if (
        !force
        && preview === lastSent
        && toolName === lastTool
        && toolsSig === lastToolsSig
        && blocksSig === lastBlocksSig
        && now - lastPushAt < 8_000
      ) return;
      lastSent = preview;
      lastTool = toolName;
      lastToolsSig = toolsSig;
      lastBlocksSig = blocksSig;
      lastPushAt = now;
      void api.streamChatRoom?.(
        workspaceId,
        conversationId,
        preview,
        toolName,
        tools,
        contentBlocks,
        attachments,
      ).catch(() => undefined);
    };

    push(true);
    const timer = window.setInterval(() => push(false), 150);
    return () => window.clearInterval(timer);
  }, [conversationId, isRemote, loading, supported, workspaceId]);

  const wrappedOnSubmit = useCallback(async () => {
    if (hasPendingReference(editableRef?.current)) return false;
    const api = window.canvasWorkspace?.remoteVps;
    const trimmed = input.trim();
    if (!isRemote || !supported || !workspaceId || !conversationId || !trimmed || !api?.enqueueChatRoom) {
      return await onSubmit();
    }
    if (wasTypingRef.current) {
      wasTypingRef.current = false;
      void api.setChatRoomTyping?.(workspaceId, conversationId, false).catch(() => undefined);
    }
    const res = await api.enqueueChatRoom(workspaceId, conversationId, trimmed);
    if (res.fallback) return await onSubmit();
    if (res.forbidden) {
      notify({ tone: 'info', title: t('chatRoom.viewerReadOnly'), autoCloseMs: 2600 });
      return false;
    }
    if (res.activeTurn !== undefined) setActiveTurn(res.activeTurn);
    if (res.queue) setQueue(res.queue);
    if (res.claimed) {
      heldTurnRef.current = true;
      claimedConvIdRef.current = conversationId;
      try {
        const ok = await onSubmit();
        if (!ok && !loadingRef.current) {
          heldTurnRef.current = false;
          claimedConvIdRef.current = null;
          void api.releaseChatRoom?.(workspaceId, conversationId).catch(() => undefined);
        }
        return ok;
      } catch (error) {
        if (!loadingRef.current) {
          heldTurnRef.current = false;
          claimedConvIdRef.current = null;
          void api.releaseChatRoom?.(workspaceId, conversationId).catch(() => undefined);
        }
        throw error;
      }
    }
    clearInput();
    return true;
  }, [clearInput, conversationId, editableRef, input, isRemote, notify, onSubmit, supported, t, workspaceId]);

  const wrappedOnKeyDown = useCallback<KeyboardEventHandler<HTMLDivElement>>(
    (event) => {
      if (
        isRemote && supported && workspaceId && conversationId
        && !mentionOpen && input.trim() && !isMobileWebViewport() && event.key === 'Enter' && !event.shiftKey && !isImeComposing(event)
      ) {
        event.preventDefault();
        void wrappedOnSubmit();
        return;
      }
      onKeyDown(event);
    },
    [conversationId, input, isRemote, mentionOpen, onKeyDown, supported, workspaceId, wrappedOnSubmit],
  );

  const cancelQueued = useCallback(
    (itemId: string) => {
      const api = window.canvasWorkspace?.remoteVps;
      if (!api?.cancelChatRoomQueued || !workspaceId || !conversationId) return;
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
    onKeyDown: wrappedOnKeyDown,
  };
}
