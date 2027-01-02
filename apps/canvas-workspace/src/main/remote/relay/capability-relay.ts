import type { ResolvedRemoteTarget } from '../client';
import { getRemoteCapabilityExecutor, type RemoteCapabilityExecutor } from './capability-port';

/**
 * Default read-only allowlist of desktop capabilities that a remote VPS
 * (`pulse-canvas` CLI or Web/H5 Agent via `vps-daemon` CapabilityRelay) may
 * invoke on a connected Pulse Canvas desktop client.
 *
 * High-risk capabilities (`host.renderer.eval`, `plugins.install`) are always
 * refused over remote relay even when optional write opt-in is enabled.
 */
export const ALLOWED_REMOTE_RELAY_CAPABILITIES = new Set<string>([
  'browser.page.read',
  'browser.page.selection',
  'browser.tabs.list',
  'browser.plugin-pages.list',
  'canvas.nodes.read',
  'canvas.nodes.search',
]);

/**
 * Interactive built-in browser capabilities that may be opted into over
 * CapabilityRelay (enabled automatically for loopback local-host on the same
 * Mac). Excludes unsafe eval (`browser.page.eval`, `host.renderer.eval`).
 */
export const REMOTE_BROWSER_CONTROL_CAPABILITIES = [
  'browser.tabs.open',
  'browser.tabs.activate',
  'browser.page.click',
  'browser.page.fill',
  'browser.page.press',
  'browser.page.scroll',
  'browser.page.wait_for',
] as const;

const NEVER_RELAYABLE_CAPABILITIES = new Set<string>([
  'host.renderer.eval',
  'plugins.install',
]);

interface RelayEventPayload {
  id?: string;
  workspaceId?: string;
  name?: string;
  input?: unknown;
}

export interface CapabilityRelaySubscriptionOptions {
  resolveExecutor?: () => RemoteCapabilityExecutor | null;
  reconnectDelayMs?: number;
  /** Abort and reconnect when no SSE bytes/heartbeats arrive within this window (default: 60s). */
  idleTimeoutMs?: number;
  /** Optional user-approved extra capabilities (never permits NEVER_RELAYABLE_CAPABILITIES). */
  extraAllowedCapabilities?: Iterable<string>;
}

const DEFAULT_RELAY_IDLE_TIMEOUT_MS = 60_000;
const MAX_RELAY_RECONNECT_DELAY_MS = 30_000;

function buildEffectiveAllowlist(extra?: Iterable<string>): Set<string> {
  const allowed = new Set<string>(ALLOWED_REMOTE_RELAY_CAPABILITIES);
  if (extra) {
    for (const cap of extra) {
      if (cap && !NEVER_RELAYABLE_CAPABILITIES.has(cap)) {
        allowed.add(cap);
      }
    }
  }
  return allowed;
}

async function postRelayResponse(
  target: ResolvedRemoteTarget,
  payload: {
    id: string;
    ok: boolean;
    value?: unknown;
    error?: { code: string; message: string; details?: unknown };
  },
): Promise<void> {
  await fetch(`${target.endpoint}/v1/runtime/relay/respond`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${target.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  }).catch(() => undefined);
}

async function handleRelayEvent(
  target: ResolvedRemoteTarget,
  eventName: string,
  rawData: string,
  resolveExecutor: () => RemoteCapabilityExecutor | null,
  allowedCapabilities: ReadonlySet<string>,
): Promise<void> {
  let payload: RelayEventPayload;
  try {
    payload = JSON.parse(rawData) as RelayEventPayload;
  } catch {
    return;
  }
  const id = typeof payload.id === 'string' ? payload.id : '';
  if (!id) return;

  const executor = resolveExecutor();
  if (!executor) {
    await postRelayResponse(target, {
      id,
      ok: false,
      error: {
        code: 'runtime_unreachable',
        message: 'Desktop capability runtime is not initialized.',
      },
    });
    return;
  }

  if (eventName === 'capability_list') {
    try {
      const descriptors = executor
        .list()
        .filter((item) => allowedCapabilities.has(item.name));
      await postRelayResponse(target, { id, ok: true, value: descriptors });
    } catch (err) {
      await postRelayResponse(target, {
        id,
        ok: false,
        error: {
          code: 'runtime_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
    return;
  }

  if (eventName === 'capability_call') {
    const name = typeof payload.name === 'string' ? payload.name : '';
    const requestedWorkspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId : '';

    if (!allowedCapabilities.has(name)) {
      await postRelayResponse(target, {
        id,
        ok: false,
        error: {
          code: 'capability_forbidden',
          message: `Capability "${name}" is not allowed over remote VPS relay.`,
        },
      });
      return;
    }

    const isWildcardTarget = target.remoteWorkspaceId === '*';
    if (!isWildcardTarget && requestedWorkspaceId !== target.remoteWorkspaceId) {
      await postRelayResponse(target, {
        id,
        ok: false,
        error: {
          code: 'capability_forbidden',
          message: `Remote relay is scoped to workspace "${target.remoteWorkspaceId}".`,
        },
      });
      return;
    }
    if (isWildcardTarget && !requestedWorkspaceId) {
      await postRelayResponse(target, {
        id,
        ok: false,
        error: {
          code: 'capability_forbidden',
          message: 'Remote relay call requires a non-empty workspaceId.',
        },
      });
      return;
    }

    let effectiveWorkspaceId = isWildcardTarget ? requestedWorkspaceId : target.workspaceId;
    if (effectiveWorkspaceId === '__global_chat__' && name.startsWith('browser.')) {
      const activeDockWorkspaceId = executor.getActiveDockWorkspaceId?.().trim();
      if (activeDockWorkspaceId) effectiveWorkspaceId = activeDockWorkspaceId;
    }

    try {
      const result = await executor.call(name, payload.input ?? {}, effectiveWorkspaceId);
      if (result.ok) {
        await postRelayResponse(target, { id, ok: true, value: result.value });
      } else {
        await postRelayResponse(target, { id, ok: false, error: result.error });
      }
    } catch (err) {
      await postRelayResponse(target, {
        id,
        ok: false,
        error: {
          code: 'runtime_error',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }
}

/**
 * Maintain a persistent outbound SSE relay connection to `vps-daemon` for a bound
 * VPS workspace so `pulse-canvas` CLI and Web/H5 Agent on the VPS can invoke
 * allowed desktop capabilities (such as `browser.page.read`) without SSH `-R`.
 */
export function startRemoteCapabilityRelay(
  target: ResolvedRemoteTarget,
  options: CapabilityRelaySubscriptionOptions = {},
): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveFailures = 0;
  const baseReconnectDelayMs = options.reconnectDelayMs ?? 2_000;
  const maxReconnectDelayMs = Math.max(baseReconnectDelayMs, MAX_RELAY_RECONNECT_DELAY_MS);
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_RELAY_IDLE_TIMEOUT_MS;
  const resolveExecutor = options.resolveExecutor ?? getRemoteCapabilityExecutor;
  const allowedCapabilities = buildEffectiveAllowlist(options.extraAllowedCapabilities);

  const connect = async (): Promise<void> => {
    if (stopped) return;
    const attemptController = new AbortController();
    controller = attemptController;
    const url = `${target.endpoint}/v1/runtime/relay/events?workspaceId=${encodeURIComponent(
      target.remoteWorkspaceId,
    )}`;

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const armWatchdog = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (idleTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => attemptController.abort(), idleTimeoutMs);
      idleTimer.unref?.();
    };

    try {
      armWatchdog();
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${target.token}`,
          Accept: 'text/event-stream',
        },
        signal: attemptController.signal,
      });

      if (!res.ok || !res.body) {
        // 403 (viewer/editor share role) or 404 (older daemon) — do not spin tightly.
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          return;
        }
        throw new Error(`Capability relay HTTP ${res.status}`);
      }

      consecutiveFailures = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!stopped) {
        armWatchdog();
        const { done, value } = await reader.read();
        if (done) break;
        armWatchdog();
        buffer += decoder.decode(value, { stream: true });

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);

          let eventName = 'message';
          const dataLines: string[] = [];
          for (const rawLine of frame.split('\n')) {
            const line = rawLine.replace(/\r$/, '');
            if (!line || line.startsWith(':')) continue;
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (dataLines.length > 0 && (eventName === 'capability_list' || eventName === 'capability_call')) {
            void handleRelayEvent(
              target,
              eventName,
              dataLines.join('\n'),
              resolveExecutor,
              allowedCapabilities,
            );
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Reconnect below unless explicitly stopped.
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (controller === attemptController) controller = null;
    }

    if (!stopped) {
      const delay = Math.min(
        maxReconnectDelayMs,
        baseReconnectDelayMs * 2 ** Math.min(consecutiveFailures, 4),
      );
      consecutiveFailures += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connect();
      }, delay);
      reconnectTimer.unref?.();
    }
  };

  void connect();

  return () => {
    stopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    controller?.abort();
    controller = null;
  };
}
