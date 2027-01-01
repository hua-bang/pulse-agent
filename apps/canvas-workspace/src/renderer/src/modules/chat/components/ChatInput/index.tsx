import { isH5AgentTab, isMobileWebViewport } from '../../../../shared/canvasMotion';
import { memo, useRef, useEffect, useState, useMemo, type ClipboardEventHandler, type KeyboardEventHandler, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from 'react';
import './index.css';
import type { CanvasModelStatus, ChatImageAttachment } from '../../../../types';
import { NodeTypeIcon, PlusIcon } from '../../../../components/icons';
import { MentionNodeIcon } from '../../mentions/mentions';
import { ModelSwitcher, WebModelButton } from '../../../models';
import type { SelectedContextChip } from '../ChatComposer/types';
import { useI18n } from '../../../../i18n';
import { CHAT_MENTION_LISTBOX_ID, chatMentionOptionId } from '../ChatMentionPopup';
import { ChatInputAttachments } from './ChatInputAttachments';
import { ChatRunQueue } from './ChatRunQueue';
import { routeSelectedFiles } from '../../attachments/osFileTransfer';
import { useChatFileDrop } from './useChatFileDrop';
import type { QueuedInput } from '../../runtime/useChatRunQueue';
import { Button } from '../../../../components/ui';
interface ChatInputProps {
  loading: boolean;
  input: string;
  selectedContext?: SelectedContextChip[];
  onRemoveContext?: (key: string) => void;
  attachments?: ChatImageAttachment[];
  contextComposer?: boolean;
  knowledgeMode?: boolean;
  placeholder?: string;
  /** Blocks submitting the current draft, for example while a session opens. */
  sendDisabled?: boolean;
  /** Blocks controls that could mutate the conversation while a session opens. */
  interactionDisabled?: boolean;
  runInputDisabled?: boolean;
  modelStatus?: CanvasModelStatus;
  modelSelection?: { mode: 'auto' | 'model'; providerId?: string; modelId?: string };
  modelLabel?: string;
  onSelectModel?: (providerId: string, modelId: string) => Promise<void>;
  onOpenModelSettings?: () => void;
  editableRef: RefObject<HTMLDivElement>;
  mentionPopup?: ReactNode;
  mentionOpen?: boolean;
  mentionIndex?: number;
  onInput: () => void;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
  onPaste: ClipboardEventHandler<HTMLDivElement>;
  onAttachFiles?: (files: FileList | File[]) => void;
  /** Inserts a dropped file or folder as a mention. */
  onInsertFile?: (filePath: string, isDirectory?: boolean) => void;
  scopeId?: string;
  onStageError?: (fileName: string, message: string) => void;
  onRemoveAttachment?: (id: string) => void;
  onRetryAttachment?: (id: string) => void;
  onSend: () => Promise<boolean>;
  onQueue?: () => Promise<boolean>;
  queuedInputs?: QueuedInput[];
  steeringInputId?: number;
  onSteerQueued?: (id: number) => Promise<boolean>;
  onRemoveQueued?: (id: number) => void;
  onEditQueued?: (id: number) => void;
  onReorderQueued?: (id: number, direction: 'up' | 'down') => void;
  onAbort: (action?: 'check') => Promise<boolean>;
  /** Focus/navigate to a clicked mention chip's target (node or workspace). */
  onMentionNavigate?: (chip: HTMLElement) => void;
  /** Optional compact strip rendered inside `.chat-input-container` right above the input box. */
  composerAccessory?: ReactNode;
}

/** Node chips already mentioned inline in the draft, which would show the
 * same node twice. Reads the editable on each render; `input` changes with
 * every chip insert or delete, so the result stays current. */
const inlineMentionedNodeIds = (editable: HTMLElement | null): string[] => (
  editable
    ? Array.from(editable.querySelectorAll<HTMLElement>('[data-mention-kind="node"][data-node-id]'))
      .map(chip => chip.dataset.nodeId as string)
    : []
);

const chipIconType = (chip: SelectedContextChip): string => {
  if (chip.kind === 'canvas') return 'workspace';
  if (chip.kind === 'app') return 'iframe';
  if (chip.kind === 'task') return 'scheduled';
  if (chip.kind === 'skill') return 'skill';
  return chip.nodeType ?? 'file';
};

export const ChatInput = memo(({
  loading,
  input,
  selectedContext,
  onRemoveContext,
  attachments = [],
  contextComposer = false,
  knowledgeMode = false,
  placeholder,
  sendDisabled = false,
  interactionDisabled = false,
  runInputDisabled = false,
  modelStatus,
  modelSelection = { mode: 'auto' },
  modelLabel,
  onSelectModel,
  onOpenModelSettings,
  editableRef,
  mentionPopup,
  mentionOpen = false,
  mentionIndex = 0,
  onInput,
  onKeyDown,
  onPaste,
  onAttachFiles,
  onInsertFile,
  scopeId,
  onStageError,
  onRemoveAttachment,
  onRetryAttachment,
  onSend,
  onQueue,
  queuedInputs = [],
  steeringInputId,
  onSteerQueued,
  onRemoveQueued,
  onEditQueued,
  onReorderQueued,
  onAbort,
  onMentionNavigate,
  composerAccessory,
}: ChatInputProps) => {
  const { t } = useI18n();
  const [stop, setStop] = useState<'stopping' | 'requested' | 'stopped' | 'unconfirmed' | 'checking' | 'ended'>();
  const stopAttempt = useRef(0);
  const stopping = stop === 'stopping' || stop === 'checking';
  const [jobs,setJobs]=useState<{file:File,failed:boolean}[]>([]);
  const active=useRef(new Set<File>());
  useEffect(() => {
    if (loading) {
      stopAttempt.current++;
      setStop(undefined);
    }
  }, [loading]);
  useEffect(() => {
    if (!loading && stop === 'requested') setStop('stopped');
    if (!loading && stop === 'unconfirmed') setStop('ended');
    if (stop !== 'stopped' && stop !== 'ended') return;
    const expiry = window.setTimeout(() => setStop(undefined), 5000);
    return () => window.clearTimeout(expiry);
  }, [loading, stop]);
  useEffect(() => () => { stopAttempt.current++; }, []);
  useEffect(()=>()=>active.current.clear(),[]);
  function remove(file:File){ active.current.delete(file);setJobs(prev=>prev.filter(j=>j.file!==file)) }
  function stage(file:File){
    if(!onInsertFile || file.type.startsWith('image/')){
      routeSelectedFiles([file],{onAttachFiles,onInsertFile,scopeId,onStageError});return;
    }
    active.current.add(file);
    setJobs(prev=>[...prev.filter(j=>j.file!==file),{file,failed:false}]);
    routeSelectedFiles([file],{scopeId,onInsertFile:(path,dir)=>{
      if(!active.current.has(file))return;
      onInsertFile(path,dir);remove(file);
    },onStageError:()=>setJobs(prev=>prev.map(j=>j.file===file?{file,failed:true}:j))});
  }
  async function requestStop(trigger: HTMLButtonElement, check = false) {
    const attempt = ++stopAttempt.current;
    setStop(check ? 'checking' : 'stopping');
    const confirmed = await (check ? onAbort('check') : onAbort()).catch(() => false);
    if (attempt !== stopAttempt.current) return;
    if (confirmed && (document.activeElement === trigger || document.activeElement === document.body)) {
      editableRef.current?.focus();
    }
    setStop(confirmed ? 'requested' : 'unconfirmed');
  }
  const fileDrop = useChatFileDrop({
    disabled: interactionDisabled,
    onAttachFiles,
    onInsertFile,
    scopeId,
    onStageError,
  });
  const hasSelectedContext = contextComposer && !loading && (selectedContext?.length ?? 0) > 0;
  const mentionedNodeIds = hasSelectedContext && input ? inlineMentionedNodeIds(editableRef.current) : [];
  const contextChips = hasSelectedContext
    ? (selectedContext ?? []).filter(chip => (
      chip.kind !== 'node' || !mentionedNodeIds.some(id => chip.key.endsWith(`:${id}`))
    ))
    : [];
  const showContextChips = contextChips.length > 0;
  const readyAttachments = useMemo(
    () => attachments.filter(attachment => (attachment.status ?? 'ready') === 'ready' && attachment.path),
    [attachments],
  );
  const attachmentSendBlocked = jobs.length>0 || attachments.some(
    attachment => attachment.status === 'uploading' || attachment.status === 'failed',
  );
  const hasSendableContent = Boolean(input.trim() || readyAttachments.length > 0);
  const canSend = hasSendableContent && !sendDisabled && !attachmentSendBlocked;
  const canQueue = Boolean(canSend && !stop && !runInputDisabled && attachments.length === 0);
  const queueButtonLabel = attachments.length > 0
    ? t('chat.queueAttachmentsUnsupported')
    : t('chat.queueMessage');
  // The box is about twice the height of the editable line; a click on its
  // padding or empty toolbar row should still place the caret.
  const focusInputFromBox = (event: ReactMouseEvent<HTMLDivElement>) => {
    const editable = editableRef.current;
    if (interactionDisabled || !editable) return;
    const target = event.target as HTMLElement;
    if (target.closest('button, input, textarea, a, select, [contenteditable="true"], [role="menu"], [role="listbox"]')) return;
    event.preventDefault();
    editable.focus();
    const range = document.createRange();
    range.selectNodeContents(editable);
    range.collapse(false);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
  };
  return (
    <div className="chat-input-container">
      {mentionPopup}
      {contextComposer && loading && queuedInputs.length === 0 && !composerAccessory && (
        <div className="chat-generating-status">{t('chat.generatingCanContinue')}</div>
      )}
      {onSteerQueued && onRemoveQueued && (
        <ChatRunQueue
          inputs={queuedInputs}
          disabled={interactionDisabled || stopping}
          steeringInputId={steeringInputId}
          onSteer={onSteerQueued}
          onRemove={onRemoveQueued}
          onEdit={onEditQueued}
          onReorder={onReorderQueued}
        />
      )}
      {composerAccessory}
      {(stop || jobs.length > 0) && <div aria-live="polite" className="v2-feedback">
      {stop && (
        <div data-stop-state={stop}>
          {t(`chat.queue.${stop}`)}
          {loading && stop === 'unconfirmed' && (
            <Button size="xs" onClick={event => void requestStop(event.currentTarget, true)}>
              {t('chat.queue.check')}
            </Button>
          )}
        </div>
      )}
      {jobs.map(({file,failed},index)=><div key={index} data-upload-failed={failed || undefined}><span>{file.name}</span>{failed?t('chat.attachmentFailed'):t('chat.attachmentUploading')}{failed&&<button type="button" onClick={()=>stage(file)}>{t('chat.retry')}</button>}<button type="button" onClick={()=>remove(file)}>{t('chat.deleteSessionAction')}</button></div>)}
      </div>}
      <div
        className={`chat-input-box${loading ? ' chat-input-box--generating' : ''}${fileDrop.active ? ' chat-input-box--file-drop' : ''}`}
        onMouseDown={focusInputFromBox}
        onDragOver={fileDrop.onDragOver}
        onDragLeave={fileDrop.onDragLeave}
        onDrop={fileDrop.onDrop}
      >
        {showContextChips && (
          <div className="chat-context-chips" aria-label={t('chat.currentContext')}>
            {contextChips.map(chip => (
              <span
                key={chip.key}
                className="chat-context-chip"
                data-context-kind={chip.kind}
                data-node-type={chip.nodeType}
              >
                <span className="chat-context-chip-icon">
                  {chip.kind === 'tag'
                    ? <span className="chat-context-chip-hash">#</span>
                    : <MentionNodeIcon nodeType={chipIconType(chip)} size={13} />}
                </span>
                <span className="chat-context-chip-label">{chip.label}</span>
                {onRemoveContext && chip.removable !== false && (
                  <button
                    type="button"
                    className="chat-context-chip-remove"
                    onClick={() => onRemoveContext(chip.key)}
                    disabled={interactionDisabled}
                    aria-label={t('chat.removeContext', { name: chip.label })}
                    title={t('chat.removeContext', { name: chip.label })}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
        <ChatInputAttachments
          attachments={attachments}
          readyAttachments={readyAttachments}
          interactionDisabled={interactionDisabled}
          onRemoveAttachment={onRemoveAttachment}
          onRetryAttachment={onRetryAttachment}
        />
        <div
          ref={editableRef}
          className="chat-input"
          contentEditable={!interactionDisabled}
          enterKeyHint={isMobileWebViewport() ? 'enter' : undefined}
          role="combobox"
          aria-disabled={interactionDisabled || undefined}
          aria-label={t('chat.messageInput')}
          aria-multiline="true"
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={mentionOpen}
          aria-controls={mentionOpen ? CHAT_MENTION_LISTBOX_ID : undefined}
          aria-activedescendant={mentionOpen && mentionIndex >= 0
            ? chatMentionOptionId(mentionIndex)
            : undefined}
          data-placeholder={placeholder ?? (knowledgeMode
            ? (contextChips.length === 1 && contextChips[0]?.kind === 'node'
              ? t('chat.askCurrentNode')
              : contextChips.length > 0
                ? t('chat.askKnowledgeScope')
                : t('chat.askKnowledge'))
            : contextComposer
              // Page context (an open app or skill) is not a node selection.
              ? (contextChips.some(chip => chip.removable !== false)
                ? t('chat.askSelectedNodes')
                : t('chat.askCanvas'))
            : (loading ? t('chat.generatingPlaceholder') : t('chat.askAnything')))}
          onInput={onInput}
          onKeyDown={event=>{if(active.current.size && !isMobileWebViewport() && event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();return}onKeyDown(event)}}
          onPaste={onPaste}
          onClick={(event) => {
            const chip = (event.target as HTMLElement).closest<HTMLElement>(
              '.chat-mention-chip--clickable',
            );
            // A single tap beside a noneditable node can select the whole chip on Chrome.
            // Keep the next typed character from replacing the reference.
            if (!chip && event.detail === 1 && isMobileWebViewport()) {
              const selection = window.getSelection();
              if (selection?.rangeCount && !selection.isCollapsed) {
                const range = selection.getRangeAt(0);
                const node = range.cloneContents().querySelector('[data-mention-kind="node"]');
                if (node && range.toString().trim() === node.textContent?.trim()) selection.collapseToEnd();
              }
            }
            if (chip) onMentionNavigate?.(chip);
          }}
        />
        <div className="chat-input-footer">
          <div className="chat-input-footer-left">
            {contextComposer ? (
              <>
              <button
                type="button"
                className="chat-input-icon-btn"
                title={t('chat.addContext')}
                aria-label={t('chat.addContext')}
                disabled={interactionDisabled}
                onClick={() => {
                  const editable = editableRef.current;
                  if (!editable) return;
                  editable.focus();
                  const selection = window.getSelection();
                  const before = selection?.anchorNode?.nodeType === Node.TEXT_NODE
                    ? (selection.anchorNode.textContent ?? '').slice(0, selection.anchorOffset)
                    : (editable.textContent ?? '');
                  const needsSpace = before.length > 0 && !/[\s\u00a0]$/.test(before);
                  document.execCommand('insertText', false, needsSpace ? ' @' : '@');
                  onInput();
                }}
              >
                <PlusIcon size={18} strokeWidth={1.35} />
              </button>
              {(onAttachFiles || onInsertFile) && <button
                type="button"
                className="chat-input-icon-btn"
                title={t('chat.addFiles')}
                aria-label={t('chat.addFiles')}
                disabled={interactionDisabled}
                onClick={() => {
                  const input = document.createElement('input');
                  input.type = 'file';
                  input.multiple = true;
                  input.onchange = () => {
                    if(input.files)Array.from(input.files).forEach(stage);
                  };
                  input.click();
                }}
              >
                {isH5AgentTab() ? (
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path
                      d="M20 11 11 20a5.6 5.6 0 0 1-8-8l10-10a4.24 4.24 0 0 1 6 6L9 18a2.12 2.12 0 0 1-3-3l9-9"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinecap="round"
                    />
                  </svg>
                ) : <NodeTypeIcon type="file" size={18} />}
              </button>}
              </>
            ) : loading ? (
              <div className="chat-generating-indicator">
                <div className="chat-loading-dot" />
                <div className="chat-loading-dot" />
                <div className="chat-loading-dot" />
                <span className="chat-generating-label">{t('chat.generating')}</span>
              </div>
            ) : null}
          </div>
          <div className="chat-input-footer-right">
            {typeof document !== 'undefined' && document.documentElement.dataset.pulseWebModelConfigurable === 'true' ? (
              <WebModelButton disabled={interactionDisabled || loading} />
            ) : contextComposer
              && onSelectModel
              && onOpenModelSettings
              && !(typeof document !== 'undefined' && document.documentElement.dataset.pulseWeb === 'true') && (
              <ModelSwitcher
                status={modelStatus}
                selection={modelSelection}
                label={modelLabel ?? t('models.auto')}
                disabled={interactionDisabled || loading}
                onSelectModel={onSelectModel}
                onOpenSettings={onOpenModelSettings}
              />
            )}
            {loading ? (<>
              {onQueue && (
                <Button
                  size="sm"
                  onMouseDown={event => { if (isMobileWebViewport()) event.preventDefault(); }}
                  className={`chat-send-btn chat-queue-btn${canQueue ? ' chat-send-btn--active' : ''}`}
                  onClick={() => void onQueue()}
                  disabled={!canQueue}
                  title={queueButtonLabel}
                  aria-label={queueButtonLabel}
                >
                  {t('chat.queue')}
                </Button>
              )}
              <Button
                size="sm"
                className="chat-send-btn chat-send-btn--stop"
                disabled={stopping || stop === 'requested' || interactionDisabled}
                onClick={event => void requestStop(event.currentTarget)}
                title={t('chat.stopGenerating')}
                aria-label={t('chat.stopGenerating')}
              >
                {t('chat.queue.stop')}
              </Button>
            </>) : (
              <button
                type="button"
                onMouseDown={event => { if (isMobileWebViewport()) event.preventDefault(); }}
                className={`chat-send-btn${canSend ? ' chat-send-btn--active' : ''}`}
                onClick={async (event) => {
                  const trigger = event.currentTarget;
                  const sent = await onSend();
                  if (!sent) return;
                  if (isMobileWebViewport()) {
                    editableRef.current?.blur();
                    return;
                  }
                  if (document.activeElement === trigger || document.activeElement === document.body) {
                    editableRef.current?.focus();
                  }
                }}
                disabled={!canSend}
                title={t('chat.sendMessage')}
                aria-label={t('chat.sendMessage')}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M8 13V4.5M8 4.5l-3.5 3.5M8 4.5l3.5 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
