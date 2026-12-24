import { openRemoteStorage } from '@pulse-coder/storage/remote';
import { GLOBAL_CHAT_STORE_ID } from '../../../../../shared/agent-chat';
import type { MobileWorkspaceFolder, MobileWorkspaceItem } from '../mobileCardsRender';
import { setMobileChatTitle } from '../mobileChatUx';
import { openMobileDrawer, type MobileDrawerOptions } from '../mobileDrawer';
import { openCreateWorkspaceSheet } from '../mobileQuickActions';
import { handlePrimaryHostDrawerAction, readOwnedHosts, renderPrimaryHostDrawerHtml } from '../primaryHost';
import { H5_CREATE_WORKSPACE_EVENT, H5_JOIN_SHARED_EVENT, type WebHostAuthSession } from '../types';
import { readSavedWebWorkspaces } from '../webWorkspaceList';
import { bindChatContinuity, hideH5Toast } from './chatContinuity';
import { queryChatDrafts } from './chatDraftBridge';
import { showH5ActionToast } from './h5SafeDelete';
import { h5Copy, isEnglishUi } from './h5Copy';
import type { PageSession } from './taskReturn';
import type { MobileApi } from './workspaceSwitch';

type Inherited = 'onSelectWorkspace' | 'onToday' | 'onOpenMenu' | 'sessionState';

interface Options extends Pick<MobileDrawerOptions, Inherited> {
  manifest: () => { workspaces: MobileWorkspaceItem[]; folders: MobileWorkspaceFolder[] } | null;
  refreshWorkspaces: () => Promise<void>;
  current: () => {
    activeWorkspaceId: string;
    peerCount: number;
    storeId?: string;
    page?: PageSession;
  };
  cancelMention: () => void;
  openChat: (page?: PageSession) => void;
}

export function bindSessionDrawer(host: HTMLElement, api: MobileApi, session: WebHostAuthSession, opts: Options) {
  let dismiss: (() => void) | undefined;
  const close = () => dismiss?.();
  // Draft notices and draft recovery navigate the same way as picking a recent chat.
  const continuity = bindChatContinuity(opts.openChat);
  const desktop = () => {
    if (window.innerWidth > 768) close();
  };
  window.addEventListener('resize', desktop);

  /** The topbar truncates long titles on narrow screens; the drawer shows them in full. */
  function currentChat() {
    if (document.documentElement.dataset.pulseH5Tab !== 'chat') return undefined;
    const title = host.querySelector('[data-h5-chat-topbar] [data-h5-chat-title]')?.textContent?.trim();
    const scope = host.querySelector('[data-h5-chat-topbar] [data-h5-chat-scope-label]')?.textContent?.trim();
    return title && scope ? { title, scope } : undefined;
  }

  function removeWorkspace(id: string, name: string) {
    const copy = h5Copy();
    const failed = () => showH5ActionToast(copy.removeFailed(name), {
      label: copy.retry,
      onAction: () => removeWorkspace(id, name),
    });
    const removal = api.remoteVps?.removeConfig?.(id);
    if (!removal) return failed();
    void removal.then((result) => {
      if (!result?.ok) return failed();
      showH5ActionToast(copy.removed(name));
      void opts.refreshWorkspaces();
    }, failed);
  }

  function open(query = '') {
    close();
    hideH5Toast();
    opts.cancelMention();
    const manifest = opts.manifest();
    const workspaces = (manifest?.workspaces ?? []).filter(item =>
      !session.workspaceId || item.id === session.workspaceId || api.requiresSignIn?.(item.id));
    const current = opts.current();
    const inChat = document.documentElement.dataset.pulseH5Tab === 'chat';
    const createChat = inChat && session.role !== 'viewer'
      ? host.querySelector<HTMLButtonElement>('[data-h5-action="chat-new"]')
      : null;
    const storeId = inChat ? current.storeId : current.activeWorkspaceId;
    const canManage = session.role === 'admin' && !session.workspaceId;
    const usesGlobalChat = session.role !== 'viewer';
    const copy = h5Copy();
    const globalLabel = document.documentElement.lang.startsWith('zh') ? '全局会话' : undefined;
    const local = (id: string) => !api.requiresSignIn?.(id) && (!session.workspaceId || session.workspaceId === id);
    const available = (id: string) => id === GLOBAL_CHAT_STORE_ID ||
      (local(id) && opts.manifest()?.workspaces.some(item => item.id === id));
    const scopeFor = (workspaceId: string) => workspaceId === GLOBAL_CHAT_STORE_ID
      ? { kind: 'global' as const }
      : { kind: 'workspace' as const, workspaceId };
    dismiss = openMobileDrawer({
      ...current,
      storeId,
      query,
      workspaces,
      folders: manifest?.folders,
      usesGlobalChat,
      globalLabel,
      isGlobalActive: storeId === GLOBAL_CHAT_STORE_ID,
      activeWorkspaceId: storeId ?? '',
      canCreateWorkspace: canManage,
      currentEndpoint: session.endpoint,
      savedWorkspaces: readSavedWebWorkspaces(),
      deviceLabels: inChat
        ? new Map(readOwnedHosts().map(host => [host.endpoint, host.label ?? '']))
        : undefined,
      primaryHostHtml: renderPrimaryHostDrawerHtml(session, inChat ? (isEnglishUi() ? 'en' : 'zh') : undefined),
      onPrimaryHostAction: action => handlePrimaryHostDrawerAction(action, message => showH5ActionToast(message), session),
      onNewChat: createChat && !createChat.disabled ? () => createChat.click() : undefined,
      onToday: opts.onToday,
      onOpenMenu: opts.onOpenMenu,
      onSelectGlobal: () => opts.openChat(),
      onSelectWorkspace: opts.onSelectWorkspace,
      onRemoveWorkspace: canManage ? id => {
        removeWorkspace(id, workspaces.find(item => item.id === id)?.name || copy.workspace);
      } : undefined,
      onCreateWorkspace: () => openCreateWorkspaceSheet({
        onCreate: name => window.dispatchEvent(new CustomEvent(H5_CREATE_WORKSPACE_EVENT, { detail: { name } })),
      }),
      onJoinShared: () => window.dispatchEvent(new CustomEvent(H5_JOIN_SHARED_EVENT)),
      retryManifest: manifest ? undefined : async (search, signal) => {
        await opts.refreshWorkspaces();
        if (!signal.aborted && host.isConnected) open(search.value);
      },
      scopes: usesGlobalChat ? [
        { id: GLOBAL_CHAT_STORE_ID, name: globalLabel ?? copy.global },
        ...workspaces.filter(item => local(item.id)),
      ] : [],
      listSessions: async workspaceId => {
        const result = await api.agent.listSessions({ scope: scopeFor(workspaceId) });
        if (!result.ok) throw new Error('读取会话失败');
        return result.sessions ?? [];
      },
      onCurrentRenamed: title => setMobileChatTitle(host, title),
      changeSession: async (target, change) => {
        const { workspaceId, sessionId } = target;
        if (!usesGlobalChat || !available(workspaceId)) return { ok: false };
        const ref = { scope: scopeFor(workspaceId) };
        if (change.kind === 'pin') return api.agent.setSessionPinned(ref, sessionId, change.pinned);
        if (change.kind === 'rename') return api.agent.renameSession(ref, sessionId, change.title);
        if (change.nextSessionId === undefined) return api.agent.deleteSession(ref, sessionId);

        // The web deleteSession adapter removes before moving the pointer. SQLite
        // restricts that order for the current session. Move and remove atomically.
        const storage = await openRemoteStorage({
          endpoint: session.endpoint,
          token: session.token,
          knownGeneration: session.generation ?? '',
        });
        try {
          const [scope, conversation] = await Promise.all([
            storage.conversationScopes.read(workspaceId),
            storage.conversations.readTail
              ? storage.conversations.readTail(workspaceId, sessionId, { tailLimit: 1 })
              : storage.conversations.read(workspaceId, sessionId),
          ]);
          if (!conversation) return { ok: false };
          const activeSessionId = scope?.currentSessionId && scope.currentSessionId !== sessionId
            ? scope.currentSessionId : change.nextSessionId;
          await storage.conversationScopes.commit({
            scopeId: workspaceId,
            expectedGeneration: conversation.generation,
            expectedRevision: scope?.revision ?? null,
            currentSessionId: activeSessionId,
            removeConversations: [{ sessionId, expectedRevision: conversation.revision }],
          });
          if (activeSessionId) return { ok: true, activeSessionId };
          const draft = await api.agent.getCurrentSession(ref);
          return { ok: true, activeSessionId: draft.sessionId };
        } finally {
          await storage.close();
        }
      },
      openSession: target => {
        if (!available(target.workspaceId)) return false;
        opts.openChat(target);
        return true;
      },
      currentChat: currentChat(),
      sessionState: opts.sessionState,
      drafts: usesGlobalChat ? queryChatDrafts : undefined,
      resumeDraft: usesGlobalChat ? storeId => void continuity.resumeDraft(storeId) : undefined,
    });
  }
  host.querySelectorAll<HTMLButtonElement>('[data-h5-action="open-drawer"]').forEach(button => {
    button.onclick = () => open();
  });
  return {
    close,
    destroy() {
      close();
      continuity.destroy();
      window.removeEventListener('resize', desktop);
    },
  };
}
