import type { CanvasNode } from '../../../../shared/canvas';
import { toFileUrl } from '../../utils/fileUrl';
import {
  extractNodeArtifactId,
  extractNodeMcpAppBinding,
  renderArtifactPreviewHtml,
  type MobileArtifactPreviewState,
} from './mobile/artifactPreview';
import { renderMindmapReaderHtml, renderMindmapThumbnailHtml } from './mobileMindmapRender';

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderSimpleMarkdown(md: string): string {
  const lines = escapeHtml(md).split('\n');
  let html = '';
  let inCode = false;
  for (const line of lines) {
    if (line.startsWith('```')) {
      html += inCode ? '</code></pre>' : '<pre class="pulse-h5-code"><code>';
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      html += `${line}\n`;
      continue;
    }
    const inline = line
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code class="pulse-h5-inline-code">$1</code>');
    if (inline.startsWith('### ')) html += `<h4>${inline.slice(4)}</h4>`;
    else if (inline.startsWith('## ')) html += `<h3>${inline.slice(3)}</h3>`;
    else if (inline.startsWith('# ')) html += `<h2>${inline.slice(2)}</h2>`;
    else if (inline.startsWith('- ')) html += `<div class="pulse-h5-li">• ${inline.slice(2)}</div>`;
    else if (inline.trim() === '') html += '<div class="pulse-h5-gap"></div>';
    else html += `<p>${inline}</p>`;
  }
  if (inCode) html += '</code></pre>';
  return html;
}

export function nodeData(node: CanvasNode): Record<string, unknown> {
  return (node.data ?? {}) as Record<string, unknown>;
}

export function extractNodeImagePath(node: CanvasNode): string {
  if (node.type !== 'image') return '';
  const data = nodeData(node);
  const raw = typeof data.filePath === 'string' ? data.filePath : '';
  return raw.trim() ? toFileUrl(raw.trim()) : '';
}

export function extractMindmapTopics(node: CanvasNode): string[] {
  if (node.type !== 'mindmap') return [];
  const root = nodeData(node).root as { text?: string; children?: Array<{ text?: string }> } | undefined;
  if (!root || typeof root !== 'object') return [];
  const out: string[] = [];
  if (typeof root.text === 'string' && root.text.trim()) out.push(root.text.trim());
  if (Array.isArray(root.children)) {
    for (const child of root.children.slice(0, 6)) {
      if (typeof child?.text === 'string' && child.text.trim()) out.push(child.text.trim());
    }
  }
  return out;
}

export function extractNodeText(node: CanvasNode): string {
  const data = nodeData(node);
  if (typeof data.content === 'string' && data.content.trim()) return data.content;
  if (typeof data.text === 'string' && data.text.trim()) return data.text;
  if (typeof data.url === 'string' && data.url.trim()) return data.url;
  const topics = extractMindmapTopics(node);
  if (topics.length > 0) return topics.map((t, i) => (i === 0 ? `# ${t}` : `- ${t}`)).join('\n');
  return '';
}

export function extractHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url.slice(0, 32);
  }
}

export function nodeTypeLabel(type: string): string {
  switch (type) {
    case 'text':
      return '笔记';
    case 'file':
      return '文件';
    case 'iframe':
    case 'url':
      return '网页';
    case 'image':
      return '图片';
    case 'mindmap':
      return '导图';
    case 'terminal':
      return '终端';
    case 'agent':
      return 'Agent';
    default:
      return type;
  }
}

export function findParentFrame(node: CanvasNode, frames: CanvasNode[]): CanvasNode | undefined {
  return frames.find(
    (f) =>
      node.x >= f.x &&
      node.y >= f.y &&
      node.x <= f.x + (f.width ?? 0) &&
      node.y <= f.y + (f.height ?? 0),
  );
}

export function renderCardHtml(node: CanvasNode, frames: CanvasNode[]): string {
  const parentFrame = findParentFrame(node, frames);
  const imgSrc = extractNodeImagePath(node);
  const mindmapThumb = node.type === 'mindmap' ? renderMindmapThumbnailHtml(node) : '';
  const data = nodeData(node);
  const urlStr = typeof data.url === 'string' ? data.url.trim() : '';

  let bodyHtml = '';
  if (imgSrc) {
    bodyHtml = `<img class="pulse-h5-card-img" src="${escapeHtml(imgSrc)}" alt="${escapeHtml(node.title || '图片')}" loading="lazy" />`;
  } else if (mindmapThumb) {
    bodyHtml = mindmapThumb;
  } else if (urlStr) {
    bodyHtml = `<div class="pulse-h5-card-url">${escapeHtml(extractHostname(urlStr))}</div>`;
  } else {
    const rawText = extractNodeText(node).replace(/^#+\s*/gm, '').replace(/[*`]/g, '').trim();
    const preview = rawText.slice(0, 110);
    bodyHtml = preview ? `<div class="pulse-h5-card-preview">${escapeHtml(preview)}</div>` : '';
  }

  return `
    <button type="button" class="pulse-h5-card" data-h5-node="${escapeHtml(node.id)}" data-type="${escapeHtml(node.type)}">
      <div class="pulse-h5-card-head">
        <span class="pulse-h5-badge">${escapeHtml(nodeTypeLabel(node.type))}</span>
        ${parentFrame?.title ? `<span class="pulse-h5-frame-tag">${escapeHtml(parentFrame.title)}</span>` : ''}
      </div>
      <div class="pulse-h5-card-title">${escapeHtml(node.title || '未命名节点')}</div>
      ${bodyHtml}
    </button>
  `;
}

export function renderReaderHtml(
  node: CanvasNode,
  workspaceName: string,
  terminalOutput?: string,
  mindmapZoom = 1,
  artifactState?: MobileArtifactPreviewState,
): string {
  const imgSrc = extractNodeImagePath(node);
  const data = nodeData(node);
  const urlStr = typeof data.url === 'string' ? data.url.trim() : '';
  const artifactId = extractNodeArtifactId(node);
  const body = extractNodeText(node);

  let contentHtml = '';
  if (node.type === 'mindmap') {
    contentHtml = renderMindmapReaderHtml(node, mindmapZoom);
  } else if (node.type === 'terminal') {
    const outputText = terminalOutput?.trim()
      ? escapeHtml(terminalOutput)
      : '暂无终端输出（终端可能尚未启动）';
    contentHtml = `
      <div class="pulse-h5-term-head">
        <span>远程终端输出</span>
        <button type="button" class="pulse-h5-ws-action" data-h5-action="refresh-term">刷新输出</button>
      </div>
      <pre class="pulse-h5-terminal"><code>${outputText}</code></pre>
    `;
  } else if (imgSrc) {
    contentHtml = `<img class="pulse-h5-reader-img" src="${escapeHtml(imgSrc)}" alt="${escapeHtml(node.title || '图片')}" />`;
  } else if ((artifactId && !urlStr) || extractNodeMcpAppBinding(node)) {
    contentHtml = renderArtifactPreviewHtml(node, artifactState);
  } else if (urlStr) {
    contentHtml = `
      <div class="pulse-h5-reader-link-box">
        <div class="pulse-h5-reader-link-host">${escapeHtml(extractHostname(urlStr))}</div>
        <a class="pulse-h5-reader-link-btn" href="${escapeHtml(urlStr)}" target="_blank" rel="noopener noreferrer">在新标签页打开 ↗</a>
      </div>
      <iframe class="pulse-h5-reader-iframe" src="${escapeHtml(urlStr)}" title="${escapeHtml(node.title || extractHostname(urlStr))}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" referrerpolicy="no-referrer" loading="lazy"></iframe>
    `;
  } else if (body) {
    contentHtml = renderSimpleMarkdown(body);
  } else {
    contentHtml = '<p class="pulse-h5-empty">暂无文本内容</p>';
  }

  return `
    <div class="pulse-h5-reader-meta">
      <span class="pulse-h5-badge">${escapeHtml(nodeTypeLabel(node.type))}</span>
      <span>${escapeHtml(workspaceName)}</span>
    </div>
    <h1 class="pulse-h5-reader-title">${escapeHtml(node.title || '未命名节点')}</h1>
    <div class="pulse-h5-reader-body">${contentHtml}</div>
  `;
}

export function renderReaderEditorHtml(node: CanvasNode, workspaceName: string): string {
  const data = nodeData(node);
  const isUrl = node.type === 'iframe';
  const bodyVal = isUrl
    ? typeof data.url === 'string'
      ? data.url
      : ''
    : typeof data.content === 'string'
      ? data.content
      : typeof data.text === 'string'
        ? data.text
        : '';
  const bodyField = isUrl
    ? `<input id="pulse-h5-edit-body" class="pulse-h5-field" type="url" value="${escapeHtml(bodyVal)}" placeholder="https://..." />`
    : node.type === 'text' || node.type === 'file'
      ? `<textarea id="pulse-h5-edit-body" class="pulse-h5-field pulse-h5-textarea" rows="10" placeholder="Markdown 内容...">${escapeHtml(bodyVal)}</textarea>`
      : '';

  return `
    <form class="pulse-h5-edit-form" id="pulse-h5-edit-form">
      <div class="pulse-h5-reader-meta">${escapeHtml(workspaceName)} · 编辑中</div>
      <input id="pulse-h5-edit-title" class="pulse-h5-field" type="text" value="${escapeHtml(node.title || '')}" placeholder="节点标题" />
      ${bodyField}
      <p id="pulse-h5-edit-error" class="pulse-h5-sheet-error" hidden></p>
      <div class="pulse-h5-edit-actions">
        <button type="button" class="pulse-h5-menu-btn pulse-h5-menu-btn--danger" data-h5-action="delete-node">删除卡片</button>
        <button type="submit" class="pulse-h5-sheet-submit">保存修改</button>
      </div>
    </form>
  `;
}

export type CardFilter = { kind: 'all' } | { kind: 'type'; type: string } | { kind: 'frame'; frameId: string };

/** Build filter chip HTML for node types and canvas Frames. */
export function renderFilterChipsHtml(
  contentNodes: CanvasNode[],
  frames: CanvasNode[],
  activeFilter: CardFilter,
): string {
  const typeCounts = new Map<string, number>();
  for (const node of contentNodes) {
    typeCounts.set(node.type, (typeCounts.get(node.type) ?? 0) + 1);
  }
  const chips: string[] = [
    `<button type="button" class="pulse-h5-chip ${activeFilter.kind === 'all' ? 'is-active' : ''}" data-filter-kind="all">全部 <span class="pulse-h5-chip-count">${contentNodes.length}</span></button>`,
  ];
  for (const [type, count] of typeCounts.entries()) {
    const active = activeFilter.kind === 'type' && activeFilter.type === type;
    chips.push(
      `<button type="button" class="pulse-h5-chip ${active ? 'is-active' : ''}" data-filter-kind="type" data-filter-value="${escapeHtml(type)}">${escapeHtml(nodeTypeLabel(type))} <span class="pulse-h5-chip-count">${count}</span></button>`,
    );
  }
  for (const frame of frames) {
    const label = (frame.title || '分组').trim();
    const active = activeFilter.kind === 'frame' && activeFilter.frameId === frame.id;
    chips.push(
      `<button type="button" class="pulse-h5-chip pulse-h5-chip--frame ${active ? 'is-active' : ''}" data-filter-kind="frame" data-filter-value="${escapeHtml(frame.id)}"># ${escapeHtml(label)}</button>`,
    );
  }
  return chips.join('');
}

/** Build empty state markup for the mobile cards view. */
export function renderCardsEmptyHtml(hasQuery: boolean, canEdit: boolean): string {
  if (hasQuery) {
    return '<div class="pulse-h5-empty"><div class="pulse-h5-empty-title">未找到匹配的卡片</div><div class="pulse-h5-empty-desc">试试更换关键词或切换筛选分类</div></div>';
  }
  return `
    <div class="pulse-h5-empty">
      <div class="pulse-h5-empty-title">当前工作区还没有卡片</div>
      <div class="pulse-h5-empty-desc">新建笔记、图片或网页卡片，也可以在「对话」里让 Agent 帮你整理</div>
      ${canEdit ? '<button type="button" class="pulse-h5-empty-cta" data-h5-action="quick-create">+ 新建第一张卡片</button>' : ''}
    </div>
  `;
}

/** Parse a filter chip click into the next CardFilter, or null if unrelated. */
export function resolveCardFilterClick(target: Element | null): CardFilter | null {
  const btn = target?.closest<HTMLButtonElement>('[data-filter-kind]');
  if (!btn) return null;
  const kind = btn.dataset.filterKind;
  const val = btn.dataset.filterValue ?? '';
  if (kind === 'all') return { kind: 'all' };
  if (kind === 'type' && val) return { kind: 'type', type: val };
  if (kind === 'frame' && val) return { kind: 'frame', frameId: val };
  return null;
}

/** Filter canvas content nodes by active type/frame chip and search query. */
export function filterContentNodes(
  contentNodes: CanvasNode[],
  frames: CanvasNode[],
  activeFilter: CardFilter,
  searchQuery: string,
): CanvasNode[] {
  const q = searchQuery.trim().toLowerCase();
  // Keep search and chip results in canvas order. Sort a copy so the canvas
  // keeps its stacking order and legacy cards with no timestamp stay stable.
  if (!q && activeFilter.kind === 'all') {
    return [...contentNodes].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }
  return contentNodes.filter((n) => {
    if (activeFilter.kind === 'type' && n.type !== activeFilter.type) return false;
    if (activeFilter.kind === 'frame' && findParentFrame(n, frames)?.id !== activeFilter.frameId) return false;
    if (!q) return true;
    const title = (n.title ?? '').toLowerCase();
    const body = extractNodeText(n).toLowerCase();
    return title.includes(q) || body.includes(q);
  });
}

/** Resolve next mindmap zoom level from a click inside the reader body, or null if unrelated. */
export function resolveMindmapZoomAction(target: Element | null, currentZoom: number): number | null {
  if (target?.closest('[data-h5-action="mm-zoom-in"]')) {
    return Math.min(2, Math.round((currentZoom + 0.25) * 100) / 100);
  }
  if (target?.closest('[data-h5-action="mm-zoom-out"]')) {
    return Math.max(0.5, Math.round((currentZoom - 0.25) * 100) / 100);
  }
  if (target?.closest('[data-h5-action="mm-zoom-reset"]')) {
    return 1;
  }
  return null;
}

/** Remove all H5 mobile shell DOM nodes and root dataset attributes on unmount. */
export function cleanupMobileShellDom(host: HTMLElement): void {
  document.getElementById('pulse-h5-sheet-backdrop')?.remove();
  document.getElementById('pulse-h5-drawer-backdrop')?.remove();
  document.getElementById('pulse-h5-node-sheet-backdrop')?.remove();
  document.getElementById('pulse-h5-toast')?.remove();
  host.remove();
  delete document.documentElement.dataset.pulseH5Tab;
  delete document.documentElement.dataset.pulseH5Global;
  delete document.documentElement.dataset.pulseH5Modal;
}


export interface MobileWorkspaceItem {
  id: string;
  name: string;
  folderId?: string;
  icon?: unknown;
}

export interface MobileWorkspaceFolder {
  id: string;
  name: string;
  icon?: unknown;
  parentId?: string;
}

/** Load the workspace manifest list, folders, and active workspace id from the Web store. */
export async function loadMobileWorkspaces(
  loadStore: (id: string) => Promise<{ ok: boolean; data?: unknown }>,
): Promise<{ workspaces: MobileWorkspaceItem[]; folders: MobileWorkspaceFolder[]; activeId?: string } | null> {
  const manifest = await loadStore('__workspaces__');
  const raw = manifest.data as {
    workspaces?: MobileWorkspaceItem[];
    folders?: MobileWorkspaceFolder[];
    activeId?: string;
  } | null;
  if (!manifest.ok || !Array.isArray(raw?.workspaces)) return null;
  return {
    workspaces: raw.workspaces,
    folders: Array.isArray(raw?.folders) ? raw.folders : [],
    activeId: raw?.activeId,
  };
}

/** Crisp inline SVG icons for H5 mobile chrome (avoids iOS font baseline misalignment). */
export const H5_ICONS = {
  drawer:
    '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><line x1="4" y1="8" x2="20" y2="8"/><line x1="4" y1="15" x2="14" y2="15"/></svg>',
  plus: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
  history:
    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
  chevronDown:
    '<svg class="pulse-h5-chevron" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>',
  more: '<svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
  close:
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  back: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>',
  workspace:
    '<svg class="pulse-h5-ws-svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><rect x="7" y="8" width="4" height="4" rx="1"/><circle cx="15.5" cy="14" r="2"/></svg>',
  folder:
    '<svg class="pulse-h5-ws-svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
} as const;

function renderWorkspaceIconHtml(icon: unknown): string {
  if (icon && typeof icon === 'object') {
    const rec = icon as { kind?: unknown; value?: unknown };
    if (rec.kind === 'emoji' && typeof rec.value === 'string' && rec.value.trim()) {
      return `<span class="pulse-h5-ws-emoji" aria-hidden="true">${escapeHtml(rec.value.trim())}</span>`;
    }
  }
  return H5_ICONS.workspace;
}

function hostLabelFromEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).host || endpoint;
  } catch {
    return endpoint;
  }
}

export function renderDrawerWorkspaceRows(opts: {
  agentLanguage?: 'zh' | 'en';
  workspaces: readonly MobileWorkspaceItem[];
  folders?: readonly MobileWorkspaceFolder[];
  activeWorkspaceId: string;
  isGlobalActive: boolean;
  canRemove: boolean;
  currentEndpoint?: string;
  savedWorkspaces?: ReadonlyArray<{ workspaceId: string; endpoint: string; shareLabel?: string }>;
}): string {
  const en = opts.agentLanguage === 'en';
  if (opts.workspaces.length === 0) {
    if (opts.agentLanguage) {
      return `<div class="pulse-h5-drawer-empty">${en ? 'No workspaces on this device' : '当前设备暂无工作区'}</div>`;
    }
    return '<div class="pulse-h5-drawer-empty">暂无已绑定工作区，可在下方新建或加入分享</div>';
  }
  const renderRow = (w: MobileWorkspaceItem, nested = false) => `
    <div class="pulse-h5-drawer-row${nested ? ' is-nested' : ''}">
      <button type="button" class="pulse-h5-drawer-item${!opts.isGlobalActive && w.id === opts.activeWorkspaceId ? ' is-active' : ''}" data-drawer-ws="${escapeHtml(w.id)}">
        <span class="pulse-h5-drawer-item-inner">${renderWorkspaceIconHtml(w.icon)}<span>${escapeHtml(w.name)}</span></span>
      </button>
      ${
        opts.canRemove
          ? `<button type="button" class="pulse-h5-drawer-remove" data-drawer-remove-ws="${escapeHtml(w.id)}" title="${en ? 'Remove workspace' : '移除工作区'}" aria-label="${en ? 'Remove workspace' : '移除工作区'}">${H5_ICONS.close}</button>`
          : ''
      }
    </div>`;

  const currentEp = opts.currentEndpoint?.replace(/\/+$/, '');
  const savedById = new Map((opts.savedWorkspaces ?? []).map((s) => [s.workspaceId, s]));
  const primaryList: MobileWorkspaceItem[] = [];
  const externalGroups = new Map<string, MobileWorkspaceItem[]>();
  for (const w of opts.workspaces) {
    const saved = savedById.get(w.id);
    const savedEp = saved?.endpoint.replace(/\/+$/, '');
    const isOtherHost = Boolean(currentEp && savedEp && savedEp !== currentEp);
    if (saved?.shareLabel && isOtherHost) {
      const shared = en ? 'Shared with me' : '共享给我';
      const bucket = externalGroups.get(shared) ?? [];
      bucket.push(w);
      externalGroups.set(shared, bucket);
    } else if (isOtherHost && savedEp) {
      const label = `${en ? 'From' : '来自'} ${hostLabelFromEndpoint(savedEp)}`;
      const bucket = externalGroups.get(label) ?? [];
      bucket.push(w);
      externalGroups.set(label, bucket);
    } else {
      primaryList.push(w);
    }
  }

  const folders = opts.folders ?? [];
  const folderIds = new Set(folders.map((f) => f.id));
  const grouped = new Map<string, MobileWorkspaceItem[]>();
  const ungrouped: MobileWorkspaceItem[] = [];
  for (const w of primaryList) {
    if (w.folderId && folderIds.has(w.folderId)) {
      const bucket = grouped.get(w.folderId) ?? [];
      bucket.push(w);
      grouped.set(w.folderId, bucket);
    } else {
      ungrouped.push(w);
    }
  }
  const parts: string[] = [];
  for (const f of folders) {
    const items = grouped.get(f.id);
    if (!items || items.length === 0) continue;
    parts.push(`<div class="pulse-h5-drawer-folder">${H5_ICONS.folder}<span>${escapeHtml(f.name)}</span></div>`);
    parts.push(...items.map((w) => renderRow(w, true)));
  }
  parts.push(...ungrouped.map((w) => renderRow(w, false)));
  for (const [label, items] of externalGroups) {
    parts.push(`<div class="pulse-h5-drawer-label">${escapeHtml(label)}</div>`);
    parts.push(...items.map((w) => renderRow(w, false)));
  }
  return parts.join('');
}
