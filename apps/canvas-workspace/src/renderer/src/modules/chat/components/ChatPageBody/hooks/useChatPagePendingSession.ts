import { useCallback, useEffect, useRef } from 'react';

interface Options {
  handleLoadSession: (sessionId: string) => Promise<boolean | undefined>;
  /** Abandon this surface's UI lease on any streaming run before switching threads. */
  onAbandonCurrentTurn?: () => void;
  onJumpToSession?: (session: { sessionId: string; workspaceId: string }) => void;
  onSessionConsumed: (intentId: number, loaded: boolean) => void;
  pendingSessionId: string | null;
  pendingSessionIntentId: number | null;
  retrySession: () => Promise<void>;
  sessionStoreId: string;
}

export const useChatPagePendingSession = ({
  handleLoadSession,
  onAbandonCurrentTurn,
  onJumpToSession,
  onSessionConsumed,
  pendingSessionId,
  pendingSessionIntentId,
  retrySession,
  sessionStoreId,
}: Options) => {
  const failedIntentRef = useRef<{ sessionId: string; workspaceId: string } | null>(null);
  const abandonRef = useRef(onAbandonCurrentTurn);
  abandonRef.current = onAbandonCurrentTurn;
  const loadSessionRef = useRef(handleLoadSession);
  loadSessionRef.current = handleLoadSession;
  const consumedRef = useRef(onSessionConsumed);
  consumedRef.current = onSessionConsumed;

  useEffect(() => {
    if (pendingSessionId === null || pendingSessionIntentId === null) return;
    const intent = { sessionId: pendingSessionId, workspaceId: sessionStoreId };
    failedIntentRef.current = null;
    // Switching conversations while a run streams: drop the UI lease so the
    // surface stops tracking the old run (it continues main-side,
    // session-anchored) and the newly shown conversation can send immediately.
    abandonRef.current?.();
    let cancelled = false;
    const finish = (loaded: boolean) => {
      if (cancelled) return;
      failedIntentRef.current = loaded ? null : intent;
      consumedRef.current(pendingSessionIntentId, loaded);
      if (!loaded && typeof __PULSE_WEB_HOST__ !== 'undefined' && __PULSE_WEB_HOST__) {
        window.dispatchEvent(new CustomEvent('pulse-h5-session-failed', { detail: intent }));
      }
    };
    void loadSessionRef.current(pendingSessionId).then(result => finish(result !== false), () => finish(false));
    return () => { cancelled = true; };
  }, [pendingSessionId, pendingSessionIntentId, sessionStoreId]);

  return useCallback(async () => {
    const failedIntent = failedIntentRef.current;
    if (failedIntent && onJumpToSession) {
      onJumpToSession(failedIntent);
      return;
    }
    await retrySession();
  }, [onJumpToSession, retrySession]);
};
