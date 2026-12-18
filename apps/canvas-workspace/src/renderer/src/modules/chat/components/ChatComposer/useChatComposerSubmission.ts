import { hasPendingReference } from '../utils/hasPendingReference';
import { useCallback, useRef, useState, type RefObject } from 'react';
import type {
  AgentRequestContext,
  ChatImageAttachment,
  ChatRunInputMode,
} from '../../../../types';
import { collectEditableContext } from '../../mentions/editableContext';

interface Options {
  attachments: ChatImageAttachment[];
  attachmentSendBlocked: boolean;
  clearInput: () => void;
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

  const collectRequestContext = useCallback((requestContext?: AgentRequestContext) => {
    return collectEditableContext(
      editableRef.current,
      requestContext ?? getRequestContext?.(),
      Boolean(collectStructuredContext),
    );
  }, [collectStructuredContext, editableRef, getRequestContext]);

  const submitCurrentInput = useCallback(async (requestContext?: AgentRequestContext) => {
    if (isSubmitBlocked?.() || hasPendingReference(editableRef.current) || attachmentSendBlocked) return false;
    const readyAttachments = attachments.filter(attachment => (
      attachment.status === undefined || attachment.status === 'ready'
    ));
    const accepted = await onSubmit(input, collectRequestContext(requestContext), readyAttachments);
    if (accepted) clearInput();
    return accepted;
  }, [attachmentSendBlocked, attachments, clearInput, collectRequestContext, editableRef, input, isSubmitBlocked, onSubmit]);

  const submitCurrentInputDuringRun = useCallback(async (mode: ChatRunInputMode) => {
    if (isSubmitBlocked?.() || hasPendingReference(editableRef.current)) return false;
    if (!onSubmitDuringRun || runInputSubmittingRef.current || attachmentSendBlocked || attachments.length > 0) return false;
    runInputSubmittingRef.current = true;
    setRunInputSubmitting(true);
    try {
      const accepted = await onSubmitDuringRun(mode, input, collectRequestContext());
      if (accepted) clearInput();
      return accepted;
    } finally {
      runInputSubmittingRef.current = false;
      setRunInputSubmitting(false);
    }
  }, [attachmentSendBlocked, attachments.length, clearInput, collectRequestContext, editableRef, input, isSubmitBlocked, onSubmitDuringRun]);

  return { runInputSubmitting, submitCurrentInput, submitCurrentInputDuringRun };
};
