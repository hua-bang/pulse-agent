import type { RemoteVpsApi } from '../../../../shared/api/remote-vps';
import { parseInviteInput, saveWebHostCredentials } from './authGate';
import { WEB_HOST_ACTIVE_WS_KEY, normalizeEndpoint, type WebHostAuthSession } from './types';

type JoinShareResult = Awaited<ReturnType<RemoteVpsApi['joinShare']>>;

export interface WebJoinShareDeps {
  confirm: (message: string) => boolean;
  reload: () => void;
  setActiveWorkspace: (workspaceId: string) => void;
}

const browserDeps: WebJoinShareDeps = {
  confirm: (message) => window.confirm(message),
  reload: () => window.location.reload(),
  setActiveWorkspace: (workspaceId) => {
    try {
      window.localStorage.setItem(WEB_HOST_ACTIVE_WS_KEY, workspaceId);
    } catch {
      // Ignore storage errors; the reload still opens the session.
    }
  },
};

/** The page reloads into the joined workspace, so the dialog keeps its busy state. */
const untilReload = (): Promise<JoinShareResult> => new Promise(() => {});

/**
 * Join a shared canvas from the in-app dialog. Web keeps one credential at a
 * time, so a join either opens a workspace this session can already read, or
 * replaces the session with the invite's token after the user confirms.
 */
export async function joinShareFromWeb(
  session: WebHostAuthSession,
  inviteCode: string,
  deps: WebJoinShareDeps = browserDeps,
): Promise<JoinShareResult> {
  const invite = parseInviteInput(inviteCode);
  if (!invite.token) return { ok: false, error: 'The invite code has no token.' };
  const endpoint = normalizeEndpoint(invite.endpoint || session.endpoint);
  const sameDaemon = endpoint === normalizeEndpoint(session.endpoint);

  // An admin on the same daemon already sees every workspace there.
  if (sameDaemon && session.role === 'admin' && invite.workspaceId) {
    deps.setActiveWorkspace(invite.workspaceId);
    deps.reload();
    return untilReload();
  }
  if (sameDaemon && invite.token === session.token) {
    return { ok: false, error: 'You have already joined this canvas.' };
  }

  const confirmed = deps.confirm(
    'Web keeps one sign-in at a time. Joining this canvas signs you out of the current one. Continue?',
  );
  if (!confirmed) return { ok: false, error: 'Join canceled.' };
  saveWebHostCredentials({
    endpoint,
    token: invite.token,
    senderName: session.senderName,
    ...(invite.workspaceName ? { workspaceName: invite.workspaceName } : {}),
  });
  deps.reload();
  return untilReload();
}
