import type { CanvasNode, CanvasSaveData } from '../../../../shared/canvas';
import type { CanvasWorkspaceApi } from '../../../../shared/api/workspace-api';
import { clearWebHostCredentials } from './authGate';
import { H5_ICONS, escapeHtml } from './mobileCardsRender';
import { mountAnimatedBackdrop } from './mobileDrawer';
import { WEB_HOST_PRIMARY_KEY, type WebHostAuthSession } from './types';

type CreateKind = 'text' | 'image' | 'iframe';

function pickNewNodePosition(nodes: CanvasNode[], frame?: CanvasNode): { x: number; y: number } {
  if (frame) {
    return {
      x: Math.round(frame.x + 32),
      y: Math.round(frame.y + 64),
    };
  }
  const content = nodes.filter((n) => n.type !== 'frame');
  if (content.length === 0) return { x: 120, y: 120 };
  let maxRight = -Infinity;
  let sumY = 0;
  for (const n of content) {
    const right = (typeof n.x === 'number' ? n.x : 0) + (typeof n.width === 'number' ? n.width : 320);
    if (right > maxRight) maxRight = right;
    sumY += typeof n.y === 'number' ? n.y : 0;
  }
  return { x: Math.round(maxRight + 48), y: Math.round(sumY / content.length) };
}

function readFileAsBase64(file: File): Promise<{ base64: string; ext: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '');
      const base64 = dataUrl.split(',')[1] ?? '';
      if (!base64) {
        reject(new Error('无法读取图片内容'));
        return;
      }
      const ext = file.type.replace('image/', '').split(';')[0] || 'png';
      resolve({ base64, ext });
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

export function openQuickCreateSheet(opts: {
  api: CanvasWorkspaceApi;
  workspaceId: string;
  frames: CanvasNode[];
  onCreated: () => void;
}): void {
  document.getElementById('pulse-h5-sheet-backdrop')?.remove();
  const backdrop = document.createElement('div');
  backdrop.id = 'pulse-h5-sheet-backdrop';
  backdrop.className = 'pulse-h5-sheet-backdrop';

  const frameOptions = [
    '<option value="">无分组（画布空白处）</option>',
    ...opts.frames.map((f) => `<option value="${escapeHtml(f.id)}"># ${escapeHtml(f.title || '分组')}</option>`),
  ].join('');

  backdrop.innerHTML = `
    <form class="pulse-h5-sheet" id="pulse-h5-create-form">
      <div class="pulse-h5-sheet-handle" aria-hidden="true"></div>
      <div class="pulse-h5-sheet-head">
        <span class="pulse-h5-sheet-title">快速新建卡片</span>
        <button type="button" class="pulse-h5-sheet-close" data-sheet-close aria-label="关闭">${H5_ICONS.close}</button>
      </div>
      <div class="pulse-h5-sheet-tabs">
        <button type="button" class="pulse-h5-chip is-active" data-create-kind="text">笔记</button>
        <button type="button" class="pulse-h5-chip" data-create-kind="image">图片</button>
        <button type="button" class="pulse-h5-chip" data-create-kind="iframe">网页链接</button>
      </div>
      <div class="pulse-h5-sheet-body">
        <input id="pulse-h5-create-title" class="pulse-h5-field" type="text" placeholder="标题（可选）" autocomplete="off" />
        <textarea id="pulse-h5-create-content" class="pulse-h5-field pulse-h5-textarea" rows="4" placeholder="写下想法、待办或 Markdown 笔记..."></textarea>
        <div id="pulse-h5-create-image-wrap" hidden>
          <input id="pulse-h5-create-file" class="pulse-h5-field" type="file" accept="image/*" />
        </div>
        <div id="pulse-h5-create-url-wrap" hidden>
          <input id="pulse-h5-create-url" class="pulse-h5-field" type="url" placeholder="https://..." autocomplete="off" />
        </div>
        ${
          opts.frames.length > 0
            ? `<select id="pulse-h5-create-frame" class="pulse-h5-field">${frameOptions}</select>`
            : ''
        }
        <p id="pulse-h5-create-error" class="pulse-h5-sheet-error" hidden></p>
        <button type="submit" id="pulse-h5-create-submit" class="pulse-h5-sheet-submit">保存到画布</button>
      </div>
    </form>
  `;

  let kind: CreateKind = 'text';
  const form = backdrop.querySelector<HTMLFormElement>('#pulse-h5-create-form')!;
  const titleEl = backdrop.querySelector<HTMLInputElement>('#pulse-h5-create-title')!;
  const contentEl = backdrop.querySelector<HTMLTextAreaElement>('#pulse-h5-create-content')!;
  const imageWrap = backdrop.querySelector<HTMLElement>('#pulse-h5-create-image-wrap')!;
  const fileEl = backdrop.querySelector<HTMLInputElement>('#pulse-h5-create-file')!;
  const urlWrap = backdrop.querySelector<HTMLElement>('#pulse-h5-create-url-wrap')!;
  const urlEl = backdrop.querySelector<HTMLInputElement>('#pulse-h5-create-url')!;
  const frameEl = backdrop.querySelector<HTMLSelectElement>('#pulse-h5-create-frame');
  const errorEl = backdrop.querySelector<HTMLElement>('#pulse-h5-create-error')!;
  const submitBtn = backdrop.querySelector<HTMLButtonElement>('#pulse-h5-create-submit')!;

  const close = mountAnimatedBackdrop(backdrop, form, 'y');
  backdrop.querySelector('[data-sheet-close]')?.addEventListener('click', close);

  const kindButtons = Array.from(backdrop.querySelectorAll<HTMLButtonElement>('[data-create-kind]'));
  kindButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      kind = (btn.dataset.createKind as CreateKind) || 'text';
      kindButtons.forEach((b) => b.classList.toggle('is-active', b === btn));
      contentEl.hidden = kind !== 'text';
      imageWrap.hidden = kind !== 'image';
      urlWrap.hidden = kind !== 'iframe';
      errorEl.hidden = true;
    });
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorEl.hidden = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '保存中...';

    try {
      const title = titleEl.value.trim();
      const id = `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      let data: Record<string, unknown> = {};
      let resolvedTitle = title;
      let width = 360;
      let height = 240;

      if (kind === 'text') {
        const content = contentEl.value.trim();
        if (!title && !content) throw new Error('请输入标题或正文内容');
        resolvedTitle = title || content.split('\n')[0].replace(/^#+\s*/, '').slice(0, 40) || '新建笔记';
        data = { content };
      } else if (kind === 'image') {
        const file = fileEl.files?.[0];
        if (!file) throw new Error('请选择或拍摄一张图片');
        const { base64, ext } = await readFileAsBase64(file);
        const saved = await opts.api.file.saveImage(opts.workspaceId, base64, ext);
        if (!saved.ok || !saved.filePath) throw new Error(saved.error || '图片上传失败');
        resolvedTitle = title || file.name.replace(/\.[^.]+$/, '') || '图片';
        data = { filePath: saved.filePath };
        width = 340;
        height = 260;
      } else {
        const url = urlEl.value.trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('请输入以 http:// 或 https:// 开头的链接');
        resolvedTitle = title || url.replace(/^https?:\/\//i, '').slice(0, 40);
        data = { url };
        width = 440;
        height = 320;
      }

      const loaded = await opts.api.store.load(opts.workspaceId);
      const existing = (loaded.data ?? { version: 1, nodes: [], edges: [] }) as CanvasSaveData;
      const nodes = Array.isArray(existing.nodes) ? [...existing.nodes] : [];
      const selectedFrame = frameEl?.value ? nodes.find((n) => n.id === frameEl.value) : undefined;
      const pos = pickNewNodePosition(nodes, selectedFrame);
      const nextNode = {
        id,
        type: kind,
        title: resolvedTitle,
        x: pos.x,
        y: pos.y,
        width,
        height,
        data,
      } as unknown as CanvasNode;
      nodes.push(nextNode);
      const saved = await opts.api.store.save(opts.workspaceId, { ...existing, nodes });
      if (!saved.ok) throw new Error(saved.error || '保存画布失败');
      close();
      opts.onCreated();
    } catch (err) {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
      errorEl.hidden = false;
      submitBtn.disabled = false;
      submitBtn.textContent = '保存到画布';
    }
  });
}

/** Attaches a left-edge swipe-right gesture on the Reader overlay to return smoothly to Cards. */
export function bindReaderEdgeSwipe(
  readerOverlay: HTMLElement,
  isOpen: () => boolean,
  onClose: () => void,
): void {
  let start: { x: number; y: number } | null = null;
  let swipeDx = 0;
  readerOverlay.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 1 || !isOpen()) return;
      const x = e.touches[0].clientX;
      start = x < 36 ? { x, y: e.touches[0].clientY } : null;
      swipeDx = 0;
    },
    { passive: true },
  );
  readerOverlay.addEventListener(
    'touchmove',
    (e) => {
      if (!start || e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - start.x;
      const dy = Math.abs(e.touches[0].clientY - start.y);
      if (dx > 10 && dx > dy * 1.2) {
        swipeDx = dx;
        readerOverlay.style.transition = 'none';
        readerOverlay.style.transform = `translate3d(${dx}px, 0, 0)`;
      }
    },
    { passive: true },
  );
  const finish = () => {
    if (!start) return;
    readerOverlay.style.transition = '';
    readerOverlay.style.transform = '';
    if (swipeDx > 80) onClose();
    start = null;
    swipeDx = 0;
  };
  readerOverlay.addEventListener('touchend', finish, { passive: true });
  readerOverlay.addEventListener('touchcancel', finish, { passive: true });
}

export function openCreateWorkspaceSheet(opts: { onCreate: (name: string) => void }): void {
  document.getElementById('pulse-h5-sheet-backdrop')?.remove();
  const backdrop = document.createElement('div');
  backdrop.id = 'pulse-h5-sheet-backdrop';
  backdrop.className = 'pulse-h5-sheet-backdrop';
  backdrop.innerHTML = `
    <form class="pulse-h5-sheet" id="pulse-h5-new-ws-form">
      <div class="pulse-h5-sheet-handle" aria-hidden="true"></div>
      <div class="pulse-h5-sheet-head">
        <span class="pulse-h5-sheet-title">新建工作区</span>
        <button type="button" class="pulse-h5-sheet-close" data-sheet-close aria-label="关闭">${H5_ICONS.close}</button>
      </div>
      <div class="pulse-h5-sheet-body">
        <input id="pulse-h5-new-ws-name" class="pulse-h5-field" type="text" placeholder="工作区名称（留空使用默认名）" autocomplete="off" />
        <button type="submit" class="pulse-h5-sheet-submit">创建工作区</button>
      </div>
    </form>
  `;
  const form = backdrop.querySelector<HTMLFormElement>('#pulse-h5-new-ws-form')!;
  const input = backdrop.querySelector<HTMLInputElement>('#pulse-h5-new-ws-name')!;
  const close = mountAnimatedBackdrop(backdrop, form, 'y');
  backdrop.querySelector('[data-sheet-close]')?.addEventListener('click', close);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = input.value.trim();
    close();
    opts.onCreate(name);
  });
}

export function openConnectionMenuSheet(opts: {
  api: CanvasWorkspaceApi;
  session: WebHostAuthSession;
  workspaceId: string;
  workspaceName?: string;
}): void {
  document.getElementById('pulse-h5-sheet-backdrop')?.remove();
  const backdrop = document.createElement('div');
  backdrop.id = 'pulse-h5-sheet-backdrop';
  backdrop.className = 'pulse-h5-sheet-backdrop';
  const roleLabel =
    opts.session.role === 'admin'
      ? '管理员'
      : opts.session.role === 'collaborator'
        ? '协作者'
        : opts.session.role === 'editor'
          ? '编辑者'
          : '只读访客';
  const shareLabel = opts.workspaceName
    ? `复制「${escapeHtml(opts.workspaceName)}」分享链接`
    : '复制当前工作区分享链接';

  backdrop.innerHTML = `
    <div class="pulse-h5-sheet">
      <div class="pulse-h5-sheet-handle" aria-hidden="true"></div>
      <div class="pulse-h5-sheet-head">
        <span class="pulse-h5-sheet-title">连接与更多</span>
        <button type="button" class="pulse-h5-sheet-close" data-sheet-close aria-label="关闭">${H5_ICONS.close}</button>
      </div>
      <div class="pulse-h5-sheet-body">
        <div class="pulse-h5-conn-meta">
          <div>节点：${escapeHtml(opts.session.endpoint)}</div>
          <div>身份：${escapeHtml(opts.session.senderName || 'Web')} · ${roleLabel}</div>
        </div>
        ${
          opts.session.role !== 'viewer'
            ? '<button type="button" class="pulse-h5-menu-btn" data-menu-action="model">配置 Agent 模型</button>'
            : ''
        }
        ${opts.workspaceId ? `<button type="button" class="pulse-h5-menu-btn" data-menu-action="share">${shareLabel}</button>` : ''}
        <button type="button" class="pulse-h5-menu-btn pulse-h5-menu-btn--danger" data-menu-action="logout">切换 / 退出 VPS 连接</button>
        <p id="pulse-h5-menu-status" class="pulse-h5-sheet-status" hidden></p>
      </div>
    </div>
  `;

  const statusEl = backdrop.querySelector<HTMLElement>('#pulse-h5-menu-status')!;
  const close = mountAnimatedBackdrop(backdrop, backdrop.querySelector<HTMLElement>('.pulse-h5-sheet'), 'y');
  backdrop.querySelector('[data-sheet-close]')?.addEventListener('click', close);

  backdrop.querySelector('[data-menu-action="model"]')?.addEventListener('click', () => {
    close();
    window.dispatchEvent(new CustomEvent('pulse-web-open-model-settings'));
  });

  backdrop.querySelector('[data-menu-action="share"]')?.addEventListener('click', async () => {
    statusEl.hidden = false;
    statusEl.textContent = '生成分享链接中...';
    try {
      let urlToCopy = window.location.href;
      if (opts.session.role === 'admin' && opts.workspaceId && opts.api.remoteVps.createShare) {
        const res = await opts.api.remoteVps.createShare(opts.workspaceId, {
          role: 'collaborator',
          label: 'H5 Share',
          expiresInHours: 7 * 24,
        });
        if (res.ok && res.inviteCode) {
          urlToCopy = `${window.location.origin}/?invite=${encodeURIComponent(res.inviteCode)}`;
        }
      }
      await navigator.clipboard?.writeText(urlToCopy);
      statusEl.textContent = '已复制分享链接';
    } catch {
      statusEl.textContent = '复制失败，请检查浏览器剪贴板权限';
    }
  });

  backdrop.querySelector('[data-menu-action="logout"]')?.addEventListener('click', () => {
    clearWebHostCredentials();
    try {
      window.localStorage.removeItem(WEB_HOST_PRIMARY_KEY);
    } catch {
      // Ignore storage errors.
    }
    window.location.reload();
  });
}

/** Populate the shared contentEditable ChatInput (or textarea fallback) and focus it. */
export function prefillChatComposer(text: string): void {
  const apply = () => {
    const editable =
      document.querySelector<HTMLElement>('.chat-page [contenteditable="true"][role="textbox"]') ??
      document.querySelector<HTMLElement>('.right-dock [contenteditable="true"][role="textbox"]') ??
      document.querySelector<HTMLElement>('.chat-page [contenteditable="true"]') ??
      document.querySelector<HTMLElement>('.right-dock [contenteditable="true"]');
    if (editable) {
      if (!(editable.textContent ?? '').trim()) {
        editable.textContent = text;
        editable.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
      editable.focus();
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(editable);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return true;
    }
    const textarea = document.querySelector<HTMLTextAreaElement>('.right-dock textarea');
    if (textarea) {
      if (!textarea.value.trim()) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
        setter?.call(textarea, text);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      }
      textarea.focus();
      return true;
    }
    return false;
  };
  if (apply()) return;
  window.setTimeout(() => {
    if (!apply()) window.setTimeout(apply, 180);
  }, 80);
}

/** Delete a node and its incident edges from a workspace. */
export async function deleteMobileNode(
  api: CanvasWorkspaceApi,
  workspaceId: string,
  nodeId: string,
): Promise<boolean> {
  const loaded = await api.store.load(workspaceId);
  const existing = loaded.data;
  if (!existing) return false;
  const nodes = (existing.nodes ?? []).filter((n) => n.id !== nodeId);
  const edges = (existing.edges ?? []).filter((e) => {
    const rec = e as unknown as {
      fromNode?: string;
      toNode?: string;
      source?: { nodeId?: string };
      target?: { nodeId?: string };
    };
    return (
      rec.fromNode !== nodeId &&
      rec.toNode !== nodeId &&
      rec.source?.nodeId !== nodeId &&
      rec.target?.nodeId !== nodeId
    );
  });
  const saved = await api.store.save(workspaceId, { ...existing, nodes, edges });
  return Boolean(saved.ok);
}

/** Persist title/body edits for a node, writing backing markdown files when applicable. */
export async function saveMobileNodeEdit(
  api: CanvasWorkspaceApi,
  workspaceId: string,
  nodeId: string,
  titleVal: string,
  bodyVal: string | undefined,
): Promise<{ ok: boolean; error?: string }> {
  const loaded = await api.store.load(workspaceId);
  const existing = loaded.data;
  if (!existing) return { ok: false, error: '无法加载工作区' };
  const targetNode = (existing.nodes ?? []).find((n) => n.id === nodeId);
  const filePath =
    targetNode?.type === 'file' ? ((targetNode.data as { filePath?: string } | undefined)?.filePath ?? '') : '';
  if (filePath && bodyVal !== undefined) {
    const written = await api.file.write(filePath, bodyVal);
    if (!written.ok) return { ok: false, error: written.error || '写入笔记文件失败' };
  }
  const nodes = (existing.nodes ?? []).map((n) => {
    if (n.id !== nodeId) return n;
    const prevData = (n.data ?? {}) as Record<string, unknown>;
    const nextData =
      bodyVal === undefined
        ? prevData
        : n.type === 'iframe'
          ? { ...prevData, url: bodyVal.trim() }
          : { ...prevData, content: bodyVal, saved: true, modified: false };
    return { ...n, title: titleVal || n.title, data: nextData } as CanvasNode;
  });
  const saved = await api.store.save(workspaceId, { ...existing, nodes });
  return saved.ok ? { ok: true } : { ok: false, error: saved.error || '保存失败' };
}

/** Handles inline reader edit form submission with button loading state and inline error feedback. */
export async function submitMobileEditForm(
  form: HTMLFormElement,
  api: CanvasWorkspaceApi,
  workspaceId: string,
  nodeId: string,
  onSaved: () => Promise<void>,
): Promise<void> {
  const titleVal = form.querySelector<HTMLInputElement>('#pulse-h5-edit-title')?.value.trim() ?? '';
  const bodyVal = form.querySelector<HTMLInputElement | HTMLTextAreaElement>('#pulse-h5-edit-body')?.value;
  const errorEl = form.querySelector<HTMLElement>('#pulse-h5-edit-error');
  const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = '保存中...';
  }
  const res = await saveMobileNodeEdit(api, workspaceId, nodeId, titleVal, bodyVal);
  if (res.ok) {
    await onSaved();
    return;
  }
  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.textContent = '保存修改';
  }
  if (errorEl) {
    errorEl.textContent = res.error || '保存失败';
    errorEl.hidden = false;
  }
}

/** Wires single-bar mobile Chat header actions to the active ChatPageTopbar or RightDock controls. */
export function bindChatTopbarActions(host: HTMLElement): void {
  const isGlobal = () => document.documentElement.dataset.pulseH5Global === 'true';
  host.querySelector<HTMLButtonElement>('[data-h5-action="chat-history"]')?.addEventListener('click', () => {
    const selector = isGlobal()
      ? '.chat-page-topbar [aria-controls="chat-page-session-rail"]'
      : '.right-dock .chat-panel-header button[aria-expanded], .right-dock .chat-panel-action-btn';
    document.querySelector<HTMLButtonElement>(selector)?.click();
  });
  host.querySelector<HTMLButtonElement>('[data-h5-action="chat-new"]')?.addEventListener('click', () => {
    const scope = isGlobal() ? '.chat-page-topbar' : '.right-dock .chat-panel-header';
    const btns = document.querySelectorAll<HTMLButtonElement>(`${scope} .chat-panel-action-btn`);
    btns[btns.length - 1]?.click();
  });
}
