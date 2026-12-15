import type { AgySessionBaseline, AgySessionsApi } from '../../../../../shared/api/agy-sessions';
import { randomUuid } from '../../../utils/randomUuid';

const CAPTURE_FAST_POLL_MS = 1_000;
const CAPTURE_FAST_ATTEMPTS = 30;
const CAPTURE_SLOW_POLL_MS = 5_000;
const CAPTURE_SLOW_MAX_ATTEMPTS = 1_440; // Up to ~2 hours while PTY stays open before first turn.

export interface PreparedAgySessionCapture {
  baseline: AgySessionBaseline | null;
  hookInstalled: boolean;
}

export interface AgySessionCaptureHandle {
  cancel: () => void;
  checkOnce: () => Promise<void>;
}

interface AgySessionCaptureOptions {
  api: AgySessionsApi;
  token?: string;
  hookInstalled?: boolean;
  baseline: AgySessionBaseline | null;
  launchStartedAt: number;
  cwd?: string;
  workspaceId?: string;
  onCaptured: (sessionId: string) => void;
}

export const makeAgyCaptureToken = (): string =>
  `agy_${randomUuid().replace(/-/g, '')}`;

export const prepareAgySessionCapture = async (
  api: AgySessionsApi | undefined,
  params: { cwd?: string; workspaceId?: string },
): Promise<PreparedAgySessionCapture> => {
  if (!api) return { baseline: null, hookInstalled: false };
  const result = await api.prepare(params).catch(() => null);
  if (!result?.ok) return { baseline: null, hookInstalled: false };
  return {
    baseline: result.baseline ?? null,
    hookInstalled: Boolean(result.hook?.installed),
  };
};

/**
 * Binds a newly launched interactive AGY CLI to its conversation ID.
 * - Plan B (authoritative): when the env-gated SessionStart hook is installed,
 *   polls strictly by this launch's token so an idle node waiting for its first
 *   turn can never steal a sibling node's conversation.
 * - Plan A (zero-config fallback): only used when the hook could not be installed;
 *   checks cwd-verified `last_conversations.json` changes against the baseline.
 *
 * Because AGY's SessionStart hook fires before the first model invocation (which may happen
 * minutes after launching an empty TUI), polling continues at a low cadence after the initial
 * fast window and also exposes `checkOnce()` for an immediate check on PTY exit.
 */
export const startAgySessionCapture = ({
  api,
  token,
  hookInstalled = false,
  baseline,
  launchStartedAt,
  cwd,
  workspaceId,
  onCaptured,
}: AgySessionCaptureOptions): AgySessionCaptureHandle => {
  let cancelled = false;
  let captured = false;
  let diskAmbiguous = false;
  let attempts = 0;
  let inFlight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const allowDiskFallback = !(hookInstalled && token);

  const stopTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const finish = (sessionId?: string) => {
    stopTimer();
    if (!cancelled && !captured && sessionId) {
      captured = true;
      onCaptured(sessionId);
    }
  };

  const runProbe = async (): Promise<void> => {
    if (cancelled || captured) return;

    if (token) {
      const hookResult = await api.findByToken({ token, workspaceId }).catch(() => null);
      if (cancelled || captured) return;
      if (hookResult?.ok && hookResult.session?.id) {
        finish(hookResult.session.id);
        return;
      }
    }

    if (allowDiskFallback && baseline && !diskAmbiguous) {
      const diskResult = await api.detectNew({
        baselineIds: baseline.sessionIds,
        baselineLastConversationId: baseline.lastConversationId,
        launchStartedAtMs: launchStartedAt,
        cwd,
        workspaceId,
      }).catch(() => null);
      if (cancelled || captured) return;
      if (diskResult?.ok && diskResult.session?.id) {
        finish(diskResult.session.id);
        return;
      }
      if (diskResult?.ok && diskResult.ambiguous) {
        diskAmbiguous = true;
      }
    }
  };

  const checkOnce = (): Promise<void> => {
    if (cancelled || captured) return Promise.resolve();
    if (inFlight) return inFlight;
    const p = runProbe().finally(() => {
      if (inFlight === p) inFlight = null;
    });
    inFlight = p;
    return p;
  };

  const scheduleNext = () => {
    if (cancelled || captured) return;
    if (!token && (!allowDiskFallback || !baseline || diskAmbiguous)) return;
    const maxAttempts = CAPTURE_FAST_ATTEMPTS + CAPTURE_SLOW_MAX_ATTEMPTS;
    if (attempts >= maxAttempts) return;
    const delay = attempts < CAPTURE_FAST_ATTEMPTS ? CAPTURE_FAST_POLL_MS : CAPTURE_SLOW_POLL_MS;
    timer = setTimeout(() => {
      timer = null;
      attempts += 1;
      void checkOnce().finally(scheduleNext);
    }, delay);
  };

  scheduleNext();

  return {
    cancel: () => {
      cancelled = true;
      stopTimer();
    },
    checkOnce,
  };
};
