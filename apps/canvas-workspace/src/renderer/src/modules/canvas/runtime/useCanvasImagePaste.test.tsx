// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { CanvasNode } from '../../../types';
import { useCanvasImagePaste } from './useCanvasImagePaste';
import { I18nProvider } from '../../../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('useCanvasImagePaste text and URL clipboard', () => {
  let host: HTMLDivElement;
  let root: Root;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type AnyMock = Mock<(...args: any[]) => any>;
  let addNode: AnyMock;
  let onPasteUrl: AnyMock;
  let resolveSlot: AnyMock;

  const Probe = () => {
    useCanvasImagePaste({
      canvasId: 'canvas-1',
      active: true,
      containerRef: { current: host },
      screenToCanvas: (x, y) => ({ x, y }),
      addNode: addNode as unknown as Parameters<typeof useCanvasImagePaste>[0]['addNode'],
      onPasteUrl,
      resolveSlot,
    });
    return null;
  };

  const paste = (text: string) => {
    const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', {
      value: {
        items: [{ type: 'text/plain' }],
        getData: (type: string) => (type === 'text/plain' ? text : ''),
      },
    });
    act(() => {
      document.body.dispatchEvent(event);
    });
  };

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    addNode = vi.fn((type: CanvasNode['type'], x: number, y: number, options?: { nodePatch?: Partial<CanvasNode> }) => ({ id: 'new', type, x, y, ...options?.nodePatch }));
    onPasteUrl = vi.fn(() => null);
    resolveSlot = vi.fn((x: number, y: number) => ({ x: x + 500, y }));
    root = createRoot(host);
    act(() => root.render(<I18nProvider><Probe /></I18nProvider>));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('makes plain multi-line notes a text node, not a web node with an escaped address', () => {
    paste('Meeting notes\nbuy milk tomorrow');
    expect(onPasteUrl).not.toHaveBeenCalled();
    // Content rides on the add itself, so one undo removes the pasted node.
    expect(addNode).toHaveBeenCalledWith('text', expect.any(Number), expect.any(Number), {
      nodePatch: expect.objectContaining({
        title: 'Meeting notes',
        data: expect.objectContaining({ content: 'Meeting notes\nbuy milk tomorrow' }),
      }),
    });
  });

  it('keeps a single sentence with spaces as text', () => {
    paste('remember to call the bank');
    expect(onPasteUrl).not.toHaveBeenCalled();
    expect(addNode).toHaveBeenCalledOnce();
  });

  it('still makes a web node for a bare domain or full URL', () => {
    paste('example.com/docs');
    paste('https://pulse.dev/a?b=1');
    expect(onPasteUrl).toHaveBeenNthCalledWith(1, 'https://example.com/docs', expect.anything());
    expect(onPasteUrl).toHaveBeenNthCalledWith(2, 'https://pulse.dev/a?b=1', expect.anything());
    expect(addNode).not.toHaveBeenCalled();
  });

  it('places the pasted node in the slot the canvas resolves', () => {
    paste('note');
    const [desiredX] = resolveSlot.mock.calls[0];
    expect(addNode).toHaveBeenCalledWith('text', desiredX + 500, expect.any(Number), expect.anything());
  });

  it('pastes a screenshot image onto empty canvas even when a stale selection sits in a blurred chat composer', async () => {
    const saveImage = vi.fn(async () => ({ ok: true, filePath: '/tmp/pasted.png', fileName: 'pasted.png' }));
    (window as unknown as { canvasWorkspace?: unknown }).canvasWorkspace = { file: { saveImage } };

    // Simulate user previously typing in a contenteditable chat composer, then clicking empty canvas
    // (activeElement moved to document.body, while Chromium left Selection.anchorNode inside the composer).
    const composer = document.createElement('div');
    composer.setAttribute('contenteditable', 'true');
    composer.textContent = 'hello';
    document.body.appendChild(composer);
    const range = document.createRange();
    range.setStart(composer.firstChild!, 5);
    range.collapse(true);
    const sel = document.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    expect(document.activeElement).toBe(document.body);

    const pngBlob = new File([new Uint8Array([137, 80, 78, 71])], 'screenshot.png', { type: 'image/png' });
    const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', {
      value: {
        items: [{ type: 'image/png', getAsFile: () => pngBlob }],
        files: [pngBlob],
        getData: () => '',
      },
    });
    act(() => {
      document.body.dispatchEvent(event);
    });

    await vi.waitFor(() => expect(saveImage).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(addNode).toHaveBeenCalledWith('image', expect.any(Number), expect.any(Number), expect.anything()));
    composer.remove();
  });

  it('pastes an image exposed via clipboardData.files when clipboardData.items has no image entry', async () => {
    const saveImage = vi.fn(async () => ({ ok: true, filePath: '/tmp/from-files.png', fileName: 'from-files.png' }));
    (window as unknown as { canvasWorkspace?: unknown }).canvasWorkspace = { file: { saveImage } };

    const pngBlob = new File([new Uint8Array([137, 80, 78, 71])], 'screenshot.png', { type: 'image/png' });
    const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', {
      value: {
        items: [],
        files: [pngBlob],
        getData: () => '',
      },
    });
    act(() => {
      document.body.dispatchEvent(event);
    });

    await vi.waitFor(() => expect(saveImage).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(addNode).toHaveBeenCalledWith('image', expect.any(Number), expect.any(Number), expect.anything()));
  });
});
