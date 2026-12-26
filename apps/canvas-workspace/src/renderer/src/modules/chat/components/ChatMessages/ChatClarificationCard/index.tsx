import './index.css';
import { lazy, Suspense, useEffect, useId, useRef } from 'react';
import { useI18n } from '../../../../../i18n';
import { isImeComposing } from '../../../../../utils/ime';
import { CANVAS_NODE_TYPE_LABEL_KEY } from '../../../../../utils/nodeTypeI18n';
import { BotAvatarIcon } from '../../../../../components/icons';
import { Button } from '../../../../../components/ui';
import { ApprovalPreviewBoundary } from './ApprovalPreviewBoundary';
import type { CanvasNode, PendingClarification } from '../../../../../types';
import { SESSION_APPROVAL_ANSWER } from '../../../../../../../shared/agent-chat';
import { loadApprovalNodePreview } from '../../../../../shared/approvalNodePreview';

const CanvasApprovalNodePreview = lazy(loadApprovalNodePreview);

const isMacPlatform = () => (
  typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent)
);

interface ChatClarificationCardProps {
  pendingClarify: PendingClarification;
  clarifyInput: string;
  answering: boolean;
  disabled?: boolean;
  error: string | null;
  onInputChange: (value: string) => void;
  onAnswer: (answerOverride?: string) => Promise<void>;
}

export const ChatClarificationCard = ({
  pendingClarify,
  clarifyInput,
  answering,
  disabled = false,
  error,
  onInputChange,
  onAnswer,
}: ChatClarificationCardProps) => {
  const { t } = useI18n();
  const errorId = useId();
  const questionId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const approval = pendingClarify.kind === 'approval';
  const defaultAction = pendingClarify.defaultAnswer?.trim().toLowerCase() === 'yes'
    ? t('chat.approve')
    : t('chat.reject');
  const question = pendingClarify.questionKey
    ? t(pendingClarify.questionKey, pendingClarify.questionParams)
    : pendingClarify.question;
  const summary = pendingClarify.nodeSummary;
  const typeKey = summary
    ? CANVAS_NODE_TYPE_LABEL_KEY[summary.type as CanvasNode['type']]
    : undefined;
  const sessionLabel = pendingClarify.sessionApprovalScope === 'node-creation'
    ? t('chat.nodes')
    : t('chat.approveForSession');
  const modKeyLabel = isMacPlatform() ? '⌘' : 'Ctrl+';

  useEffect(() => {
    if (approval || answering || disabled) return;
    if (window.matchMedia?.('(pointer: coarse)')?.matches) return;
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [approval, answering, disabled, pendingClarify.id]);

  const handleCardKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!approval || answering || disabled || event.defaultPrevented || event.repeat || isImeComposing(event)) {
      return;
    }
    const hasMod = isMacPlatform() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (hasMod && !event.altKey && event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey && pendingClarify.allowSessionApproval) {
        void onAnswer(SESSION_APPROVAL_ANSWER);
      } else if (!event.shiftKey) {
        void onAnswer('Yes');
      }
    }
  };

  return (
    <div
      className="chat-message chat-message-assistant chat-message--clarification"
      role="status"
      aria-live="polite"
      aria-busy={answering || undefined}
      onKeyDown={handleCardKeyDown}
    >
      <div className="chat-message-avatar">
        <BotAvatarIcon size={18} />
      </div>
      <div className="chat-message-body">
        <div className="chat-clarify-card">
          <div className="chat-clarify-label">
            {t(approval ? 'chat.approvalRequired' : 'chat.needsClarification')}
          </div>
          <div id={questionId} className="chat-clarify-question">{question}</div>
          {summary && (
            <div className="chat-clarify-context">
              {`${summary.title} · ${typeKey ? t(typeKey) : summary.type}${summary.urlHost ? ` · ${summary.urlHost}` : ''}`}
            </div>
          )}
          {approval && pendingClarify.nodePreview && (
            <ApprovalPreviewBoundary
              key={`preview:${pendingClarify.id}`}
              fallback={<div>{t('chat.approvalPreviewUnavailable')}</div>}
            >
              <Suspense fallback={null}>
                <CanvasApprovalNodePreview node={pendingClarify.nodePreview} />
              </Suspense>
            </ApprovalPreviewBoundary>
          )}
          {approval && pendingClarify.context ? (
            <details key={pendingClarify.id} className="chat-clarify-approval-details">
              <summary>{t('chat.turn.technicalDetails')}</summary>
              <div className="chat-clarify-context">{pendingClarify.context}</div>
            </details>
          ) : pendingClarify.context && (
            <div className="chat-clarify-context">{pendingClarify.context}</div>
          )}
          {approval ? (
            <>
              <div className="chat-clarify-approval-actions">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={answering || disabled}
                  title={`${t('chat.approve')} (${modKeyLabel}↵)`}
                  aria-keyshortcuts={isMacPlatform() ? 'Meta+Enter' : 'Control+Enter'}
                  onClick={() => void onAnswer('Yes')}
                >
                  {t('chat.approve')}
                </Button>
                {pendingClarify.allowSessionApproval && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={answering || disabled}
                    onClick={() => void onAnswer(SESSION_APPROVAL_ANSWER)}
                  >
                    {sessionLabel}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={answering || disabled}
                  title={`${t('chat.reject')} (Esc)`}
                  aria-keyshortcuts="Escape"
                  onClick={() => void onAnswer('No')}
                >
                  {t('chat.reject')}
                </Button>
              </div>
              {pendingClarify.defaultAnswer && (
                <div className="chat-clarify-approval-default">
                  {t('chat.approvalDefault', { answer: defaultAction })}
                </div>
              )}
            </>
          ) : <div className="chat-clarify-form">
            <input
              ref={inputRef}
              type="text"
              className="chat-clarify-input"
              value={clarifyInput}
              onChange={(event) => onInputChange(event.target.value)}
              onKeyDown={(event) => {
                if (
                  !answering
                  && !disabled
                  && event.key === 'Enter'
                  && !event.shiftKey
                  && !isImeComposing(event)
                ) {
                  event.preventDefault();
                  void onAnswer();
                }
              }}
              placeholder={t('chat.typeAnswer')}
              disabled={answering || disabled}
              aria-labelledby={questionId}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
            />
            <button
              type="button"
              className="chat-clarify-submit"
              onClick={() => void onAnswer()}
              disabled={!clarifyInput.trim() || answering || disabled}
            >
              {answering ? t('chat.sendingReply') : t('chat.reply')}
            </button>
          </div>}
          {error && (
            <div id={errorId} className="chat-clarify-error" role="alert">
              {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
