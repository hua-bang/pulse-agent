import { useEffect, useRef, useState } from 'react';
import type { CanvasWorkspaceApi } from '../../../../../../shared/api/workspace-api';
import { clearWebHostCredentials } from '../../authGate';
import {
  H5_CANVAS_ZOOM_EVENT,
  WEB_HOST_PRIMARY_KEY,
  type WebHostAuthSession,
} from '../../types';
import { h5Copy } from '../h5Copy';
import { mountH5AnimatedSheet, SheetCloseSvg } from './H5QuickCreateSheet';
import { useH5EnglishUi } from './useH5ViewHooks';

function readCurrentCanvasZoomPct(): number {
  const root = document.querySelector<HTMLElement>('.canvas-container');
  const raw = root ? window.getComputedStyle(root).getPropertyValue('--canvas-scale').trim() : '';
  const scale = Number.parseFloat(raw);
  return Number.isFinite(scale) && scale > 0 ? Math.round(scale * 100) : 100;
}

function ConnectionMenuSheetView(props: {
  api: CanvasWorkspaceApi;
  session: WebHostAuthSession;
  workspaceId: string;
  workspaceName?: string;
  showCanvasZoom?: boolean;
  onClose: () => void;
}) {
  const en = useH5EnglishUi();
  const copy = h5Copy();
  const [zoomPct, setZoomPct] = useState(() => readCurrentCanvasZoomPct());
  const [status, setStatus] = useState('');
  const zoomTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (zoomTimerRef.current !== null) window.clearTimeout(zoomTimerRef.current);
    };
  }, []);

  const roleLabel =
    props.session.role === 'admin'
      ? en
        ? 'Admin'
        : '管理员'
      : props.session.role === 'collaborator'
        ? en
          ? 'Collaborator'
          : '协作者'
        : props.session.role === 'editor'
          ? en
            ? 'Editor'
            : '编辑者'
          : en
            ? 'Viewer'
            : '只读访客';

  const shareLabel = props.workspaceName
    ? en
      ? `Copy share link for "${props.workspaceName}"`
      : `复制「${props.workspaceName}」分享链接`
    : en
      ? 'Copy workspace share link'
      : '复制当前工作区分享链接';

  const triggerZoom = (action: 'zoom-in' | 'zoom-out' | 'fit-all' | 'reset-100') => {
    window.dispatchEvent(new CustomEvent(H5_CANVAS_ZOOM_EVENT, { detail: { action } }));
    if (action === 'fit-all' || action === 'reset-100') {
      props.onClose();
      return;
    }
    const refresh = () => setZoomPct(readCurrentCanvasZoomPct());
    window.requestAnimationFrame(refresh);
    if (zoomTimerRef.current !== null) window.clearTimeout(zoomTimerRef.current);
    zoomTimerRef.current = window.setTimeout(refresh, 180);
  };

  const handleShare = async () => {
    setStatus(en ? 'Generating share link…' : '生成分享链接中...');
    try {
      let urlToCopy = window.location.href;
      if (
        props.session.role === 'admin' &&
        props.workspaceId &&
        props.api.remoteVps.createShare
      ) {
        const res = await props.api.remoteVps.createShare(props.workspaceId, {
          role: 'collaborator',
          label: 'H5 Share',
          expiresInHours: 7 * 24,
        });
        if (res.ok && res.inviteCode) {
          urlToCopy = `${window.location.origin}/?invite=${encodeURIComponent(res.inviteCode)}`;
        }
      }
      await navigator.clipboard?.writeText(urlToCopy);
      setStatus(en ? 'Share link copied' : '已复制分享链接');
    } catch {
      setStatus(
        en
          ? 'Copy failed. Check browser clipboard permissions.'
          : '复制失败，请检查浏览器剪贴板权限',
      );
    }
  };

  return (
    <div className="pulse-h5-sheet">
      <div className="pulse-h5-sheet-handle" aria-hidden="true" />
      <div className="pulse-h5-sheet-head">
        <span className="pulse-h5-sheet-title">{en ? 'Connection & More' : '连接与更多'}</span>
        <button
          type="button"
          className="pulse-h5-sheet-close"
          data-sheet-close
          aria-label={en ? 'Close' : '关闭'}
          onClick={props.onClose}
        >
          <SheetCloseSvg />
        </button>
      </div>
      <div className="pulse-h5-sheet-body">
        {props.showCanvasZoom ? (
          <div className="pulse-h5-zoom-sheet" data-h5-canvas-zoom-section>
            <div className="pulse-h5-zoom-sheet__label">{copy.canvasZoom}</div>
            <div className="pulse-h5-zoom-stepper">
              <button
                type="button"
                className="pulse-h5-menu-btn pulse-h5-zoom-btn"
                data-canvas-zoom="zoom-out"
                aria-label={copy.zoomOut}
                onClick={() => triggerZoom('zoom-out')}
              >
                −
              </button>
              <span className="pulse-h5-zoom-pct" data-canvas-zoom-pct>
                {zoomPct}%
              </span>
              <button
                type="button"
                className="pulse-h5-menu-btn pulse-h5-zoom-btn"
                data-canvas-zoom="zoom-in"
                aria-label={copy.zoomIn}
                onClick={() => triggerZoom('zoom-in')}
              >
                +
              </button>
            </div>
            <div className="pulse-h5-zoom-quick">
              <button
                type="button"
                className="pulse-h5-menu-btn"
                data-canvas-zoom="fit-all"
                onClick={() => triggerZoom('fit-all')}
              >
                {copy.fitContent}
              </button>
              <button
                type="button"
                className="pulse-h5-menu-btn"
                data-canvas-zoom="reset-100"
                onClick={() => triggerZoom('reset-100')}
              >
                {copy.resetZoom}
              </button>
            </div>
          </div>
        ) : null}
        <div className="pulse-h5-conn-meta">
          <div>
            {en ? 'Host: ' : '节点：'}
            {props.session.endpoint}
          </div>
          <div>
            {en ? 'Role: ' : '身份：'}
            {props.session.senderName || 'Web'} · {roleLabel}
          </div>
        </div>
        {props.session.role !== 'viewer' ? (
          <button
            type="button"
            className="pulse-h5-menu-btn"
            data-menu-action="model"
            onClick={() => {
              props.onClose();
              window.dispatchEvent(new CustomEvent('pulse-web-open-model-settings'));
            }}
          >
            {en ? 'Configure Agent Model' : '配置 Agent 模型'}
          </button>
        ) : null}
        {props.workspaceId ? (
          <button
            type="button"
            className="pulse-h5-menu-btn"
            data-menu-action="share"
            onClick={() => void handleShare()}
          >
            {shareLabel}
          </button>
        ) : null}
        <button
          type="button"
          className="pulse-h5-menu-btn pulse-h5-menu-btn--danger"
          data-menu-action="logout"
          onClick={() => {
            clearWebHostCredentials();
            try {
              window.localStorage.removeItem(WEB_HOST_PRIMARY_KEY);
            } catch {
              // Ignore storage errors.
            }
            window.location.reload();
          }}
        >
          {en ? 'Switch / Disconnect VPS' : '切换 / 退出 VPS 连接'}
        </button>
        <p id="pulse-h5-menu-status" className="pulse-h5-sheet-status" hidden={!status}>
          {status}
        </p>
      </div>
    </div>
  );
}

export function mountConnectionMenuSheet(opts: {
  api: CanvasWorkspaceApi;
  session: WebHostAuthSession;
  workspaceId: string;
  workspaceName?: string;
  showCanvasZoom?: boolean;
}): void {
  mountH5AnimatedSheet(
    (close) => <ConnectionMenuSheetView {...opts} onClose={close} />,
    '.pulse-h5-sheet',
  );
}
