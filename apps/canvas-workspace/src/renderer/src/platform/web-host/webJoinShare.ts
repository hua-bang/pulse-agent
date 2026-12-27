import type { RemoteVpsApi } from '../../../../shared/api/remote-vps';
import {
  parseInviteInput,
  saveWebHostCredentials,
  upsertSavedWebWorkspace,
  verifyWebHostCredentials,
} from './authGate';
import { WEB_HOST_ACTIVE_WS_KEY, normalizeEndpoint, type WebHostAuthSession } from './types';

type JoinShareResult = Awaited<ReturnType<RemoteVpsApi['joinShare']>>;

export interface WebJoinShareDeps {
  reload: () => void;
  setActiveWorkspace: (workspaceId: string) => void;
  verify: typeof verifyWebHostCredentials;
}

const browserDeps: WebJoinShareDeps = {
  reload: () => window.location.reload(),
  setActiveWorkspace: (workspaceId) => {
    try {
      window.localStorage.setItem(WEB_HOST_ACTIVE_WS_KEY, workspaceId);
    } catch {
      // Ignore storage errors; the reload still opens the session.
    }
  },
  verify: verifyWebHostCredentials,
};

/** The page reloads into the joined workspace, so the dialog keeps its busy state. */
const untilReload = (): Promise<JoinShareResult> => new Promise(() => {});

/**
 * Join a shared canvas from the in-app dialog. Web saves each joined workspace's
 * credentials in localStorage so users can keep and switch between multiple
 * shared canvases in the sidebar.
 */
export async function joinShareFromWeb(
  session: WebHostAuthSession,
  inviteCode: string,
  deps: WebJoinShareDeps = browserDeps,
): Promise<JoinShareResult> {
  const en = typeof document === 'undefined' || !document.documentElement.lang || document.documentElement.lang.toLowerCase().startsWith('en');
  const invite = parseInviteInput(inviteCode);
  if (!invite.token) {
    return { ok: false, error: en ? 'The invite code has no token.' : '邀请码中缺少访问令牌。' };
  }
  const endpoint = normalizeEndpoint(invite.endpoint || session.endpoint);
  const sameDaemon = endpoint === normalizeEndpoint(session.endpoint);

  // An admin on the same daemon already sees every workspace there.
  if (sameDaemon && session.role === 'admin' && invite.workspaceId) {
    deps.setActiveWorkspace(invite.workspaceId);
    deps.reload();
    return untilReload();
  }
  if (sameDaemon && invite.token === session.token) {
    return { ok: false, error: en ? 'You have already joined this canvas.' : '你已加入该画布。' };
  }

  const nextCreds = {
    endpoint,
    token: invite.token,
    senderName: session.senderName,
    ...(invite.workspaceName ? { workspaceName: invite.workspaceName } : {}),
  };
  const verified = await deps.verify(nextCreds);
  if (!verified.ok) {
    return { ok: false, error: verified.error };
  }

  // Keep the current workspace in the saved list before switching.
  if (session.workspaceId) {
    upsertSavedWebWorkspace({
      workspaceId: session.workspaceId,
      ...(session.workspaceName ? { workspaceName: session.workspaceName } : {}),
      ...(session.shareLabel ? { shareLabel: session.shareLabel } : {}),
      endpoint: normalizeEndpoint(session.endpoint),
      token: session.token,
      senderName: session.senderName,
    });
  }

  const joinedWorkspaceId = verified.session.workspaceId || invite.workspaceId;
  if (joinedWorkspaceId) {
    upsertSavedWebWorkspace({
      workspaceId: joinedWorkspaceId,
      ...(verified.session.workspaceName || invite.workspaceName
        ? { workspaceName: verified.session.workspaceName || invite.workspaceName }
        : {}),
      ...(verified.session.shareLabel ? { shareLabel: verified.session.shareLabel } : {}),
      endpoint: verified.session.endpoint,
      token: verified.session.token,
      senderName: verified.session.senderName,
    });
    deps.setActiveWorkspace(joinedWorkspaceId);
  }

  saveWebHostCredentials({
    ...nextCreds,
    ...(verified.session.workspaceName ? { workspaceName: verified.session.workspaceName } : {}),
  });
  deps.reload();
  return untilReload();
}
