import { ColumnsPlusRight } from '@phosphor-icons/react';
import { useI18n } from '../../../../i18n';
import { PlusIcon, WorkspaceIcon } from '../../../../components/icons';
import { Button } from '../../../../components/ui';
import { ChatAnchors } from '../ChatAnchors';
import { ChatSessionsRail, type ChatSessionsRailProps } from '../ChatSessionsRail';
import { RailToggleIcon } from './RailToggleIcon';
import type { ChatAnchor } from '../utils/anchors';
import { useMobileChatHeader } from '../utils/useMobileChatHeader';
import { sessionTitleText } from '../utils/sessionTitle';

export const ChatPageRail = ({
  collapsed,
  rail,
}: {
  collapsed: boolean;
  rail: ChatSessionsRailProps;
}) => (
  <div
    id="chat-page-session-rail"
    className={`chat-page-rail-wrapper${collapsed ? ' chat-page-rail-wrapper--collapsed' : ''}`}
    aria-hidden={collapsed || undefined}
  >
    {!collapsed && <ChatSessionsRail {...rail} />}
  </div>
);

interface ChatPageTopbarProps {
  mobileStoreId?: string;
  mobileSessionId?: string;
  mobileTitleSource?: string;
  fixedTitle?: string;
  sessionTitleSource?: string;
  workspaceLabel?: string;
  /** Whether the workspace's canvas tab is currently active in the RightDock. */
  canvasTabActive?: boolean;
  /** Toggle or focus this workspace's live canvas directly inside RightDock. */
  onOpenCanvas?: () => void;
  railCollapsed: boolean;
  onToggleRail: () => void;
  anchors: ChatAnchor[];
  onJumpAnchor: (index: number) => void;
  onNewSession: () => void;
  newSessionDisabled: boolean;
  dockTabsVisible: boolean;
  onToggleDockTabs: () => void;
}

export const ChatPageTopbar = ({
  mobileStoreId,
  mobileSessionId,
  mobileTitleSource,
  fixedTitle,
  sessionTitleSource,
  workspaceLabel,
  canvasTabActive = false,
  onOpenCanvas,
  railCollapsed,
  onToggleRail,
  anchors,
  onJumpAnchor,
  onNewSession,
  newSessionDisabled,
  dockTabsVisible,
  onToggleDockTabs,
}: ChatPageTopbarProps) => {
  const { t } = useI18n();
  const dockTabsLabel = dockTabsVisible ? t('chat.hideDockTabs') : t('chat.showDockTabs');
  const sessionTitle = sessionTitleText(sessionTitleSource ?? '') || t('chat.newAiChat');

  const mobile = useMobileChatHeader(
    'page', mobileStoreId, mobileTitleSource || t('chat.newAiChat'), workspaceLabel,
  );

  return (
    <div className="chat-page-topbar" {...mobile} data-chat-session={mobile && mobileSessionId}>
      {fixedTitle ? (
        <strong className="chat-page-topbar-title">{fixedTitle}</strong>
      ) : (
        <>
          <Button
            variant="icon"
            size="md"
            className="chat-panel-action-btn"
            data-chat-action="history"
            onClick={onToggleRail}
            aria-expanded={!railCollapsed}
            aria-controls="chat-page-session-rail"
            title={railCollapsed ? t('chat.showSessionList') : t('chat.hideSessionList')}
            aria-label={railCollapsed ? t('chat.showSessionList') : t('chat.hideSessionList')}
          >
            <RailToggleIcon size={16} />
          </Button>
          <strong className="chat-page-topbar-title chat-page-topbar-session-title" title={sessionTitle}>
            {sessionTitle}
          </strong>
        </>
      )}
      {!fixedTitle && workspaceLabel && (() => {
        const chip = (
          <>
            <WorkspaceIcon size={14} />
            <span>{workspaceLabel}</span>
          </>
        );
        const canvasTitle = `${workspaceLabel} — ${t('rightDock.openCanvas')}`;
        return onOpenCanvas ? (
          <Button
            size="xs"
            className="chat-page-topbar-workspace"
            data-active={canvasTabActive || undefined}
            aria-pressed={canvasTabActive}
            onClick={onOpenCanvas}
            title={canvasTitle}
            aria-label={canvasTitle}
          >
            {chip}
          </Button>
        ) : (
          <div className="chat-page-topbar-workspace" title={workspaceLabel}>
            {chip}
          </div>
        );
      })()}
      <div className="chat-page-topbar-spacer" />
      <ChatAnchors anchors={anchors} onJump={onJumpAnchor} />
      {!fixedTitle && (
        <Button
          variant="icon"
          size="md"
          className="chat-panel-action-btn"
          data-chat-action="new"
          onClick={onNewSession}
          disabled={newSessionDisabled}
          title={t('chat.newAiChat')}
          aria-label={t('chat.newAiChat')}
        >
          <PlusIcon size={16} strokeWidth={1.3} />
        </Button>
      )}
      <Button
        size="xs"
        className="chat-page-dock-toggle"
        data-active={dockTabsVisible}
        aria-pressed={dockTabsVisible}
        onClick={onToggleDockTabs}
        title={dockTabsLabel}
        aria-label={dockTabsLabel}
      >
        <ColumnsPlusRight size={14} />
        <span>{t('chat.dockTabsButton')}</span>
      </Button>
    </div>
  );
};
