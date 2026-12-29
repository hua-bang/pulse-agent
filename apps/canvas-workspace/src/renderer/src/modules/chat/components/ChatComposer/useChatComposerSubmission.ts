import { hasPendingReference } from '../utils/hasPendingReference';
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type {
  AgentRequestContext,
  ChatImageAttachment,
  ChatRunInputMode,
} from '../../../../types';
import { getChatComposerDraft, updateChatComposerDraft } from '../../composer/chatComposerDraftStore';
import { collectEditableContext } from '../../mentions/editableContext';

interface Options {
  attachments: ChatImageAttachment[];
  attachmentSendBlocked: boolean;
  clearInput: () => void;
  draftKey: string;
  collectStructuredContext?: boolean;
  editableRef: RefObject<HTMLDivElement>;
  getRequestContext?: () => AgentRequestContext | undefined;
  input: string;
  isSubmitBlocked?: () => boolean;
  onSubmit: (
    text: string,
    requestContext?: AgentRequestContext,
    attachments?: ChatImageAttachment[],
  ) => Promise<boolean>;
  onSubmitDuringRun?: (
    mode: ChatRunInputMode,
    text: string,
    requestContext?: AgentRequestContext,
  ) => Promise<boolean>;
}

export const useChatComposerSubmission = ({
  attachments,
  attachmentSendBlocked,
  clearInput,
  draftKey,
  collectStructuredContext,
  editableRef,
  getRequestContext,
  input,
  isSubmitBlocked,
  onSubmit,
  onSubmitDuringRun,
}: Options) => {
  const [runInputSubmitting, setRunInputSubmitting] = useState(false);
  const runInputSubmittingRef = useRef(false);

  const draft = getChatComposerDraft(draftKey);
  const activeKey = useRef<string>();
  useLayoutEffect(() => {
    activeKey.current = draftKey;
    return () => { activeKey.current = undefined; };
  }, [draftKey]);

  const ownsInput = useCallback(() => (
    activeKey.current === draftKey && getChatComposerDraft(draftKey) === draft
  ), [draft, draftKey]);

  const collectRequestContext = useCallback((requestContext?: AgentRequestContext) => {
    return collectEditableContext(
      editableRef.current,
      requestContext ?? getRequestContext?.(),
      Boolean(collectStructuredContext),
    );
  }, [collectStructuredContext, editableRef, getRequestContext]);

  const submitCurrentInput = useCallback(async (requestContext?: AgentRequestContext) => {
    if (isSubmitBlocked?.() || hasPendingReference(editableRef.current) || attachmentSendBlocked) return false;
    if (!ownsInput()) return false;
    const readyAttachments = attachments.filter(attachment => (
      attachment.status === undefined || attachment.status === 'ready'
    ));
    // Capture chips before clearing. The next keystroke belongs to a new
    // draft even when the host has not acknowledged the original POST yet.
    const context = collectRequestContext(requestContext);
    const editor = editableRef.current;
    const children = editor ? Array.from(editor.childNodes) : [];
    clearInput();
    const cleared = getChatComposerDraft(draftKey);
    let accepted = false;
    try {
      accepted = await onSubmit(input, context, readyAttachments);
      return accepted;
    } finally {
      if (!accepted && getChatComposerDraft(draftKey) === cleared) {
        // An immediate refusal can batch clear and restore into one React
        // commit, so the HTML sync effect may see no change.
        if (editor && editor === editableRef.current && activeKey.current === draftKey && !editor.hasChildNodes()) {
          editor.replaceChildren(...children);
        }
        updateChatComposerDraft(draftKey, () => draft);
      }
    }
  }, [
    attachmentSendBlocked, attachments, clearInput, collectRequestContext, draft, draftKey,
    editableRef, input, isSubmitBlocked, onSubmit, ownsInput,
  ]);

  const submitCurrentInputDuringRun = useCallback(async (mode: ChatRunInputMode) => {
    if (isSubmitBlocked?.() || hasPendingReference(editableRef.current)) return false;
    if (!onSubmitDuringRun || runInputSubmittingRef.current || attachmentSendBlocked || attachments.length > 0) return false;
    if (!ownsInput()) return false;
    const editor = editableRef.current;
    runInputSubmittingRef.current = true;
    setRunInputSubmitting(true);
    try {
      const accepted = await onSubmitDuringRun(mode, input, collectRequestContext());
      if (accepted && editableRef.current === editor && ownsInput()) clearInput();
      return accepted;
    } finally {
      runInputSubmittingRef.current = false;
      setRunInputSubmitting(false);
    }
  }, [attachmentSendBlocked, attachments.length, clearInput, collectRequestContext, editableRef, input, isSubmitBlocked, onSubmitDuringRun, ownsInput]);

  const queueCurrentInput = useCallback(
    () => submitCurrentInputDuringRun('follow-up'),
    [submitCurrentInputDuringRun],
  );

  return { runInputSubmitting, submitCurrentInput, submitCurrentInputDuringRun, queueCurrentInput };
};
