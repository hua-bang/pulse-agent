import { lazy, Suspense } from 'react';
import type { WorkspaceEntry } from '../../shared/workspaces';

export const NodesPageLazy = lazy(() =>
  import('../../modules/workspace-nodes/nodes-page').then((module) => ({ default: module.NodesPage })),
);

export const NodeDetailPageLazy = lazy(() =>
  import('../../modules/workspace-nodes/detail-page').then((module) => ({ default: module.NodeDetailPage })),
);

const WorkspaceSettingsDrawer = lazy(() =>
  import('../../modules/settings/workspace').then((module) => ({ default: module.WorkspaceSettingsDrawer })),
);

const JoinSharedCanvasModal = lazy(() =>
  import('../../modules/settings/workspace').then((module) => ({ default: module.JoinSharedCanvasModal })),
);

export const GlobalChatLauncherLazy = lazy(() =>
  import('../../modules/dock/internal/RightDock/GlobalChatLauncher').then((module) => ({ default: module.GlobalChatLauncher })),
);

export const ConversationCompletionToastBridgeLazy = lazy(() =>
  import('./ConversationCompletionToastBridge').then((module) => ({ default: module.ConversationCompletionToastBridge })),
);

export const DockAutoCloseToastsLazy = lazy(() =>
  import('../../modules/dock/internal/RightDock/tabs/DockAutoCloseToasts').then((module) => ({ default: module.DockAutoCloseToasts })),
);

interface DeferredSettingsProps {
  workspaceLoaded: boolean;
  workspaceId: string | null;
  workspaces: WorkspaceEntry[];
  onCloseWorkspace: () => void;
  onRenameWorkspace: (id: string, name: string) => void;
  onSetRootFolder: (id: string, rootFolder: string) => void;
  joinSharedOpen?: boolean;
  joinInviteCode?: string;
  onCloseJoinShared?: () => void;
  onJoinedNewWorkspace?: (workspaceId: string, name: string) => void;
}

export const DeferredSettings = ({
  workspaceLoaded,
  workspaceId,
  workspaces,
  onCloseWorkspace,
  onRenameWorkspace,
  onSetRootFolder,
  joinSharedOpen = false,
  joinInviteCode,
  onCloseJoinShared,
  onJoinedNewWorkspace,
}: DeferredSettingsProps) => (
  <>
    {workspaceLoaded && (
      <Suspense fallback={null}>
        <WorkspaceSettingsDrawer
          workspace={workspaceId ? workspaces.find((ws) => ws.id === workspaceId) ?? null : null}
          onClose={onCloseWorkspace}
          onRename={onRenameWorkspace}
          onSetRootFolder={onSetRootFolder}
        />
      </Suspense>
    )}
    {joinSharedOpen && onCloseJoinShared && (
      <Suspense fallback={null}>
        <JoinSharedCanvasModal
          open={joinSharedOpen}
          initialInviteCode={joinInviteCode}
          onClose={onCloseJoinShared}
          onJoinedNewWorkspace={onJoinedNewWorkspace}
        />
      </Suspense>
    )}
  </>
);
