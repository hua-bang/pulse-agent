// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../../i18n';
import { ChatImageLightbox, type LightboxImage } from '..';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function render(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(node);
  });
}

const IMAGES: LightboxImage[] = [
  { src: 'a.png', caption: 'First' },
  { src: 'b.png', caption: 'Second' },
];

/**
 * Re-shelled onto ui/Modal (C1). These specs pin the behavior the migration
 * had to preserve by hand (arrow-key paging as a plain onKeyDown, since
 * Modal only owns Escape) plus what Modal now provides for free (Escape,
 * dialog role, portal).
 */
describe('ChatImageLightbox', () => {
  it('renders through a portal with a dialog role (Modal)', () => {
    render(
      <I18nProvider>
        <ChatImageLightbox images={IMAGES} startIndex={0} onClose={() => undefined} />
      </I18nProvider>,
    );
    // Modal portals to document.body — the lightbox card is not inside `host`.
    expect(host?.querySelector('.chat-image-lightbox-card')).toBeNull();
    const card = document.querySelector('.chat-image-lightbox-card');
    expect(card?.getAttribute('role')).toBe('dialog');
    expect(card?.getAttribute('aria-modal')).toBe('true');
    expect(document.querySelector('.chat-image-lightbox-surface img')?.getAttribute('src')).toBe('a.png');
  });

  it('closes on Escape via Modal\'s useEscapeClose', () => {
    const onClose = vi.fn();
    render(
      <I18nProvider>
        <ChatImageLightbox images={IMAGES} startIndex={0} onClose={onClose} />
      </I18nProvider>,
    );
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('pages with ArrowRight/ArrowLeft via a plain onKeyDown (no raw addEventListener)', () => {
    render(
      <I18nProvider>
        <ChatImageLightbox images={IMAGES} startIndex={0} onClose={() => undefined} />
      </I18nProvider>,
    );
    const surface = document.querySelector('.chat-image-lightbox-surface') as HTMLElement;
    expect(document.querySelector('.chat-image-lightbox-figure img')?.getAttribute('src')).toBe('a.png');

    act(() => {
      surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('.chat-image-lightbox-figure img')?.getAttribute('src')).toBe('b.png');

    act(() => {
      surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('.chat-image-lightbox-figure img')?.getAttribute('src')).toBe('a.png');
  });

  it('closes on a click on the dim surface, but not on the image or a control', () => {
    const onClose = vi.fn();
    render(
      <I18nProvider>
        <ChatImageLightbox images={IMAGES} startIndex={0} onClose={onClose} />
      </I18nProvider>,
    );
    const img = document.querySelector('.chat-image-lightbox-figure img') as HTMLElement;
    act(() => {
      img.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    const surface = document.querySelector('.chat-image-lightbox-surface') as HTMLElement;
    act(() => {
      surface.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the close button calls onClose', () => {
    const onClose = vi.fn();
    render(
      <I18nProvider>
        <ChatImageLightbox images={IMAGES} startIndex={0} onClose={onClose} />
      </I18nProvider>,
    );
    const closeBtn = document.querySelector('.chat-image-lightbox-close') as HTMLElement;
    act(() => {
      closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('recovers local filePath from pulse-canvas://local URLs and copies image bytes via IPC', async () => {
    const copyImage = vi.fn(async () => ({ ok: true }));
    const prevCanvasWorkspace = (window as { canvasWorkspace?: unknown }).canvasWorkspace;
    (window as { canvasWorkspace?: unknown }).canvasWorkspace = { file: { copyImage } };
    try {
      render(
        <I18nProvider>
          <ChatImageLightbox
            images={[{ src: 'pulse-canvas://local/Users/test/My%20Images/%E6%99%A8%E9%9B%BE.png', caption: 'Be water · 晨雾' }]}
            startIndex={0}
            onClose={() => undefined}
          />
        </I18nProvider>,
      );
      const copyBtn = document.querySelector('.chat-image-lightbox-copy') as HTMLElement;
      await act(async () => {
        copyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(copyImage).toHaveBeenCalledWith('/Users/test/My Images/晨雾.png');
    } finally {
      (window as { canvasWorkspace?: unknown }).canvasWorkspace = prevCanvasWorkspace;
    }
  });

  it('copies remote images as PNG via ClipboardItem when no local filePath is available', async () => {
    const write = vi.fn(async () => undefined);
    const writeText = vi.fn(async () => undefined);
    const pngBlob = new Blob(['png'], { type: 'image/png' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(pngBlob, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }));
    const prevClipboard = navigator.clipboard;
    const prevClipboardItem = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { write, writeText },
    });
    class MockClipboardItem {
      constructor(public readonly items: Record<string, Blob>) {}
    }
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = MockClipboardItem;
    try {
      render(
        <I18nProvider>
          <ChatImageLightbox
            images={[{ src: 'https://example.com/be-water.png', caption: 'Remote' }]}
            startIndex={0}
            onClose={() => undefined}
          />
        </I18nProvider>,
      );
      const copyBtn = document.querySelector('.chat-image-lightbox-copy') as HTMLElement;
      await act(async () => {
        copyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(write).toHaveBeenCalledTimes(1);
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard });
      (globalThis as { ClipboardItem?: unknown }).ClipboardItem = prevClipboardItem;
    }
  });

  it('copies the current image on Cmd+C / Ctrl+C', async () => {
    const copyImage = vi.fn(async () => ({ ok: true }));
    const prevCanvasWorkspace = (window as { canvasWorkspace?: unknown }).canvasWorkspace;
    (window as { canvasWorkspace?: unknown }).canvasWorkspace = { file: { copyImage } };
    try {
      render(
        <I18nProvider>
          <ChatImageLightbox
            images={[{ src: 'pulse-canvas://local/tmp/shot.png', caption: 'Shot' }]}
            startIndex={0}
            onClose={() => undefined}
          />
        </I18nProvider>,
      );
      const surface = document.querySelector('.chat-image-lightbox-surface') as HTMLElement;
      await act(async () => {
        surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true }));
      });
      expect(copyImage).toHaveBeenCalledWith('/tmp/shot.png');
    } finally {
      (window as { canvasWorkspace?: unknown }).canvasWorkspace = prevCanvasWorkspace;
    }
  });

  it('routes the native document copy event to image copy unless text is selected', async () => {
    const copyImage = vi.fn(async () => ({ ok: true }));
    const prevCanvasWorkspace = (window as { canvasWorkspace?: unknown }).canvasWorkspace;
    (window as { canvasWorkspace?: unknown }).canvasWorkspace = { file: { copyImage } };
    try {
      render(
        <I18nProvider>
          <ChatImageLightbox
            images={[{ src: 'pulse-canvas://local/tmp/native-copy.png', caption: 'Native' }]}
            startIndex={0}
            onClose={() => undefined}
          />
        </I18nProvider>,
      );
      const copyEvent = new Event('copy', { bubbles: true, cancelable: true });
      await act(async () => {
        document.dispatchEvent(copyEvent);
      });
      expect(copyEvent.defaultPrevented).toBe(true);
      expect(copyImage).toHaveBeenCalledWith('/tmp/native-copy.png');

      copyImage.mockClear();
      const selectionSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
        toString: () => 'selected caption',
      } as Selection);
      try {
        const textCopyEvent = new Event('copy', { bubbles: true, cancelable: true });
        await act(async () => {
          document.dispatchEvent(textCopyEvent);
        });
        expect(textCopyEvent.defaultPrevented).toBe(false);
        expect(copyImage).not.toHaveBeenCalled();
      } finally {
        selectionSpy.mockRestore();
      }
    } finally {
      (window as { canvasWorkspace?: unknown }).canvasWorkspace = prevCanvasWorkspace;
    }
  });

  it('falls back to fetch when canvas.toBlob throws SecurityError on a tainted canvas', async () => {
    const write = vi.fn(async () => undefined);
    const writeText = vi.fn(async () => undefined);
    const pngBlob = new Blob(['png'], { type: 'image/png' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(pngBlob, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }));
    const createElementOrig = document.createElement.bind(document);
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      const el = createElementOrig(tagName);
      if (tagName.toLowerCase() === 'canvas') {
        Object.defineProperty(el, 'getContext', {
          value: () => ({ drawImage: () => undefined }),
        });
        Object.defineProperty(el, 'toBlob', {
          value: () => {
            throw new DOMException('Tainted canvas', 'SecurityError');
          },
        });
      }
      return el;
    }) as typeof document.createElement);
    const prevClipboard = navigator.clipboard;
    const prevClipboardItem = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { write, writeText },
    });
    class MockClipboardItem {
      constructor(public readonly items: Record<string, Blob>) {}
    }
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = MockClipboardItem;
    try {
      render(
        <I18nProvider>
          <ChatImageLightbox
            images={[{ src: 'https://cdn.example.com/cross-origin.png', caption: 'CORS' }]}
            startIndex={0}
            onClose={() => undefined}
          />
        </I18nProvider>,
      );
      const img = document.querySelector('.chat-image-lightbox-figure img') as HTMLImageElement;
      Object.defineProperty(img, 'complete', { configurable: true, value: true });
      Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 100 });
      Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 100 });

      const copyBtn = document.querySelector('.chat-image-lightbox-copy') as HTMLElement;
      await act(async () => {
        copyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(fetchSpy).toHaveBeenCalledWith('https://cdn.example.com/cross-origin.png');
      expect(write).toHaveBeenCalledTimes(1);
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      createElementSpy.mockRestore();
      fetchSpy.mockRestore();
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard });
      (globalThis as { ClipboardItem?: unknown }).ClipboardItem = prevClipboardItem;
    }
  });
});
