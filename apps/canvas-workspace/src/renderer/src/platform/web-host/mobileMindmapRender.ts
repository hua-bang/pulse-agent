import type { CanvasNode, MindmapNodeData, MindmapTopic } from '../../../../shared/canvas';
import { isEnglishUi } from './mobile/h5Copy';

const BRANCH_COLORS = ['#D9A13B', '#9AA0A6', '#E07B4A', '#3B8FD6', '#4CAF50', '#9B6BCC'];
let mindmapClipSeq = 0;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
  text: string;
  color: string;
}

interface Branch {
  path: string;
  color: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateLabel(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim() || (isEnglishUi() ? 'Untitled' : '未命名主题');
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

export function extractMindmapRoot(node: CanvasNode): MindmapTopic | null {
  if (node.type !== 'mindmap') return null;
  const data = node.data as Partial<MindmapNodeData> | undefined;
  if (!data?.root || typeof data.root !== 'object') return null;
  return data.root;
}

/** Prune a mindmap tree to a bounded depth/branch count for compact masonry card thumbnails. */
function pruneForThumb(topic: MindmapTopic, depth = 0): MindmapTopic {
  if (depth >= 2 || topic.collapsed) {
    return { ...topic, children: [] };
  }
  const maxChildren = depth === 0 ? 5 : 3;
  return {
    ...topic,
    children: (topic.children ?? []).slice(0, maxChildren).map((child) => pruneForThumb(child, depth + 1)),
  };
}

/** Lightweight horizontal tree layout (self-contained so platform/ never imports modules/). */
function layoutTree(
  root: MindmapTopic,
  opts: { hGap: number; vGap: number; topicWidth: number; topicHeight: number },
): { topics: Box[]; branches: Branch[]; width: number; height: number } {
  const { hGap, vGap, topicWidth, topicHeight } = opts;
  const heights = new Map<MindmapTopic, number>();

  const measure = (t: MindmapTopic): number => {
    const kids = t.collapsed ? [] : (t.children ?? []);
    if (kids.length === 0) {
      heights.set(t, topicHeight);
      return topicHeight;
    }
    let sum = 0;
    for (let i = 0; i < kids.length; i++) {
      if (i > 0) sum += vGap;
      sum += measure(kids[i]);
    }
    const h = Math.max(topicHeight, sum);
    heights.set(t, h);
    return h;
  };

  const totalHeight = measure(root);
  const topics: Box[] = [];
  const branches: Branch[] = [];
  let maxRight = topicWidth;

  const place = (t: MindmapTopic, depth: number, top: number, branchColor: string): { x: number; cy: number } => {
    const slotH = heights.get(t) ?? topicHeight;
    const x = depth * (topicWidth + hGap);
    const y = top + (slotH - topicHeight) / 2;
    const cy = y + topicHeight / 2;
    const color = t.color || branchColor;
    topics.push({ x, y, width: topicWidth, height: topicHeight, depth, text: t.text, color });
    if (x + topicWidth > maxRight) maxRight = x + topicWidth;

    const kids = t.collapsed ? [] : (t.children ?? []);
    let cursor = top;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      const childColor = depth === 0 ? (child.color || BRANCH_COLORS[i % BRANCH_COLORS.length]) : color;
      const childPos = place(child, depth + 1, cursor, childColor);
      const sx = x + topicWidth;
      const mx = sx + hGap * 0.5;
      branches.push({
        path: `M ${sx} ${cy} C ${mx} ${cy}, ${mx} ${childPos.cy}, ${childPos.x} ${childPos.cy}`,
        color: childColor,
      });
      cursor += (heights.get(child) ?? topicHeight) + vGap;
    }
    return { x, cy };
  };

  place(root, 0, 0, BRANCH_COLORS[0]);
  return { topics, branches, width: maxRight, height: totalHeight };
}

function buildMindmapSvg(root: MindmapTopic, compact: boolean): { svg: string; width: number; height: number } {
  const tree = compact ? pruneForThumb(root) : root;
  const layout = layoutTree(
    tree,
    compact ? { hGap: 36, vGap: 10, topicWidth: 116, topicHeight: 28 } : { hGap: 52, vGap: 14, topicWidth: 156, topicHeight: 34 },
  );
  const pad = compact ? 12 : 20;
  const width = Math.max(120, Math.ceil(layout.width + pad * 2));
  const height = Math.max(64, Math.ceil(layout.height + pad * 2));

  const branchesXml = layout.branches
    .map(
      (b) =>
        `<path d="${b.path}" fill="none" stroke="${escapeXml(b.color)}" stroke-width="${compact ? 1.8 : 2}" stroke-linecap="round" opacity="0.85" />`,
    )
    .join('');

  const fontSize = compact ? 11 : 13;
  const maxChars = compact ? 9 : 12;
  const clipPrefix = `mm-clip-${compact ? 'c' : 'r'}-${++mindmapClipSeq}`;
  const clipDefs = layout.topics
    .map(
      (t, idx) =>
        `<clipPath id="${clipPrefix}-${idx}"><rect x="${t.x + 6}" y="${t.y}" width="${Math.max(20, t.width - 12)}" height="${t.height}" /></clipPath>`,
    )
    .join('');
  const topicsXml = layout.topics
    .map((t, idx) => {
      const isRoot = t.depth === 0;
      const rx = isRoot ? 8 : 6;
      const label = escapeXml(truncateLabel(t.text, maxChars));
      const fill = isRoot ? 'var(--ink)' : 'var(--surface)';
      const stroke = isRoot ? 'var(--ink)' : escapeXml(t.color);
      const textFill = isRoot ? 'var(--ink-contrast)' : 'var(--text)';
      const cx = t.x + t.width / 2;
      const cy = t.y + t.height / 2 + fontSize * 0.36;
      return `
        <g>
          <rect x="${t.x}" y="${t.y}" width="${t.width}" height="${t.height}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${isRoot ? 1.5 : 1.4}" />
          <text x="${cx}" y="${cy}" text-anchor="middle" font-size="${fontSize}" font-weight="500" fill="${textFill}" clip-path="url(#${clipPrefix}-${idx})">${label}</text>
        </g>
      `;
    })
    .join('');

  const cls = compact ? 'pulse-h5-mindmap-thumb-svg' : 'pulse-h5-mindmap-svg';
  const sizeAttrs = compact ? '' : ` width="${width}" height="${height}"`;
  const svg = `<svg class="${cls}" viewBox="0 0 ${width} ${height}"${sizeAttrs} xmlns="http://www.w3.org/2000/svg"><defs>${clipDefs}</defs><g transform="translate(${pad}, ${pad})">${branchesXml}${topicsXml}</g></svg>`;
  return { svg, width, height };
}

export function renderMindmapThumbnailHtml(node: CanvasNode): string {
  const root = extractMindmapRoot(node);
  if (!root) return '';
  const { svg } = buildMindmapSvg(root, true);
  const en = typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en');
  return `<div class="pulse-h5-mindmap-thumb" aria-label="${en ? 'Mindmap preview' : '思维导图预览'}">${svg}</div>`;
}

export function renderMindmapReaderHtml(node: CanvasNode, zoom = 1): string {
  const en = typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en');
  const root = extractMindmapRoot(node);
  if (!root) return `<p class="pulse-h5-empty">${en ? 'No mindmap content yet' : '暂无思维导图内容'}</p>`;
  const { svg, width, height } = buildMindmapSvg(root, false);
  const clamped = Math.max(0.5, Math.min(2, zoom));
  const pct = Math.round(clamped * 100);
  const scaledW = Math.round(width * clamped);
  const scaledH = Math.round(height * clamped);
  return `
    <div class="pulse-h5-mindmap-toolbar">
      <span class="pulse-h5-mindmap-hint">${en ? 'Swipe to pan mindmap' : '可滑动查看导图'}</span>
      <div class="pulse-h5-mindmap-zoom">
        <button type="button" class="pulse-h5-ws-action" data-h5-action="mm-zoom-out" aria-label="${en ? 'Zoom out' : '缩小'}">−</button>
        <span class="pulse-h5-mindmap-pct">${pct}%</span>
        <button type="button" class="pulse-h5-ws-action" data-h5-action="mm-zoom-in" aria-label="${en ? 'Zoom in' : '放大'}">+</button>
        <button type="button" class="pulse-h5-ws-action" data-h5-action="mm-zoom-reset">${en ? 'Reset' : '重置'}</button>
      </div>
    </div>
    <div class="pulse-h5-mindmap-stage">
      <div class="pulse-h5-mindmap-canvas" style="width:${scaledW}px;height:${scaledH}px">
        <div style="transform:scale(${clamped});transform-origin:0 0;width:${width}px;height:${height}px">${svg}</div>
      </div>
    </div>
  `;
}
