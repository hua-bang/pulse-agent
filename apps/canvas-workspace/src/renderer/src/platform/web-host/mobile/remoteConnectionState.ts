import { WEB_HOST_PRIMARY_KEY, WEB_HOST_STORAGE_KEY } from '../types';
import { h5Copy } from './h5Copy';

export type RemoteConnectionStatus = 'connected' | 'reconnecting' | 'offline' | 'auth-expired';

const BANNER_ID = 'pulse-remote-connection-banner';
const sourceStates = new Map<string, RemoteConnectionStatus>();
const listeners = new Set<(status: RemoteConnectionStatus) => void>();
let currentStatus: RemoteConnectionStatus = 'connected';

function computeOverallStatus(): RemoteConnectionStatus {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
  for (const status of sourceStates.values()) {
    if (status === 'auth-expired') return 'auth-expired';
  }
  for (const status of sourceStates.values()) {
    if (status === 'offline') return 'offline';
  }
  for (const status of sourceStates.values()) {
    if (status === 'reconnecting') return 'reconnecting';
  }
  return 'connected';
}

function notifyIfChanged(): void {
  const next = computeOverallStatus();
  if (next === currentStatus) return;
  currentStatus = next;
  for (const listener of listeners) {
    try {
      listener(currentStatus);
    } catch {
      // Isolate listener errors.
    }
  }
}

/** Report connection state from a remote SSE/WS channel (canvas-sse, chat-room, pty). */
export function reportRemoteConnectionState(
  source: string,
  status: RemoteConnectionStatus,
): void {
  if (sourceStates.get(source) === status) return;
  sourceStates.set(source, status);
  notifyIfChanged();
}

function subscribeRemoteConnectionState(
  listener: (status: RemoteConnectionStatus) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Mounts a slim, non-intrusive status banner on Web/H5 whenever remote sync
 * is reconnecting, offline, or auth-expired, with a one-click reconnect action.
 */
export function mountRemoteConnectionBanner(): () => void {
  let banner = document.getElementById(BANNER_ID);
  if (!banner) {
    banner = document.createElement('div');
    banner.id = BANNER_ID;
    banner.className = 'pulse-remote-status-banner';
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');
    document.body.appendChild(banner);
  }

  const render = (status: RemoteConnectionStatus) => {
    if (!banner) return;
    if (status === 'connected') {
      banner.classList.remove('is-visible');
      banner.dataset.status = status;
      return;
    }
    banner.dataset.status = status;
    const copy = h5Copy();
    const message = status === 'auth-expired'
      ? copy.authExpired
      : status === 'offline'
        ? copy.offline
        : copy.reconnecting;
    // Reloading is safe for unsent chat text: the draft store flushes on pagehide.
    const actionLabel = status === 'auth-expired' ? copy.pairAgain : copy.refreshNow;
    banner.replaceChildren();

    const dot = document.createElement('span');
    dot.className = 'pulse-remote-status-banner__dot';
    dot.setAttribute('aria-hidden', 'true');

    const text = document.createElement('span');
    text.className = 'pulse-remote-status-banner__text';
    text.textContent = message;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pulse-remote-status-banner__action';
    btn.textContent = actionLabel;
    btn.addEventListener('click', () => {
      if (status === 'auth-expired') {
        try {
          localStorage.removeItem(WEB_HOST_STORAGE_KEY);
          localStorage.removeItem(WEB_HOST_PRIMARY_KEY);
        } catch {
          // ignore storage errors
        }
      }
      window.location.reload();
    });

    banner.append(dot, text, btn);
    banner.classList.add('is-visible');
  };

  const onNetworkChange = () => notifyIfChanged();
  window.addEventListener('online', onNetworkChange);
  window.addEventListener('offline', onNetworkChange);
  const langObserver =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          const current = computeOverallStatus();
          if (current !== 'connected') render(current);
        })
      : null;
  langObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  const unsubscribe = subscribeRemoteConnectionState(render);
  render(computeOverallStatus());

  return () => {
    unsubscribe();
    langObserver?.disconnect();
    window.removeEventListener('online', onNetworkChange);
    window.removeEventListener('offline', onNetworkChange);
    banner?.remove();
  };
}
