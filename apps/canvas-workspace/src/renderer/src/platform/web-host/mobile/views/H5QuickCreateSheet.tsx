import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import type { CanvasWorkspaceApi } from '../../../../../../shared/api/workspace-api';
import type { CanvasNode, CanvasSaveData } from '../../../../../../shared/canvas';
import { mountAnimatedBackdrop } from '../../mobileDrawer';
import { useH5EnglishUi } from './useH5ViewHooks';

type CreateKind = 'text' | 'image' | 'iframe';

export function SheetCloseSvg() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

let activeSheetCleanup: (() => void) | null = null;

export function mountH5AnimatedSheet(
  renderContent: (close: () => void) => React.ReactNode,
  panelSelector: string,
): void {
  activeSheetCleanup?.();
  document.getElementById('pulse-h5-sheet-backdrop')?.remove();

  const backdrop = document.createElement('div');
  backdrop.id = 'pulse-h5-sheet-backdrop';
  backdrop.className = 'pulse-h5-sheet-backdrop';

  let root: Root | null = createRoot(backdrop);
  let closeSheet: () => void = () => undefined;
  let unmountTimer: number | null = null;

  const finishUnmount = () => {
    if (unmountTimer !== null) {
      window.clearTimeout(unmountTimer);
      unmountTimer = null;
    }
    const r = root;
    root = null;
    r?.unmount();
  };

  const cleanupNow = () => {
    if (activeSheetCleanup === cleanupNow) activeSheetCleanup = null;
    closeSheet();
    finishUnmount();
    backdrop.remove();
  };
  activeSheetCleanup = cleanupNow;

  flushSync(() => {
    root?.render(renderContent(() => closeSheet()));
  });

  const panel = backdrop.querySelector<HTMLElement>(panelSelector);
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  closeSheet = mountAnimatedBackdrop(backdrop, panel, 'y', () => {
    if (activeSheetCleanup === cleanupNow) activeSheetCleanup = null;
    if (reduced) finishUnmount();
    else unmountTimer = window.setTimeout(finishUnmount, 250);
  });
}

function pickNewNodePosition(nodes: CanvasNode[], frame?: CanvasNode): { x: number; y: number } {
  if (frame) {
    return { x: Math.round(frame.x + 32), y: Math.round(frame.y + 64) };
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

function readFileAsBase64(file: File, en: boolean): Promise<{ base64: string; ext: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '');
      const base64 = dataUrl.split(',')[1] ?? '';
      if (!base64) {
        reject(new Error(en ? 'Could not read image data' : '无法读取图片内容'));
        return;
      }
      const ext = file.type.replace('image/', '').split(';')[0] || 'png';
      resolve({ base64, ext });
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error(en ? 'Failed to read image' : '读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function QuickCreateSheetView(props: {
  api: CanvasWorkspaceApi;
  workspaceId: string;
  frames: CanvasNode[];
  onCreated: () => void;
  onClose: () => void;
}) {
  const en = useH5EnglishUi();
  const [kind, setKind] = useState<CreateKind>('text');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const titleRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const frameRef = useRef<HTMLSelectElement>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const title = titleRef.current?.value.trim() ?? '';
      const id = `node-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      let data: Record<string, unknown> = {};
      let resolvedTitle = title;
      let width = 360;
      let height = 240;

      if (kind === 'text') {
        const content = contentRef.current?.value.trim() ?? '';
        if (!title && !content) {
          throw new Error(en ? 'Enter a title or note content' : '请输入标题或正文内容');
        }
        resolvedTitle =
          title ||
          content.split('\n')[0].replace(/^#+\s*/, '').slice(0, 40) ||
          (en ? 'New note' : '新建笔记');
        data = { content };
      } else if (kind === 'image') {
        const file = fileRef.current?.files?.[0];
        if (!file) throw new Error(en ? 'Select or take an image' : '请选择或拍摄一张图片');
        const { base64, ext } = await readFileAsBase64(file, en);
        const saved = await props.api.file.saveImage(props.workspaceId, base64, ext);
        if (!saved.ok || !saved.filePath) {
          throw new Error(saved.error || (en ? 'Image upload failed' : '图片上传失败'));
        }
        resolvedTitle = title || file.name.replace(/\.[^.]+$/, '') || (en ? 'Image' : '图片');
        data = { filePath: saved.filePath };
        width = 340;
        height = 260;
      } else {
        const url = urlRef.current?.value.trim() ?? '';
        if (!/^https?:\/\//i.test(url)) {
          throw new Error(
            en ? 'Enter a URL starting with http:// or https://' : '请输入以 http:// 或 https:// 开头的链接',
          );
        }
        resolvedTitle = title || url.replace(/^https?:\/\//i, '').slice(0, 40);
        data = { url };
        width = 440;
        height = 320;
      }

      const loaded = await props.api.store.load(props.workspaceId);
      if (!loaded.ok) throw new Error(en ? 'Could not read workspace. Please retry.' : '无法读取工作区，请重试');
      const existing = (loaded.data ?? { version: 1, nodes: [], edges: [] }) as CanvasSaveData;
      const nodes = Array.isArray(existing.nodes) ? [...existing.nodes] : [];
      const selectedFrameId = frameRef.current?.value;
      const selectedFrame = selectedFrameId ? nodes.find((n) => n.id === selectedFrameId) : undefined;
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
      const saved = await props.api.store.save(props.workspaceId, { ...existing, nodes });
      if (!saved.ok) throw new Error(saved.error || (en ? 'Failed to save canvas' : '保存画布失败'));
      props.onClose();
      props.onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  return (
    <form className="pulse-h5-sheet" id="pulse-h5-create-form" onSubmit={(e) => void handleSubmit(e)}>
      <div className="pulse-h5-sheet-handle" aria-hidden="true" />
      <div className="pulse-h5-sheet-head">
        <span className="pulse-h5-sheet-title">{en ? 'Quick Create Card' : '快速新建卡片'}</span>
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
      <div className="pulse-h5-sheet-tabs">
        {(
          [
            ['text', en ? 'Note' : '笔记'],
            ['image', en ? 'Image' : '图片'],
            ['iframe', en ? 'Web Link' : '网页链接'],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            className={`pulse-h5-chip${kind === k ? ' is-active' : ''}`}
            data-create-kind={k}
            onClick={() => {
              setKind(k);
              setError('');
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="pulse-h5-sheet-body">
        <input
          ref={titleRef}
          id="pulse-h5-create-title"
          className="pulse-h5-field"
          type="text"
          placeholder={en ? 'Title (optional)' : '标题（可选）'}
          autoComplete="off"
        />
        <textarea
          ref={contentRef}
          id="pulse-h5-create-content"
          className="pulse-h5-field pulse-h5-textarea"
          rows={4}
          placeholder={en ? 'Write a note, todo, or Markdown…' : '写下想法、待办或 Markdown 笔记...'}
          hidden={kind !== 'text'}
        />
        <div id="pulse-h5-create-image-wrap" hidden={kind !== 'image'}>
          <input
            ref={fileRef}
            id="pulse-h5-create-file"
            className="pulse-h5-field"
            type="file"
            accept="image/*"
          />
        </div>
        <div id="pulse-h5-create-url-wrap" hidden={kind !== 'iframe'}>
          <input
            ref={urlRef}
            id="pulse-h5-create-url"
            className="pulse-h5-field"
            type="url"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="https://..."
            autoComplete="off"
          />
        </div>
        {props.frames.length > 0 ? (
          <select ref={frameRef} id="pulse-h5-create-frame" className="pulse-h5-field">
            <option value="">{en ? 'No group (canvas area)' : '无分组（画布空白处）'}</option>
            {props.frames.map((f) => (
              <option key={f.id} value={f.id}>
                # {f.title || (en ? 'Group' : '分组')}
              </option>
            ))}
          </select>
        ) : null}
        <p id="pulse-h5-create-error" className="pulse-h5-sheet-error" hidden={!error}>
          {error}
        </p>
        <button
          type="submit"
          id="pulse-h5-create-submit"
          className="pulse-h5-sheet-submit"
          disabled={saving}
        >
          {saving ? (en ? 'Saving...' : '保存中...') : en ? 'Save to Canvas' : '保存到画布'}
        </button>
      </div>
    </form>
  );
}

function CreateWorkspaceSheetView(props: {
  onCreate: (name: string) => void;
  onClose: () => void;
}) {
  const en = useH5EnglishUi();
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <form
      className="pulse-h5-sheet"
      id="pulse-h5-new-ws-form"
      onSubmit={(e) => {
        e.preventDefault();
        const name = inputRef.current?.value.trim() ?? '';
        props.onClose();
        props.onCreate(name);
      }}
    >
      <div className="pulse-h5-sheet-handle" aria-hidden="true" />
      <div className="pulse-h5-sheet-head">
        <span className="pulse-h5-sheet-title">{en ? 'New Workspace' : '新建工作区'}</span>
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
        <input
          ref={inputRef}
          id="pulse-h5-new-ws-name"
          className="pulse-h5-field"
          type="text"
          placeholder={en ? 'Workspace name (optional)' : '工作区名称（留空使用默认名）'}
          autoComplete="off"
        />
        <button type="submit" className="pulse-h5-sheet-submit">
          {en ? 'Create Workspace' : '创建工作区'}
        </button>
      </div>
    </form>
  );
}

export function mountQuickCreateSheet(opts: {
  api: CanvasWorkspaceApi;
  workspaceId: string;
  frames: CanvasNode[];
  onCreated: () => void;
}): void {
  mountH5AnimatedSheet(
    (close) => <QuickCreateSheetView {...opts} onClose={close} />,
    '#pulse-h5-create-form',
  );
}

export function mountCreateWorkspaceSheet(opts: { onCreate: (name: string) => void }): void {
  mountH5AnimatedSheet(
    (close) => <CreateWorkspaceSheetView onCreate={opts.onCreate} onClose={close} />,
    '#pulse-h5-new-ws-form',
  );
}
