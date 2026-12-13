import type { CanvasNode } from '../../../../../types';
import { toFileUrl } from '../../../../../utils/fileUrl';
import type { CanvasNodeRenderMode } from '../CanvasNodeView/types';
import {
  MobilePtyPreview,
  getMobilePtyStatusLabel,
  resolveMobilePtyMeta,
} from '../CanvasNodeView/CanvasNodeBody/MobilePtyPreview';

export interface CanvasViewportBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * Mobile H5 semantic zoom LOD thresholds:
 * - `< 0.2`  (outline): silhouette + title (+ real agent status badge)
 * - `0.2..0.5` (summary): multi-node text snippet / image thumb / real agent progress
 * - `>= 0.5` (content): in-viewport regular nodes mount actual content; unselected
 *   agent/terminal nodes stay on the lightweight MobilePtyPreview (no multi-xterm)
 */
export const MOBILE_OUTLINE_SCALE = 0.2;
export const MOBILE_CONTENT_SCALE = 0.5;
export const MOBILE_MAX_LIVE_IFRAMES = 2;

export type MobileNodeLod = 'outline' | 'summary' | 'full';

export const intersectsViewportBounds = (
  node: Pick<CanvasNode, 'x' | 'y' | 'width' | 'height'>,
  bounds: CanvasViewportBounds,
): boolean =>
  node.x + node.width >= bounds.minX &&
  node.x <= bounds.maxX &&
  node.y + node.height >= bounds.minY &&
  node.y <= bounds.maxY;

export const resolveMobileNodeLod = (
  node: Pick<CanvasNode, 'type' | 'x' | 'y' | 'width' | 'height'>,
  opts: {
    mobileWeb: boolean;
    renderMode: CanvasNodeRenderMode;
    isFullscreen: boolean;
    isSelected: boolean;
    isDragging: boolean;
    isResizing: boolean;
    settledScale: number;
    mobileViewportBounds: CanvasViewportBounds | null;
    exceedsIframeCap?: boolean;
  },
): MobileNodeLod => {
  if (
    !opts.mobileWeb ||
    opts.renderMode !== 'full' ||
    node.type === 'frame' ||
    node.type === 'group' ||
    opts.isFullscreen ||
    opts.isSelected ||
    opts.isDragging ||
    opts.isResizing
  ) {
    return 'full';
  }
  if (opts.settledScale < MOBILE_OUTLINE_SCALE) {
    return 'outline';
  }
  if (opts.mobileViewportBounds !== null && !intersectsViewportBounds(node, opts.mobileViewportBounds)) {
    return 'outline';
  }
  if (opts.settledScale < MOBILE_CONTENT_SCALE || opts.exceedsIframeCap) {
    return 'summary';
  }
  return 'full';
};

export const mobileNodeTypeLabel = (type: CanvasNode['type']): string => {
  switch (type) {
    case 'text': return '笔记';
    case 'file': return '文件';
    case 'image': return '图片';
    case 'mindmap': return '导图';
    case 'iframe': return '网页';
    case 'terminal': return '终端';
    case 'agent': return 'Agent';
    default: return type;
  }
};

const mobileNodeSnippet = (node: CanvasNode): string => {
  const data = (node.data ?? {}) as Record<string, unknown>;
  if (node.type === 'mindmap') {
    const root = data.root as { text?: string; children?: Array<{ text?: string }> } | undefined;
    const parts: string[] = [];
    if (typeof root?.text === 'string' && root.text.trim()) parts.push(root.text.trim());
    if (Array.isArray(root?.children)) {
      for (const child of root.children.slice(0, 4)) {
        if (typeof child?.text === 'string' && child.text.trim()) parts.push(`· ${child.text.trim()}`);
      }
    }
    return parts.join(' ').slice(0, 140);
  }
  const raw = typeof data.content === 'string'
    ? data.content
    : typeof data.text === 'string'
      ? data.text
      : typeof data.url === 'string'
        ? data.url
        : '';
  return raw.replace(/^#+\s*/gm, '').replace(/[*`]/g, '').trim().slice(0, 180);
};

const mobileNodeImageSrc = (node: CanvasNode): string => {
  if (node.type !== 'image') return '';
  const data = (node.data ?? {}) as Record<string, unknown>;
  const raw = typeof data.filePath === 'string' ? data.filePath.trim() : '';
  return raw ? toFileUrl(raw) : '';
};

const mobileNodeBackground = (node: CanvasNode): string | undefined => {
  const data = (node.data ?? {}) as Record<string, unknown>;
  if (typeof data.backgroundColor === 'string' && data.backgroundColor) return data.backgroundColor;
  if (typeof data.fillColor === 'string' && data.fillColor && data.fillColor !== 'transparent') return data.fillColor;
  return undefined;
};

export const MobileLiteNodeCard = ({
  node,
  lod,
  workspaceId,
  onMouseDown,
  onSelect,
}: {
  node: CanvasNode;
  lod: 'outline' | 'summary';
  workspaceId?: string;
  onMouseDown?: React.MouseEventHandler<HTMLDivElement>;
  onSelect: (id: string) => void;
}) => {
  const bg = mobileNodeBackground(node);
  const isPty = node.type === 'agent' || node.type === 'terminal';
  const ptyMeta = isPty ? resolveMobilePtyMeta(node) : null;
  const imgSrc = lod === 'summary' ? mobileNodeImageSrc(node) : '';
  const snippet = lod === 'summary' && !isPty && !imgSrc ? mobileNodeSnippet(node) : '';

  return (
    <div
      className={`canvas-node canvas-node--mobile-lite canvas-node--mobile-${lod}`}
      data-node-id={node.id}
      data-mobile-lod={lod}
      onMouseDown={onMouseDown}
      onContextMenu={event => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={event => {
        if (!(event.target as Element).closest('.canvas-node-mobile-lite__title')) onSelect(node.id);
      }}
      style={{
        transform: `translate(${node.x}px, ${node.y}px)`,
        width: node.width,
        height: node.height,
        ...(bg ? { backgroundColor: bg } : {}),
      }}
    >
      {lod === 'summary' && isPty ? (
        <div className="canvas-node-mobile-lite__header canvas-node-mobile-lite__header--pty">
          <MobilePtyPreview node={node} workspaceId={workspaceId} maxLines={4} compact showTitle />
        </div>
      ) : (
        <div className="canvas-node-mobile-lite__header">
          <div className="canvas-node-mobile-lite__top">
            <span className="canvas-node-mobile-lite__badge">
              {ptyMeta ? ptyMeta.kindLabel : mobileNodeTypeLabel(node.type)}
            </span>
            {ptyMeta && (
              <span className={`canvas-node-mobile-pty__status canvas-node-mobile-pty__status--${ptyMeta.baseStatusKey}`}>
                {getMobilePtyStatusLabel(ptyMeta.baseStatusKey)}
              </span>
            )}
          </div>
          <span className="canvas-node-mobile-lite__title">{node.title || mobileNodeTypeLabel(node.type)}</span>
          {imgSrc && (
            <img
              className="canvas-node-mobile-lite__thumb"
              src={imgSrc}
              alt={node.title || '图片'}
              loading="lazy"
              decoding="async"
            />
          )}
          {snippet && <span className="canvas-node-mobile-lite__snippet">{snippet}</span>}
        </div>
      )}
    </div>
  );
};
