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
import { buildSharedDisplayMessages, findRunningToolName, toToolPreviews } from './sharedChatRoomHelpers';

interface UseSharedChatRoomOptions {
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
  noteOnly: boolean;
  toggleNoteOnly: () => void;
  displayMessages: AgentChatMessage[];
  /** True when a peer's turn or queued turn is active in this conversation while local loading is false. */
  peerStreaming: boolean;
  cancelQueued: (itemId: string) => void;
  onSubmit: () => Promise<boolean>;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
}

/**
 * Coordinates multi-human x single-agent turns on shared remote VPS workspaces.
 * For local (non-remote) canvases this hook is a complete no-op and returns
 * the original `onSubmit` and `onKeyDown` handlers untouched.
 */
export function useSharedChatRoom({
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
  const [noteOnly, setNoteOnly] = useState(false);

  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const reloadSessionRef = useRef(reloadSession);
  reloadSessionRef.current = reloadSession;
  const sendMessageRef = useRef(sendMessage);
  sendMessageRef.current = sendMessage;
  const claimingRef = useRef(false);
  const peerEndedWhileBusyRef = useRef(false);
  const heldTurnRef = useRef(false);
  const claimedConvIdRef = useRef<string | null>(null);

  const lastAssistant = messages.length > 0 && messages[messages.length - 1].role === 'assistant'
    ? messages[messages.length - 1].content
    : '';
  const latestTextRef = useRef(lastAssistant);
  latestTextRef.current = lastAssistant;
  const latestToolRef = useRef<string | undefined>(undefined);
  latestToolRef.current = findRunningToolName(streamingTools);
  const latestToolsRef = useRef<RemoteVpsChatRoomToolPreview[] | undefined>(undefined);
  latestToolsRef.current = toToolPreviews(streamingTools);

  // Detect whether this workspace is backed by a remote VPS. Local canvases stay false (no-op).
  useEffect(() => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.getConfig || !workspaceId) {
      setIsRemote((prev) => (prev ? false : prev));
      return;
    }
    let cancelled = false;
    void api.getConfig(workspaceId).then((res) => {
      if (!cancelled) setIsRemote(Boolean(res.ok && res.config));
    }).catch(() => {
      if (!cancelled) setIsRemote(false);
    });
    return () => {
      cancelled = true;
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

  // Subscribe to VPS chat-room SSE stream and load initial room state.
  useEffect(() => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!isRemote || !workspaceId || !conversationId || !api?.subscribeChatRoom || !api?.onChatRoomEvent) {
      setActiveTurn((prev) => (prev === null ? prev : null));
      setQueue((prev) => (prev.length === 0 ? prev : []));
      setTypingPeers((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let cancelled = false;
    setSupported(true);
    setActiveTurn((prev) => (prev === null ? prev : null));
    setQueue((prev) => (prev.length === 0 ? prev : []));
    setTypingPeers((prev) => (prev.length === 0 ? prev : []));

    void api.subscribeChatRoom(workspaceId);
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
      }
    }).catch(() => undefined);

    const unsubscribe = api.onChatRoomEvent((event) => {
      if (cancelled) return;
      // Only this exact conversation: another session's turn must never stream into this view.
      if (event.workspaceId !== workspaceId || event.conversationId !== conversationId) return;
      setActiveTurn(event.activeTurn);
      setQueue(event.queue);
      if (event.typingPeers !== undefined) setTypingPeers(event.typingPeers);
      // A daemon-run peer turn can be followed live instead of through the preview.
      if (event.activeTurn?.runId && !event.activeTurn.self && !loadingRef.current) {
        requestConversationAttach(conversationId);
      }
      if (event.turnEnded) {
        let reloadPromise: Promise<unknown> | undefined;
        if (!event.endedBySelf && !loadingRef.current) {
          const r = reloadSessionRef.current(event.conversationId);
          if (r && typeof (r as Promise<unknown>).then === 'function') reloadPromise = r as Promise<unknown>;
        } else if (!event.endedBySelf) {
          peerEndedWhileBusyRef.current = true;
        }
        if (!event.activeTurn && event.queue[0]?.self) {
          tryClaimNext(event.queue, reloadPromise);
        }
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
      void api.unsubscribeChatRoom?.(workspaceId);
    };
  }, [conversationId, isRemote, tryClaimNext, workspaceId]);

  // Throttled typing indicator while drafting a message on a shared workspace.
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

  // Outbound ~150ms streaming frames while this client is running + release on completion/unmount.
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

    // If a new sessionId was created mid-turn (workspaceId -> sessionId), release the placeholder lease.
    if (claimedConvIdRef.current && claimedConvIdRef.current !== conversationId) {
      const prevConvId = claimedConvIdRef.current;
      void api.releaseChatRoom?.(workspaceId, prevConvId).catch(() => undefined);
    }
    heldTurnRef.current = true;
    claimedConvIdRef.current = conversationId;
    let lastSent = '';
    let lastTool: string | undefined;
    let lastToolsSig = '';
    let lastPushAt = 0;

    const push = (force = false) => {
      const preview = latestTextRef.current.slice(-4000);
      const toolName = latestToolRef.current;
      const tools = latestToolsRef.current;
      const toolsSig = tools ? JSON.stringify(tools) : '';
      const now = Date.now();
      if (!force && preview === lastSent && toolName === lastTool && toolsSig === lastToolsSig && now - lastPushAt < 8_000) return;
      lastSent = preview;
      lastTool = toolName;
      lastToolsSig = toolsSig;
      lastPushAt = now;
      void api.streamChatRoom?.(workspaceId, conversationId, preview, toolName, tools).catch(() => undefined);
    };

    push(true);
    const timer = window.setInterval(() => push(false), 150);
    return () => {
      window.clearInterval(timer);
    };
  }, [conversationId, isRemote, loading, supported, workspaceId]);

  const toggleNoteOnly = useCallback(() => {
    setNoteOnly((prev) => !prev);
  }, []);

  const wrappedOnSubmit = useCallback(async () => {
    const api = window.canvasWorkspace?.remoteVps;
    const trimmed = input.trim();
    if (!isRemote || !supported || !workspaceId || !conversationId || !trimmed) {
      return await onSubmit();
    }
    if (wasTypingRef.current) {
      wasTypingRef.current = false;
      void api?.setChatRoomTyping?.(workspaceId, conversationId, false).catch(() => undefined);
    }
    if (noteOnly && api?.sendChatRoomNote) {
      const res = await api.sendChatRoomNote(workspaceId, conversationId, trimmed);
      if (res.forbidden) {
        notify({ tone: 'info', title: t('chatRoom.viewerReadOnly'), autoCloseMs: 2600 });
        return false;
      }
      if (res.ok) {
        clearInput();
        void reloadSessionRef.current();
        return true;
      }
      return false;
    }
    if (!api?.enqueueChatRoom) {
      return await onSubmit();
    }
    const res = await api.enqueueChatRoom(workspaceId, conversationId, trimmed);
    if (res.fallback) {
      return await onSubmit();
    }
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
  }, [clearInput, conversationId, input, isRemote, noteOnly, notify, onSubmit, supported, t, workspaceId]);

  const wrappedOnKeyDown = useCallback<KeyboardEventHandler<HTMLDivElement>>(
    (event) => {
      if (
        isRemote
        && supported
        && workspaceId
        && conversationId
        && !mentionOpen
        && input.trim()
        && event.key === 'Enter'
        && !event.shiftKey
        && !isImeComposing(event)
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
      noteOnly: false,
      toggleNoteOnly,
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
    noteOnly,
    toggleNoteOnly,
    displayMessages,
    peerStreaming,
    cancelQueued,
    onSubmit: wrappedOnSubmit,
    onKeyDown: wrappedOnKeyDown,
  };
}
