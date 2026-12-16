import { useLayoutEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { DockCanvasHost } from '../../../shared/dockPort';

interface WorkspaceCanvasHostProps {
  isActive: boolean;
  dockCanvasHost: DockCanvasHost | null;
  children: ReactNode;
}

/**
 * Renders the workspace `<Canvas>` into one stable `portalRoot` DOM node and
 * reparents that node between `.canvas-host__main` and a RightDock
 * `CanvasDockHost` when borrowed on `/chat`. Because React's `createPortal`
 * container never changes, `<Canvas>` never unmounts or loses state, undo
 * history, or document persistence across route transitions.
 */
export const WorkspaceCanvasHost = ({
  isActive,
  dockCanvasHost,
  children,
}: WorkspaceCanvasHostProps) => {
  const [mainHost, setMainHost] = useState<HTMLDivElement | null>(null);
  const [portalRoot] = useState<HTMLDivElement>(() => {
    const el = document.createElement('div');
    el.className = 'canvas-host__portal-root';
    el.style.width = '100%';
    el.style.height = '100%';
    el.style.display = 'flex';
    el.style.flexDirection = 'column';
    el.style.minHeight = '0';
    el.style.flex = '1 1 auto';
    return el;
  });
  const target = dockCanvasHost?.element ?? mainHost;

  useLayoutEffect(() => {
    if (!target) return;
    if (portalRoot.parentElement !== target) {
      target.appendChild(portalRoot);
    }
  }, [portalRoot, target]);

  useLayoutEffect(() => () => {
    portalRoot.remove();
  }, [portalRoot]);

  return (
    <div
      className="canvas-host"
      data-active={isActive ? 'on' : undefined}
      style={isActive ? undefined : { display: 'none' }}
    >
      <div className="canvas-host__main" ref={setMainHost} />
      {createPortal(children, portalRoot)}
    </div>
  );
};
