import { useCallback, useEffect, useRef } from 'react';
import { useEditor } from '@tiptap/react';
import type { CanvasNode, FileNodeData } from '../../../types';
import {
  filterCmds,
  parseSlashQuery,
  type SlashCmd,
  type SlashCmdContext,
} from '../runtime/slashCommands';
import { isImeComposing } from '../../../utils/ime';
import { useNoteKeyboard } from './useNoteKeyboard';
import { useNoteInteractionController } from '../controller/useNoteInteractionController';
import { createNoteEditorExtensions } from './noteEditorExtensions';
import { useI18n } from '../../../i18n';
import { useCanvasKeyboardActive } from '../../../shared/workspaceActivity';
import {
  insertImageAtPos,
  insertImageAtSelection,
  isImageUrl,
  resolveWorkspaceId,
  saveImageBlob,
} from '../runtime/noteImageInsert';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const getMarkdown = (editor: any): string =>
  (editor?.storage?.markdown?.getMarkdown() as string | undefined) ?? '';

interface Options {
  data: FileNodeData;
  nodeIdRef: React.MutableRefObject<string>;
  dataRef: React.MutableRefObject<FileNodeData>;
  workspaceIdRef: React.MutableRefObject<string | undefined>;
  prevContentRef: React.MutableRefObject<string>;
  setModified: (val: boolean) => void;
  persistToFile: (markdown: string, filePath: string) => Promise<void>;
  onUpdate: (id: string, patch: Partial<CanvasNode>) => void | Promise<void>;
  onCommitState?: (state: 'saving' | 'saved' | 'error') => void;
  /** Invalidates an older in-flight file write as soon as the user edits,
   * before the debounced content commit and auto-save timer run. */
  onContentChange?: () => void;
  readOnly?: boolean;
}

const AUTO_SAVE_MS = 1500;
// Debounce the per-keystroke serialize + nodes-array writeback (I-1).
const CONTENT_COMMIT_MS = 200;

export const useFileNodeEditor = ({
  data,
  nodeIdRef,
  dataRef,
  workspaceIdRef,
  prevContentRef,
  setModified,
  persistToFile,
  onUpdate,
  onCommitState,
  onContentChange,
  readOnly = false,
}: Options) => {
  const { t } = useI18n();
  const canvasKeyboardActive = useCanvasKeyboardActive();
  const interactions = useNoteInteractionController();
  const {
    slashMenu,
    slashMenuRef,
    openSlashMenu,
    closeSlashMenu,
    moveSlashSelection,
    closeMentionMenu,
    bubble,
    openBubble,
    closeBubble,
    linkPrompt,
    openLinkPrompt: openControlledLinkPrompt,
    closeLinkPrompt,
    findBarOpen,
    openFindBar,
    closeFindBar,
    outlineOpen,
    toggleOutline,
    closeOutline,
    resetForReadOnly,
  } = interactions;
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const contentCommitRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingEditorRef = useRef<any>(null);
  const pendingTargetRef = useRef({ nodeId: nodeIdRef.current, filePath: data.filePath });
  const persistToFileRef = useRef(persistToFile);
  persistToFileRef.current = persistToFile;
  const latestCommitContentRef = useRef<(flushPersist?: boolean) => void>(() => undefined);
  const hasPendingFileWrite = Boolean((data.fileWriteIntentId || data.fileWriteStatus) && data.fileWriteStatus !== 'applied');
  const editorDirtyRef = useRef(!!data.modified || hasPendingFileWrite);
  const editorTargetRef = useRef({ nodeId: nodeIdRef.current, filePath: data.filePath });

  // Serialize the doc and push it into the central nodes array. Debounced from
  // onUpdate; `flushPersist` writes the file now (blur/unmount) vs auto-save.
  const commitContent = useCallback((flushPersist = false) => {
    if (contentCommitRef.current) {
      clearTimeout(contentCommitRef.current);
      contentCommitRef.current = null;
    }
    const editor = pendingEditorRef.current;
    if (!editor) return;
    const target = pendingTargetRef.current;
    if (target.nodeId !== nodeIdRef.current
      || (!!target.filePath && target.filePath !== dataRef.current.filePath)) {
      pendingEditorRef.current = null;
      return;
    }
    const markdown = getMarkdown(editor);
    const previous = dataRef.current.content ?? '';
    if (!editor.isFocused && markdown.trim().length === 0 && previous.trim().length > 0) {
      console.warn(`[file-node-editor] skipped empty initialization update for ${nodeIdRef.current}`);
      return;
    }
    const fp = dataRef.current.filePath;
    const ownerId = nodeIdRef.current;
    const persist = () => {
      if (ownerId === nodeIdRef.current && fp === dataRef.current.filePath) {
        void persistToFileRef.current(markdown, fp);
      }
    };
    const changed = markdown !== previous;
    if (!changed) {
      if (flushPersist && fp && (dataRef.current.modified || saveTimerRef.current)) {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        persist();
      }
      return;
    }
    prevContentRef.current = markdown;
    setModified(true);
    if (fp) {
      try { window.localStorage?.setItem(`pulse-canvas:note-dirty:${nodeIdRef.current}`, markdown); } catch { /* ignore */ }
    }
    onCommitState?.('saving');
    // Keep `modified` local to this editor session; writing `modified: true`
    // into shared CanvasNode.data causes passive peers to mark themselves dirty
    // and trigger false Conflict banners when the file auto-save lands.
    const updateResult = onUpdate(nodeIdRef.current, {
      data: { ...dataRef.current, content: markdown },
    });
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    if (!fp) {
      void Promise.resolve(updateResult).then(
        () => {
          setModified(false);
          onCommitState?.('saved');
        },
        () => onCommitState?.('error'),
      );
      return;
    }
    if (flushPersist) {
      persist();
    } else {
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        // Keystrokes after this snapshot may still sit in the commit debounce.
        // Commit them now so the write carries them: the write acknowledgement
        // reloads the editor with the written Markdown, so a stale snapshot
        // would erase them.
        if (contentCommitRef.current) {
          latestCommitContentRef.current(true);
          return;
        }
        persist();
      }, AUTO_SAVE_MS);
    }
  }, [dataRef, nodeIdRef, prevContentRef, setModified, onUpdate, onCommitState, persistToFile]);

  useEffect(() => {
    latestCommitContentRef.current = commitContent;
  }, [commitContent]);

  const editor = useEditor({
    extensions: createNoteEditorExtensions(t('noteEditor.placeholder')),
    content: data.content || '',
    editable: !readOnly,
    editorProps: {
      attributes: {
        'aria-label': t('noteEditor.label'),
        'aria-multiline': 'true',
      },
      // ProseMirror swallows Escape (preventDefault), so the canvas never
      // saw it and the user could not leave the note from the keyboard.
      // The first Escape leaves the editor with the node still selected;
      // the next one reaches the canvas and clears the selection. Menus
      // that consume Escape earlier mark it handled, so they win.
      handleKeyDown: (view, event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return false;
        view.dom.blur();
        return true;
      },
      handlePaste: (view, event) => {
        if (readOnly) return false;
        const items = Array.from(event.clipboardData?.items ?? []);
        const imageItem = items.find((i) => i.type.startsWith('image/'));
        if (imageItem) {
          const blob = imageItem.getAsFile();
          if (!blob) return false;
          event.preventDefault();
          const wsId = resolveWorkspaceId(workspaceIdRef.current, dataRef.current.filePath);
          void saveImageBlob(blob, wsId).then((src) => {
            if (src) insertImageAtSelection(view, src);
          });
          return true;
        }
        // Paste a bare image URL → embed it directly.
        const text = event.clipboardData?.getData('text/plain') ?? '';
        if (isImageUrl(text)) {
          event.preventDefault();
          insertImageAtSelection(view, text.trim());
          return true;
        }
        return false;
      },
      handleDrop: (view, event) => {
        if (readOnly) return false;
        const image = Array.from(event.dataTransfer?.files ?? []).find((f) =>
          f.type.startsWith('image/'),
        );
        if (!image) return false;
        event.preventDefault();
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        const wsId = resolveWorkspaceId(workspaceIdRef.current, dataRef.current.filePath);
        void saveImageBlob(image, wsId).then((src) => {
          if (!src) return;
          if (typeof pos === 'number') insertImageAtPos(view, src, pos);
          else insertImageAtSelection(view, src);
        });
        return true;
      },
    },
    onUpdate: ({ editor }) => {
      if (readOnly) return;
      // Tiptap may emit update transactions while a note initializes or
      // normalizes its stored markdown. Those are not user edits; writing
      // them back replaces the whole canvas nodes array for every mounted
      // file node and can collide with unrelated interactions.
      if (!editor.isFocused) return;
      editorDirtyRef.current = true;
      onContentChange?.();
      // Coalesce the expensive serialize + nodes-array writeback (I-1).
      pendingEditorRef.current = editor;
      pendingTargetRef.current = { nodeId: nodeIdRef.current, filePath: dataRef.current.filePath };
      if (contentCommitRef.current) clearTimeout(contentCommitRef.current);
      contentCommitRef.current = setTimeout(() => commitContent(), CONTENT_COMMIT_MS);

      // Slash menu must track the caret on every keystroke — a cheap local read.
      const { from } = editor.state.selection;
      const startPos = Math.max(0, from - 60);
      const textBefore = editor.state.doc.textBetween(startPos, from, '\n', '\0');
      const slashQuery = parseSlashQuery(textBefore, from);
      if (slashQuery) {
        const coords = editor.view.coordsAtPos(slashQuery.slashFrom);
        openSlashMenu((prev) => ({
          x: coords.left,
          y: coords.bottom,
          top: coords.top,
          query: slashQuery.query,
          index: prev?.query === slashQuery.query ? prev.index : 0,
          slashFrom: slashQuery.slashFrom,
        }));
      } else {
        if (slashMenuRef.current) closeSlashMenu();
      }
    },
    onSelectionUpdate: ({ editor }) => {
      if (readOnly || editor.state.selection.empty) {
        closeBubble();
        return;
      }
      requestAnimationFrame(() => {
        const domSel = window.getSelection();
        if (!domSel || domSel.rangeCount === 0) {
          closeBubble();
          return;
        }
        const selRect = domSel.getRangeAt(0).getBoundingClientRect();
        openBubble({
          x: selRect.left + selRect.width / 2,
          y: selRect.top,
          bottom: selRect.bottom,
        });
      });
    },
    onBlur: ({ event }) => {
      commitContent(true); // flush pending debounced edit before focus leaves
      closeSlashMenu();
      closeMentionMenu();
      const nextFocus = event.relatedTarget;
      if (
        nextFocus instanceof Element
        && nextFocus.closest('.note-bubble-menu, .note-bubble-type-menu, .note-bubble-color-menu, .note-bubble-more-menu')
      ) {
        return;
      }
      closeBubble();
    },
  });

  // Flush on unmount (node deleted / workspace switched while focused).
  // Keep this effect mounted once: depending on commitContent would run the
  // cleanup after ordinary parent re-renders, prematurely flushing the
  // debounce and replacing the full nodes array mid-typing.
  useEffect(() => () => latestCommitContentRef.current(true), []);

  const reloadContent = useCallback((content: string) => {
    if (!editor) return;
    if (contentCommitRef.current) clearTimeout(contentCommitRef.current);
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    contentCommitRef.current = null;
    saveTimerRef.current = null;
    pendingEditorRef.current = null;
    editorDirtyRef.current = false;
    prevContentRef.current = content;
    if (getMarkdown(editor) !== content) editor.commands.setContent(content || '', { emitUpdate: false });
    setModified(false);
  }, [editor, prevContentRef, setModified]);

  // Sync content when file opens externally
  useEffect(() => {
    if (!editor) return;
    const previousTarget = editorTargetRef.current;
    const changedTarget = previousTarget.nodeId !== nodeIdRef.current
      || (!!previousTarget.filePath && !!data.filePath && previousTarget.filePath !== data.filePath);
    editorTargetRef.current = { nodeId: nodeIdRef.current, filePath: data.filePath };
    if (changedTarget) { reloadContent(data.content || ''); return; }
    if (!previousTarget.filePath && data.filePath && editorDirtyRef.current && pendingEditorRef.current) {
      void persistToFileRef.current(getMarkdown(editor), data.filePath);
    }
    if (data.content === prevContentRef.current) {
      // A file write acknowledgement clears dirty state through reloadContent;
      // node-index metadata alone cannot prove that its Markdown was saved.
      if (!data.filePath && !data.modified && !hasPendingFileWrite && !contentCommitRef.current) editorDirtyRef.current = false;
      return;
    }
    // A SQL/file refresh cannot replace keystrokes still inside the debounce
    // or a draft whose file save failed. Explicit discard uses reloadContent.
    if (!readOnly && (editorDirtyRef.current || data.modified || hasPendingFileWrite || contentCommitRef.current)) return;
    reloadContent(data.content || '');
  }, [data.content, data.filePath, data.modified, editor, hasPendingFileWrite, nodeIdRef, prevContentRef, readOnly, reloadContent]);

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!readOnly);
    if (readOnly) {
      resetForReadOnly();
    }
  }, [editor, readOnly, resetForReadOnly]);

  // Slash menu keyboard navigation — capture phase so we intercept before ProseMirror
  useEffect(() => {
    if (!canvasKeyboardActive) {
      closeSlashMenu();
      closeMentionMenu();
    }
  }, [canvasKeyboardActive, closeMentionMenu, closeSlashMenu]);

  useEffect(() => {
    if (!editor || readOnly || !canvasKeyboardActive) return;
    const handler = (e: KeyboardEvent) => {
      const menu = slashMenuRef.current;
      if (!menu || !editor.isFocused) return;
      // Arrow/Enter/Escape during IME composition steer the candidate
      // window (e.g. a Chinese query after the slash) — leave them alone.
      if (isImeComposing(e)) return;
      const items = filterCmds(menu.query);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopImmediatePropagation();
        moveSlashSelection(1, items.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopImmediatePropagation();
        moveSlashSelection(-1, items.length);
      } else if (e.key === 'Enter') {
        const item = items[menu.index] ?? items[0];
        if (item) {
          e.preventDefault();
          e.stopImmediatePropagation();
          item.run(editor, menu.slashFrom, editor.state.selection.from, slashCtxRef.current);
          closeSlashMenu();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeSlashMenu();
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [canvasKeyboardActive, editor, readOnly, closeSlashMenu, moveSlashSelection]);

  const slashCtx: SlashCmdContext = {
    requestLink: (initial: string) => {
      if (!readOnly) openControlledLinkPrompt(initial);
    },
    requestImage: () => {
      if (!readOnly) imageInputRef.current?.click();
    },
  };
  const slashCtxRef = useRef<SlashCmdContext>(slashCtx);
  slashCtxRef.current = slashCtx;

  const handleSlashSelect = useCallback((cmd: SlashCmd) => {
    if (readOnly || !editor || !slashMenuRef.current) return;
    const { slashFrom } = slashMenuRef.current;
    cmd.run(editor, slashFrom, editor.state.selection.from, slashCtxRef.current);
    closeSlashMenu();
  }, [editor, readOnly, closeSlashMenu, slashMenuRef]);

  const openLinkPrompt = useCallback(() => {
    if (readOnly || !editor) return;
    const initial = (editor.getAttributes('link')?.href as string | undefined) ?? '';
    openControlledLinkPrompt(initial);
  }, [editor, readOnly, openControlledLinkPrompt]);

  const applyLink = useCallback(
    (url: string) => {
      if (readOnly || !editor) return;
      const trimmed = url.trim();
      if (trimmed === '') {
        editor.chain().focus().extendMarkRange('link').unsetLink().run();
      } else {
        editor
          .chain()
          .focus()
          .extendMarkRange('link')
          .setLink({ href: trimmed })
          .run();
      }
      closeLinkPrompt();
    },
    [editor, readOnly, closeLinkPrompt],
  );

  const cancelLink = useCallback(() => {
    closeLinkPrompt();
    requestAnimationFrame(() => {
      if (editor && !editor.isDestroyed) editor.commands.focus();
    });
  }, [closeLinkPrompt, editor]);

  const insertImageFromFile = useCallback(
    async (file: File) => {
      if (readOnly || !editor) return;
      const wsId = resolveWorkspaceId(workspaceIdRef.current, dataRef.current.filePath);
      const src = await saveImageBlob(file, wsId);
      if (src) editor.chain().focus().setImage({ src }).run();
    },
    [editor, dataRef, workspaceIdRef, readOnly],
  );

  const openImagePicker = useCallback(() => {
    if (!readOnly) imageInputRef.current?.click();
  }, [readOnly]);

  const openNoteFindBar = useCallback(() => {
    if (!readOnly) openFindBar();
  }, [readOnly, openFindBar]);

  // Window-level note shortcuts (Cmd+S save, Cmd+F find), scoped to the focused
  // editor so they don't fire across every mounted note.
  useNoteKeyboard({
    editor,
    readOnly,
    dataRef,
    persistToFile,
    getMarkdown,
    onOpenFind: openNoteFindBar,
  });

  return {
    editor,
    interactions,
    slashMenu,
    bubble,
    handleSlashSelect,
    linkPrompt,
    openLinkPrompt,
    applyLink,
    cancelLink,
    imageInputRef,
    openImagePicker,
    insertImageFromFile,
    findBarOpen,
    openFindBar: openNoteFindBar,
    closeFindBar,
    outlineOpen,
    toggleOutline,
    closeOutline,
    reloadContent,
  };
};
