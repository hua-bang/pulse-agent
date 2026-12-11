import { useState } from 'react';
import type { FolderEntry, WorkspaceEntry } from '../../../shared/workspaces';
import type { CanvasNode } from '../../../types';
import type { AgentNewSessionResult, AgentRequestContext, AgentScope } from '../../../types';
import type { ChatTarget } from '../../../modules/chat';
import { useChatTargetBroker } from '../../../modules/chat';
import { useChatDeliveryNotifier } from '../../../modules/chat/delivery';
import { createChatPageSessionTarget, scopeFromSessionStoreId } from '../../../modules/chat/session';
import { useI18n } from '../../../i18n';
import { deliverWhenReady } from './chatPageTarget';
import { LauncherComposer } from './LauncherComposer';
import { NewWorkspaceDialog } from './NewWorkspaceDialog';
import { RecentChats } from './RecentChats';
import { RecentWorkspaces } from './RecentWorkspaces';
import { TodayBrief } from './TodayBrief';
import { useLauncherData, type RecentChat } from './useLauncherData';
import './index.css';

const IS_WEB_HOST = typeof __PULSE_WEB_HOST__ !== 'undefined' && __PULSE_WEB_HOST__;

interface Props {
  workspaces: WorkspaceEntry[];
  folders: FolderEntry[];
  /** Node snapshots this window already holds, keyed by workspace id. */
  loadedNodes: Record<string, CanvasNode[]>;
  /** Loads a workspace's nodes, so the composer can mention its cards. */
  onWorkspaceContextRequest?: (workspaceId: string) => void;
  onOpenModelSettings: () => void;
  onEnterChat: (target: ChatTarget) => void;
  onOpenSession: (scope: AgentScope, sessionId: string, scopeLabel: string) => void;
  /** Opens the chat page, whose session list holds every conversation. */
  onOpenAllChats: () => void;
  /** Opens the unified Scheduled & Watching view from TodayBrief. */
  onOpenScheduled?: () => void;
  onOpenWorkspace: (id: string) => void;
  /** Creates and opens a workspace named in the New workspace dialog. */
  onCreateWorkspace: (name: string, folderId?: string) => void;
  onJoinSharedWorkspace?: () => void;
  /** Shows every workspace in the sidebar; absent when it is already shown. */
  onOpenAllWorkspaces?: () => void;
  /** False while the kept-alive launcher is hidden behind another route. */
  active?: boolean;
}

/**
 * The launcher: ask Pulse Agent, pick up a recent workspace, or reopen a
 * recent chat. The `+` on the workspace tabs and the Pulse Agent rail button lead here.
 */
export const Launcher = ({
  workspaces,
  folders,
  loadedNodes,
  onWorkspaceContextRequest,
  onOpenModelSettings,
  onEnterChat,
  onOpenSession,
  onOpenAllChats,
  onOpenScheduled,
  onOpenWorkspace,
  onCreateWorkspace,
  onJoinSharedWorkspace,
  onOpenAllWorkspaces,
  active = true,
}: Props) => {
  const { t } = useI18n();
  const [creating, setCreating] = useState(false);
  const broker = useChatTargetBroker();
  const notifyChatDelivery = useChatDeliveryNotifier();
  const { recentWorkspaces, summaries, recentChats } = useLauncherData(workspaces, loadedNodes, t('chat.scope.global'), active);

  // Create the new session before entering the page, so the page opens on
  // it. Entering first showed the scope's previous chat until the swap.
  const ask = async (text: string, scope: AgentScope, label: string, context?: AgentRequestContext) => {
    const model = await window.canvasWorkspace.model.status().catch((error: unknown) => ({
      ok: false, error: error instanceof Error ? error.message : String(error), status: undefined,
    }));
    if (!model.ok || !model.status) {
      notifyChatDelivery({ status: 'failed', target: null, error: model.error }, label);
      return false;
    }
    if (!model.status.apiKeyPresent) {
      onOpenModelSettings();
      return false;
    }
    const created: AgentNewSessionResult = await window.canvasWorkspace.agent.newSession({ scope })
      .catch((error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    if (!created.ok || !created.activeSessionId) {
      notifyChatDelivery({ status: 'failed', target: null, error: created.error }, label);
      return false;
    }
    const target = createChatPageSessionTarget(scope, created.activeSessionId, label);
    onEnterChat(target);
    const receipt = await deliverWhenReady(broker, target, { text, nodes: [], context });
    if (receipt.status !== 'delivered') notifyChatDelivery(receipt, label);
    return receipt.status === 'delivered' || receipt.status === 'queued';
  };

  const openChat = (chat: RecentChat) => {
    onOpenSession(scopeFromSessionStoreId(chat.storeId), chat.session.sessionId, chat.scopeName);
  };

  const openTodaySession = (workspaceId: string, sessionId: string, title: string) => {
    const storeId = workspaceId === '__global__' || !workspaceId ? '__global_chat__' : workspaceId;
    onOpenSession(scopeFromSessionStoreId(storeId), sessionId, title);
  };

  return (
    <div className="launcher">
      <div className="launcher__inner">
        <h1 className="launcher__title">{t('launcher.title')}</h1>
        <LauncherComposer
          active={active}
          workspaces={workspaces}
          workspaceOnly={IS_WEB_HOST}
          defaultWorkspaceId={recentWorkspaces[0]?.id}
          loadedNodes={loadedNodes}
          onWorkspaceContextRequest={onWorkspaceContextRequest}
          onAsk={ask}
        />
        <TodayBrief
          active={active}
          onOpenScheduled={onOpenScheduled}
          onOpenItemSession={openTodaySession}
        />
        <RecentWorkspaces
          workspaces={recentWorkspaces}
          summaries={summaries}
          onOpenWorkspace={onOpenWorkspace}
          onCreateWorkspace={() => setCreating(true)}
          onJoinSharedWorkspace={onJoinSharedWorkspace}
          onOpenAll={onOpenAllWorkspaces}
        />
        <RecentChats chats={recentChats} active={active} onOpenChat={openChat} onOpenAll={onOpenAllChats} />
      </div>
      <NewWorkspaceDialog
        open={creating}
        folders={folders}
        onClose={() => setCreating(false)}
        onCreate={onCreateWorkspace}
      />
    </div>
  );
};
