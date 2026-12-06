import { useEffect } from 'react';
import type { CanvasNode, TextNodeData } from '../../../types';
import { normalizeReferenceUrl } from '../../../shared/reference/utils';
import { looksLikeUrl } from '../../../platform/browser/address-input';
import { getNodeDefaultSize } from '../../../utils/nodeFactory';
import { saveImageAsNodePatch } from './canvasImageFile';
import { useI18n } from '../../../i18n';

interface Options {
  /** Current canvas workspace id — used as the saveImage target directory. */
  canvasId: string;
  /** True while the canvas is active / visible. Inactive canvases skip paste. */
  active: boolean;
  /** Container element for the canvas; used to compute a default drop position. */
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** Convert screen coords to canvas coords (honours pan/zoom). */
  screenToCanvas: (x: number, y: number, container: HTMLElement) => { x: number; y: number };
  /**
   * Create a node on the canvas. The pasted content goes in `nodePatch`, so
   * the paste is one undo step instead of an add plus a fill.
   */
  addNode: (
    type: CanvasNode['type'],
    x: number,
    y: number,
    options?: { nodePatch?: Partial<CanvasNode> },
  ) => CanvasNode;
  /** Make the new image the current selection. */
  onCreated?: (node: CanvasNode) => void;
  /** Create a web node centred on `at` when the clipboard carries a URL instead of plain notes. */
  onPasteUrl?: (url: string, options?: { at?: { x: number; y: number } }) => CanvasNode | null;
  /** Move a pasted node's desired top-left into clear space. */
  resolveSlot?: (x: number, y: number, width: number, height: number) => { x: number; y: number };
  /**
   * Paste the canvas-local node clipboard. Receives the system clipboard's
   * plain text so it can decide which clipboard is newer, and returns true
   * when it consumed the paste.
   *
   * This lives on the `paste` event rather than on Cmd+V in
   * `useCanvasKeyboard` for a reason: the keydown handler could only ever
   * see the keystroke, never the clipboard contents, so it unconditionally
   * called `preventDefault` whenever the canvas clipboard was non-empty —
   * and a canvas copy from an hour ago then permanently shadowed anything
   * the user copied in another app.
   */
  pasteCanvasNodes?: (systemText: string) => boolean;
}

const getClipboardText = (event: ClipboardEvent): string => {
  const plain = event.clipboardData?.getData('text/plain') ?? '';
  if (plain) return plain;

  const html = event.clipboardData?.getData('text/html') ?? '';
  if (!html) return '';

  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.body.textContent ?? '';
};

export const createTextPatch = (text: string): Pick<CanvasNode, 'width' | 'height' | 'title' | 'data'> => {
  const lines = text.split(/\r?\n/);
  const longestLine = Math.max(1, ...lines.map((line) => line.length));
  const width = Math.max(180, Math.min(520, longestLine * 8 + 32));
  const height = Math.max(80, Math.min(420, lines.length * 24 + 40));
  const firstLine = lines.find((line) => line.trim().length > 0)?.trim() ?? 'Text';

  return {
    width,
    height,
    title: firstLine.length > 40 ? `${firstLine.slice(0, 40)}…` : firstLine,
    data: {
      content: text,
      textColor: '#1f2328',
      backgroundColor: 'transparent',
      fontSize: 18,
      autoSize: false,
    } satisfies TextNodeData,
  };
};

const TYPING_CONTEXT_SELECTOR = [
  'input',
  'textarea',
  '[contenteditable="true"]',
  '[role="textbox"]',
  '.ProseMirror',
  '.note-tiptap-editor',
  '.note-content',
].join(', ');

const isTypingContext = (target: EventTarget | null): boolean => {
  if (!(target instanceof Node)) return false;
  const element = target instanceof HTMLElement ? target : target.parentElement;
  if (!element) return false;
  return Boolean(element.closest(TYPING_CONTEXT_SELECTOR));
};

const isPasteFromTypingContext = (event: ClipboardEvent): boolean => {
  if (isTypingContext(event.target)) return true;
  if (isTypingContext(document.activeElement)) return true;
  // Blurring a contenteditable (e.g. clicking empty canvas after typing in
  // chat or a note) moves activeElement to document.body in Chromium but leaves
  // document.getSelection().anchorNode pointing inside the blurred editor.
  // Only treat selection as a typing context when an element actually holds focus.
  const active = document.activeElement;
  if (active && active !== document.body && active !== document.documentElement) {
    if (isTypingContext(document.getSelection()?.anchorNode ?? null)) return true;
  }
  return event.composedPath().some((target) => isTypingContext(target));
};

// A text node is a tiptap editor too, so it matches TYPING_CONTEXT_SELECTOR —
// but, unlike note cards, it has no image support. We single it out so an image
// pasted while a text node is focused (or while a stale selection still sits
// inside one after clicking away) drops onto the canvas instead of vanishing.
const TEXT_NODE_SELECTOR = '.text-node-body';

const isInsideTextNode = (target: EventTarget | null): boolean => {
  if (!(target instanceof Node)) return false;
  const element = target instanceof HTMLElement ? target : target.parentElement;
  return Boolean(element?.closest(TEXT_NODE_SELECTOR));
};

const isTextNodePaste = (event: ClipboardEvent): boolean => {
  if (isInsideTextNode(event.target)) return true;
  if (isInsideTextNode(document.activeElement)) return true;
  if (isInsideTextNode(document.getSelection()?.anchorNode ?? null)) return true;
  return event.composedPath().some((target) => isInsideTextNode(target));
};

/**
 * Listens for `paste` events on the document and, when the clipboard
 * carries an image and the focus is NOT inside an image-capable editor,
 * saves the image to disk and drops it onto the canvas as a new image node.
 *
 * We deliberately skip typing contexts (note editors, inputs) for images so
 * pasting an image into a note still lands inside the note's editor via its own
 * `handlePaste` (see `useFileNodeEditor`). Text nodes are the exception — they
 * can't hold images — so an image pasted there still becomes a canvas image
 * node. Non-image clipboard (text / url) always skips every typing context.
 */
export const useCanvasImagePaste = ({
  canvasId,
  active,
  containerRef,
  screenToCanvas,
  addNode,
  onCreated,
  onPasteUrl,
  resolveSlot,
  pasteCanvasNodes,
}: Options) => {
  const { t } = useI18n();

  useEffect(() => {
    if (!active) return;

    const handler = (e: ClipboardEvent) => {
      const data = e.clipboardData;
      if (!data) return;
      const items = Array.from(data.items ?? []);
      const imageItem = items.find((i) => i.type.startsWith('image/'));
      const imageBlob =
        imageItem?.getAsFile()
        ?? Array.from(data.files ?? []).find((f) => f.type.startsWith('image/'))
        ?? null;

      if (!imageBlob) {
        // Non-image clipboard → text / url node, but never hijack real typing.
        if (isPasteFromTypingContext(e)) return;
        const text = getClipboardText(e).trim();
        // Canvas nodes first, but only while the system clipboard has not
        // moved on since the copy.
        if (pasteCanvasNodes?.(text)) {
          e.preventDefault();
          return;
        }
        if (!text) return;
        const container = containerRef.current;
        if (!container) return;
        const rect = container.getBoundingClientRect();
        const centre = screenToCanvas(rect.left + rect.width / 2, rect.top + rect.height / 2, container);
        const place = (width: number, height: number) => (
          resolveSlot?.(centre.x - width / 2, centre.y - height / 2, width, height)
          ?? { x: centre.x - width / 2, y: centre.y - height / 2 }
        );
        // `normalizeReferenceUrl` accepts almost any text (`new URL` drops
        // newlines and escapes spaces), so plain notes must fail the omnibox
        // check first or they become web nodes with nonsense addresses.
        const normalizedUrl = looksLikeUrl(text) ? normalizeReferenceUrl(text) : undefined;
        if (normalizedUrl && onPasteUrl) {
          e.preventDefault();
          const size = getNodeDefaultSize('iframe');
          const slot = place(size.width, size.height);
          onPasteUrl(normalizedUrl, { at: { x: slot.x + size.width / 2, y: slot.y + size.height / 2 } });
          return;
        }
        e.preventDefault();
        const patch = createTextPatch(text);
        const slot = place(patch.width, patch.height);
        const node = addNode('text', slot.x, slot.y, { nodePatch: patch });
        onCreated?.(node);
        return;
      }

      // Image clipboard → drop a new image node, unless an image-capable editor
      // (note card, chat input, …) should absorb it. A focused text node can't
      // hold an image, so we let the paste fall through to the canvas there.
      if (isPasteFromTypingContext(e) && !isTextNodePaste(e)) return;
      e.preventDefault();

      void (async () => {
        // A clipboard image has no file name, so name it by when it arrived
        // instead of by the generated storage name.
        const time = new Date().toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
        const patch = await saveImageAsNodePatch(canvasId, imageBlob, t('canvas.pastedImageTitle', { time }));
        const container = containerRef.current;
        if (!patch || !container) return;
        // Centre on the viewport. Using a known-good anchor here beats
        // guessing at the last mouse position (which would lag when the user
        // pastes via keyboard shortcut only). Then move it into clear space.
        const rect = container.getBoundingClientRect();
        const centre = screenToCanvas(rect.left + rect.width / 2, rect.top + rect.height / 2, container);
        const x = centre.x - patch.width / 2;
        const y = centre.y - patch.height / 2;
        const slot = resolveSlot?.(x, y, patch.width, patch.height) ?? { x, y };
        const node = addNode('image', slot.x, slot.y, { nodePatch: patch });
        onCreated?.(node);
      })();
    };

    document.addEventListener('paste', handler);
    return () => document.removeEventListener('paste', handler);
  }, [active, canvasId, containerRef, screenToCanvas, addNode, onCreated, onPasteUrl, resolveSlot, pasteCanvasNodes, t]);
};
