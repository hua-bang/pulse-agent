import type { RemoteVpsShareRole } from '../../../../shared/api/remote-vps';
import { randomUuid } from '../../utils/randomUuid';

export interface WebHostAuthSession {
  /** Normalized base URL without trailing slash (e.g. `https://vps.ts.net` or `http://127.0.0.1:4770`). */
  endpoint: string;
  /** Raw VPS admin token or scoped share token. */
  token: string;
  /** Role returned by `/v1/meta` (`admin`, `collaborator`, `editor`, `viewer`). */
  role: 'admin' | RemoteVpsShareRole;
  /** Present when authenticated with a scoped share token. */
  workspaceId?: string;
  workspaceName?: string;
  shareLabel?: string;
  version?: string;
  generation?: string;
  multiplexedEvents?: boolean;
  senderName: string;
  clientId: string;
}

export interface WebHostStoredCredentials {
  endpoint: string;
  token: string;
  senderName?: string;
  workspaceName?: string;
}

export interface WebHostSavedWorkspace {
  workspaceId: string;
  workspaceName?: string;
  shareLabel?: string;
  endpoint: string;
  token: string;
  senderName?: string;
}

export interface WebHostOwnedDevice {
  endpoint: string;
  token: string;
  label?: string;
  senderName?: string;
  lastUsedAt?: number;
}

export interface WebHostPendingNav {
  workspaceId: string;
  chatScope: 'workspace';
  tab?: 'chat' | 'cards' | 'canvas';
}

export const WEB_HOST_STORAGE_KEY = 'pulse.webHost.auth.v1';
export const WEB_HOST_PRIMARY_KEY = 'pulse.webHost.primaryHost.v1';
export const WEB_HOST_OWNED_HOSTS_KEY = 'pulse.webHost.ownedHosts.v1';
export const WEB_HOST_WORKSPACES_KEY = 'pulse.webHost.workspaces.v1';
export const WEB_HOST_CLIENT_ID_KEY = 'pulse.webHost.clientId.v1';
export const WEB_HOST_ACTIVE_WS_KEY = 'pulse.webHost.activeWorkspace.v1';
export const WEB_HOST_PENDING_NAV_KEY = 'pulse.webHost.pendingNav.v1';

export function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4770';
  }
  return trimmed;
}

export function getOrCreateWebClientId(): string {
  try {
    const existing = window.localStorage.getItem(WEB_HOST_CLIENT_ID_KEY)?.trim();
    if (existing) return existing;
    const created = `web-${randomUuid().slice(0, 12)}`;
    window.localStorage.setItem(WEB_HOST_CLIENT_ID_KEY, created);
    return created;
  } catch {
    return `web-${Date.now().toString(36)}`;
  }
}

/** The H5 shell asks the app to create, select, or join a workspace with these events. */
export const H5_CREATE_WORKSPACE_EVENT = 'pulse-h5-create-workspace';
export const H5_SELECT_WORKSPACE_EVENT = 'pulse-h5-select-workspace';
export interface H5WorkspaceSelection {
  id: string;
  confirmed?: boolean;
}
export const H5_JOIN_SHARED_EVENT = 'pulse-h5-join-shared';
/** The app reports the created workspace id back to the H5 shell. */
export const H5_WORKSPACE_CREATED_EVENT = 'pulse-h5-workspace-created';
/** The H5 shell asks the app to enter or leave the full-page global Agent chat route. */
export const H5_OPEN_GLOBAL_CHAT_EVENT = 'pulse-h5-open-global-chat';
export const H5_CHAT_HEADER_CHANGE = 'pulse-h5-chat-header-change';
export const H5_OPEN_SESSION_EVENT = 'pulse-h5-open-session';
export const H5_EXIT_GLOBAL_CHAT_EVENT = 'pulse-h5-exit-global-chat';
export const H5_FOCUS_NODE_EVENT = 'pulse-h5-focus-node';
export const H5_FULLSCREEN_NODE_EVENT = 'pulse-h5-fullscreen-node';
export const H5_OPEN_NODE_SHEET_EVENT = 'pulse-h5-open-node-sheet';
export const H5_CANVAS_ZOOM_EVENT = 'pulse-h5-canvas-zoom';
export type H5CanvasZoomAction = 'zoom-in' | 'zoom-out' | 'fit-all' | 'reset-100';
export const H5_ASK_NODE_EVENT = 'pulse-h5-ask-node';
export const H5_SEND_PROMPT_EVENT = 'pulse-h5-send-prompt';
export const H5_COMPOSER_READY_EVENT = 'pulse-h5-composer-ready';
export interface H5NodeRequest {
  workspaceId: string;
  nodeId: string;
  accepted: boolean;
}
export interface H5PromptRequest {
  workspaceId: string;
  sessionId: string;
  prompt: string;
  accepted: boolean;
}
