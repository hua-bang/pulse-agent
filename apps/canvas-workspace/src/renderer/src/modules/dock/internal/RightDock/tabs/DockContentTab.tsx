/**
 * One content tab in the dock's tab strip (link / artifact / node detail /
 * canvas preview / skill), with its drag, close, and pointer affordances.
 *
 * Split out of `RightDock` so the strip's markup stays readable; the dock
 * still owns activation, drag state and the tab menu.
 */
import type { DragEvent, MouseEvent } from 'react';
import { PushPin } from '@phosphor-icons/react';
import { useI18n } from '../../../../../i18n';
import { DockAgentTabIcon } from './DockAgentTabIcon';
import { DockTabIcon } from './DockTabIcon';
import { dockPaneElementId, dockTabElementId } from '../../../../../shared/dock/dock-tab-ids';
import { DOCK_LINK_DRAG_TYPE } from '../../../../../shared/dock/dock-link-drag';
import type { DockPreviewTab } from '../state/dock-types';
import type { DockTabVisualState } from './dock-tab-visual-state';

interface Props {
  tab: DockPreviewTab;
  displayTitle?: string;
  visual: DockTabVisualState;
  tabIndex: number;
  registerTab: (id: string, element: HTMLButtonElement | null) => void;
  onActivate: (id: string) => void;
  /** Left-click on a web tab — hands keyboard focus to the page. */
  onFocusPage: (id: string) => void;
  onClose: (id: string) => void;
  onContextMenu: (id: string, x: number, y: number) => void;
  onDragStart: (event: DragEvent<HTMLElement>, id: string) => void;
  onDragOver: (event: DragEvent<HTMLElement>, id: string) => void;
  onDragLeave: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>, id: string) => void;
  onDragEnd: () => void;
}

export const DockContentTab = ({
  tab,
  displayTitle,
  visual,
  tabIndex,
  registerTab,
  onActivate,
  onFocusPage,
  onClose,
  onContextMenu,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
}: Props) => {
  const { t } = useI18n();

  const onMouseDown = (event: MouseEvent<HTMLButtonElement>) => {
    // Activate on mouse-down: once the gesture turns into a drag the browser
    // suppresses the click, so click-only activation reads as "tab didn't
    // respond" after a few px of pointer slip.
    if (event.button === 0) {
      onActivate(tab.id);
      // Clicking a web tab should leave the page ready to scroll and type,
      // instead of requiring a second click into it.
      if (tab.kind === 'link') onFocusPage(tab.id);
    }
    // Middle-click closes, as everywhere else tabs exist; preventDefault
    // stops the auto-scroll cursor.
    if (event.button === 1) event.preventDefault();
  };

  return (
    <span
      className="right-dock__tab-shell"
      data-split-visible={visual.splitVisible}
      data-split-part={visual.splitPart}
      onDragOver={(event) => onDragOver(event, tab.id)}
      onDragLeave={onDragLeave}
      onDrop={(event) => onDrop(event, tab.id)}
    >
      <button
        ref={(element) => registerTab(tab.id, element)}
        type="button"
        id={dockTabElementId(tab.id)}
        data-dock-tab-id={tab.id}
        role="tab"
        aria-controls={dockPaneElementId(tab.id)}
        aria-selected={visual.selected}
        aria-expanded={visual.splitActive ? visual.splitVisible : undefined}
        className={`right-dock__tab right-dock__tab--with-close${visual.focused ? ' right-dock__tab--active' : ''}`}
        data-focused={visual.focused}
        data-split-visible={visual.splitVisible}
        data-preview={tab.kind === 'node-detail' && tab.preview ? 'true' : undefined}
        // A shrunken tab shows little of its title, so the tooltip carries the
        // address a web tab is actually pointing at.
        title={`${visual.splitPart ? `${t(visual.splitPart === 'right' ? 'rightDock.rightPane' : 'rightDock.leftPane')} · ` : ''}${tab.title}${tab.kind === 'link' && tab.url ? `\n${tab.url}` : ''}`}
        draggable
        tabIndex={tabIndex}
        onDragStart={(event) => {
          // A web tab can also be dropped onto the canvas as a web node.
          if (tab.kind === 'link' && tab.url) {
            event.dataTransfer.setData(DOCK_LINK_DRAG_TYPE, JSON.stringify({ url: tab.url, title: tab.title }));
          }
          onDragStart(event, tab.id);
        }}
        onDragEnd={onDragEnd}
        onMouseDown={onMouseDown}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          onClose(tab.id);
        }}
        onClick={() => onActivate(tab.id)}
        onContextMenu={(event) => {
          event.preventDefault();
          onContextMenu(tab.id, event.clientX, event.clientY);
        }}
      >
        {tab.kind === 'worker' && tab.agentType ? (
          <DockAgentTabIcon agentType={tab.agentType} />
        ) : (
          <DockTabIcon
            kind={tab.kind}
            faviconUrl={tab.kind === 'link' ? tab.faviconUrl : undefined}
          />
        )}
        <span className="right-dock__tab-title">{displayTitle ?? tab.title}</span>
        {tab.pinned && <PushPin size={12} weight="fill" className="right-dock__tab-pin" aria-label={t('rightDock.pinned')} />}
      </button>
      <button
        type="button"
        aria-label={t('rightDock.closeTab', { title: tab.title })}
        title={t('rightDock.closeTab', { title: tab.title })}
        className="right-dock__tab-close"
        onClick={(event) => {
          event.stopPropagation();
          onClose(tab.id);
        }}
      >
        ×
      </button>
    </span>
  );
};
