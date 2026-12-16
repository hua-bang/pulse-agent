import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowsOutSimple } from '@phosphor-icons/react';
import type { AgentContextTabRef } from '../../../../../types';
import type { DockCanvasHost } from '../../../../../shared/dockPort';
import { useI18n } from '../../../../../i18n';
import { Button } from '../../../../../components/ui';
import type { ChatDeliveryReceipt } from '../../../../chat';
import { TabChatAction } from '../tabs/TabChatAction';
import './canvas-preview.css';

interface CanvasDockHostProps {
  workspaceId: string;
  canvasName?: string;
  active: boolean;
  tabRef?: AgentContextTabRef;
  targetWorkspaceId?: string;
  onAddTabToChat?: (workspaceId: string, tab: AgentContextTabRef) => Promise<ChatDeliveryReceipt>;
  onOpenFullCanvas?: () => void;
  setHost: (workspaceId: string, host: DockCanvasHost | null) => void;
}

/**
 * Portal host for a live Workbench `<Canvas>` borrowed into the RightDock on
 * `/chat`. Keeps one canonical `<Canvas>` instance across routes so edits, undo
 * history, and embedded PTYs survive without eviction or double-writer races.
 */
export const CanvasDockHost = ({
  workspaceId,
  canvasName,
  active,
  tabRef,
  targetWorkspaceId,
  onAddTabToChat,
  onOpenFullCanvas,
  setHost,
}: CanvasDockHostProps) => {
  const { t } = useI18n();
  const regionRef = useRef<HTMLDivElement>(null);
  const [portalEl, setPortalEl] = useState<HTMLDivElement | null>(null);
  const [keyboardOwned, setKeyboardOwned] = useState(false);
  const suspendedRef = useRef(false);

  useEffect(() => {
    if (!active) {
      setKeyboardOwned(false);
      return;
    }
    const updateOwner = (event: Event) => {
      const target = event.target;
      const inside = target instanceof Node && Boolean(regionRef.current?.contains(target));
      setKeyboardOwned(inside);
    };
    const suspend = () => setKeyboardOwned((current) => {
      suspendedRef.current = current;
      return false;
    });
    const restore = () => {
      if (suspendedRef.current) setKeyboardOwned(true);
      suspendedRef.current = false;
    };
    document.addEventListener('pointerdown', updateOwner, true);
    document.addEventListener('focusin', updateOwner, true);
    window.addEventListener('blur', suspend);
    window.addEventListener('focus', restore);
    return () => {
      document.removeEventListener('pointerdown', updateOwner, true);
      document.removeEventListener('focusin', updateOwner, true);
      window.removeEventListener('blur', suspend);
      window.removeEventListener('focus', restore);
      suspendedRef.current = false;
    };
  }, [active]);

  useLayoutEffect(() => {
    if (!portalEl) {
      setHost(workspaceId, null);
      return;
    }
    setHost(workspaceId, {
      element: portalEl,
      visible: active,
      keyboardActive: active && keyboardOwned,
    });
  }, [active, keyboardOwned, portalEl, setHost, workspaceId]);

  useLayoutEffect(() => () => {
    setHost(workspaceId, null);
  }, [setHost, workspaceId]);

  const editableLabel = t('rightDock.editableCanvasRegion', {
    name: canvasName ?? t('rightDock.canvasPreviewName'),
  });
  const tabChatAction = tabRef && targetWorkspaceId && onAddTabToChat ? (
    <TabChatAction
      className="canvas-preview__ask-ai"
      tab={tabRef}
      targetWorkspaceId={targetWorkspaceId}
      onAddToChat={onAddTabToChat}
    />
  ) : null;

  return (
    <div
      ref={regionRef}
      className="canvas-preview"
      data-mode="edit"
      data-canvas-portal-host={workspaceId}
      role="region"
      aria-label={editableLabel}
    >
      <div ref={setPortalEl} className="canvas-preview__portal-host" />
      {(onOpenFullCanvas || tabChatAction) ? (
        <div className="canvas-preview__top-actions">
          {onOpenFullCanvas && (
            <Button
              variant="secondary"
              size="xs"
              className="canvas-preview__fullscreen"
              onClick={onOpenFullCanvas}
              title={t('rightDock.openFullCanvas')}
              aria-label={t('rightDock.openFullCanvas')}
            >
              <ArrowsOutSimple size={13} />
              <span>{t('rightDock.openFullCanvas')}</span>
            </Button>
          )}
          {tabChatAction}
        </div>
      ) : null}
    </div>
  );
};
