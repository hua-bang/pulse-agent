import { useCallback, useEffect, useRef, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import "./index.css";
import { TextSelectionBubble } from "./TextSelectionBubble";
import { useTextNodeSize } from "./useTextNodeSize";
import { applyDeferredEditorInput, type DeferredEditorReady } from "../applyDeferredEditorInput";
import { createTextNodeExtensions } from "./textNodeExtensions";
import { resolveTextNodeColor } from "./colorPresets";
import type { CanvasNode, TextNodeData } from "../../../../../types";
import { isImeComposing } from "../../../../../utils/ime";
import { useI18n } from "../../../../../i18n";
import { isCanvasPanGesture } from "../../canvas/CanvasNodeView/utils";

interface Props {
  node: CanvasNode;
  onUpdate: (id: string, patch: Partial<CanvasNode>, options?: { history?: boolean }) => void;
  isSelected: boolean;
  isResizing: boolean;
  onSelect: (id: string) => void;
  onDragStart: (e: React.MouseEvent, node: CanvasNode) => void;
  readOnly?: boolean;
  startEditing?: boolean;
  onEditorReady?: DeferredEditorReady;
}

/* ---------------------------------------------------------------------------
 * TLDRAW-style text node body (tiptap-backed).
 *
 * Design:
 *  - Tiptap gives true WYSIWYG, robust IME handling, and all the markdown
 *    keyboard shortcuts for free. Content is stored as HTML in
 *    node.data.content so that line breaks, paragraphs, and formatting
 *    survive a save/reload cycle without lossy markdown round-trips.
 *  - The tiptap-markdown extension is still loaded for a small Markdown
 *    subset (`#`, lists, quote, inline marks, paste-as-markdown). Heavier
 *    document blocks like code fences and dividers belong in Note cards.
 *  - Idle state: editor is non-editable. Clicks hit our outer wrapper and
 *    start a drag; the node feels like a label.
 *  - Editing: double-click flips the editor to editable and focuses it.
 *    Blur, Escape, or deselection commits the edit.
 *
 * Size:
 *  - `data.autoSize !== false` (default) → wrapper tracks content via CSS
 *    `max-content`. useLayoutEffect persists the measured size so Canvas
 *    hit-testing / frame containment stay in sync.
 *  - After a resize-handle drag (CanvasNodeView flips `autoSize` to false),
 *    node.width/height becomes a fixed frame; text wraps inside and the
 *    .node-body clips overflow.
 * ------------------------------------------------------------------------- */

export const TextNodeBody = ({
  node,
  onUpdate,
  isSelected,
  isResizing,
  onSelect,
  onDragStart,
  readOnly = false,
  startEditing = false,
  onEditorReady,
}: Props) => {
  const { t } = useI18n();
  const data = node.data as TextNodeData;
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(() => startEditing && isSelected && !readOnly);
  const initialFocusPendingRef = useRef(startEditing);
  const [, rerenderStyleControls] = useState(0);

  // Refs that onUpdate / editor callbacks need without re-registering on every
  // keystroke. This is the same pattern useFileNodeEditor uses for the note
  // editor.
  const dataRef = useRef(data);
  dataRef.current = data;
  const nodeIdRef = useRef(node.id);
  nodeIdRef.current = node.id;
  const prevContentRef = useRef(data.content);
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const typedSinceEditRef = useRef(false);

  const editor = useEditor({
    extensions: createTextNodeExtensions(t('canvas.textPlaceholder'), t('canvas.textEditingPlaceholder')),
    content: data.content || "",
    editable: false,
    onUpdate: ({ editor }) => {
      if (readOnly) return;
      // Persist as HTML so line breaks survive reload without a lossy
      // markdown round-trip.
      const html = editor.getHTML();
      if (html === dataRef.current.content) return;
      prevContentRef.current = html;
      // Keystrokes skip canvas history; leaving the editor records the whole
      // edit as one step (below). Per-keystroke entries made one canvas undo
      // remove one character and pushed older steps out of the history.
      typedSinceEditRef.current = true;
      onUpdateRef.current(nodeIdRef.current, {
        data: { ...dataRef.current, content: html },
      }, { history: false });
    },
    onBlur: () => {
      if (!readOnly) setEditing(false);
    },
  });

  useEffect(() => {
    if (!editor) return;
    const refresh = () => rerenderStyleControls((value) => value + 1);
    editor.on("selectionUpdate", refresh);
    editor.on("transaction", refresh);
    return () => {
      editor.off("selectionUpdate", refresh);
      editor.off("transaction", refresh);
    };
  }, [editor]);

  // One history step per edit session, recorded when editing ends.
  useEffect(() => {
    if (editing || !typedSinceEditRef.current) return;
    typedSinceEditRef.current = false;
    onUpdateRef.current(nodeIdRef.current, { data: { ...dataRef.current } });
  }, [editing]);

  // Sync the editable flag with our `editing` state. Tiptap's options are
  // captured once, so we toggle imperatively.
  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!readOnly && editing, false);
  }, [editor, editing, readOnly]);

  // External content change (undo/redo, CLI edit, duplicate-paste) — reset
  // the editor so it mirrors node.data without clobbering active typing/IME.
  useEffect(() => {
    if (!editor || editing) return;
    if (data.content === prevContentRef.current) return;
    prevContentRef.current = data.content;
    // `emitUpdate: false` avoids firing our onUpdate → onUpdate loop.
    editor.commands.setContent(data.content || "", { emitUpdate: false });
  }, [editor, editing, data.content]);

  // Empty selected nodes drop straight into editing so typing works immediately
  // after creation. Keep unselected empty nodes idle; otherwise every blank text
  // node on the canvas mounts an editable ProseMirror instance and paints a
  // stray caret/placeholder artifact.
  useEffect(() => {
    if (!editor || onEditorReady) return;
    if (!readOnly && isSelected && data.content === "") {
      setEditing(true);
      // Defer focus until editable=true has applied to the DOM.
      const t = setTimeout(() => editor.commands.focus(), 0);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [editor, isSelected, onEditorReady, readOnly]); // eslint-disable-line react-hooks/exhaustive-deps

  // Deselection commits the edit — matches tldraw's click-away-to-finalize feel.
  useEffect(() => {
    if (!isSelected && editing) {
      setEditing(false);
      editor?.commands.blur();
    }
  }, [isSelected, editing, editor]);

  useEffect(() => {
    if (!editor || !onEditorReady) return;
    return onEditorReady((pending) => {
      if (readOnly) return false;
      setEditing(true);
      editor.setEditable(true, false);
      return applyDeferredEditorInput(editor, pending);
    });
  }, [editor, onEditorReady, readOnly]);

  useTextNodeSize({ node, onUpdate, isResizing, readOnly, wrapperRef });

  // A preview may have consumed the edit gesture while the chunk was loading.
  useEffect(() => {
    if (!editor || onEditorReady || !initialFocusPendingRef.current) return;
    initialFocusPendingRef.current = false;
    if (!isSelected || readOnly) return;
    const frame = requestAnimationFrame(() => editor.commands.focus('end'));
    return () => cancelAnimationFrame(frame);
  }, [editor, isSelected, onEditorReady, readOnly]);

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (isCanvasPanGesture(e)) return;
      if (readOnly) {
        e.stopPropagation();
        return;
      }
      if (editing) {
        // Let prosemirror handle caret placement / text selection; just make
        // sure the wrapper's drag listeners don't fire.
        e.stopPropagation();
        return;
      }
      if (e.button === 0 && !isSelected && !(e.shiftKey || e.metaKey || e.ctrlKey)) {
        onSelect(node.id);
      }
      onDragStart(e, node);
    },
    [editing, isSelected, node, onSelect, onDragStart, readOnly]
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (readOnly || editing) return;
      setEditing(true);
      setTimeout(() => editor?.commands.focus(), 0);
    },
    [editing, editor, readOnly]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (readOnly) return;
      // Escape mid-IME-composition dismisses the candidate window — exiting
      // edit mode there would eat the half-typed CJK input.
      if (isImeComposing(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        editor?.commands.blur();
        setEditing(false);
      }
    },
    [editor, readOnly]
  );

  return (
    <div
      ref={wrapperRef}
      className={`text-node-body${editing ? " text-node-body--editing" : ""}`}
      onMouseDown={handleMouseDown}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      style={{
        color: resolveTextNodeColor(data.textColor),
        backgroundColor: data.backgroundColor,
        fontSize: data.fontSize ?? 18,
      }}
    >
      {editor && !readOnly && <TextSelectionBubble editor={editor} editing={editing} />}
      <EditorContent editor={editor} />
    </div>
  );
};
