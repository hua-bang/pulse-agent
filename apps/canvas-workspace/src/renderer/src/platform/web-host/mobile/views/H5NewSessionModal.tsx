import { useEffect, useRef, useState } from 'react';
import { GLOBAL_CHAT_STORE_ID } from '../../../../../../shared/agent-chat';
import { useH5EnglishUi, useH5ModalLifecycle } from './useH5ViewHooks';

export interface H5WorkspaceOption {
  id: string;
  name: string;
}

export interface H5NewSessionModalProps {
  open: boolean;
  deviceLabel: string;
  senderName: string;
  workspaces: readonly H5WorkspaceOption[];
  defaultWorkspaceId: string;
  onClose: () => void;
  onOpenDevices: () => void;
  onOpenSettings: () => void;
  onSubmit: (workspaceId: string, prompt: string) => Promise<void>;
}

function greetingForNow(en: boolean, senderName: string): string {
  const hour = new Date().getHours();
  const name = senderName?.trim() || 'Pulse';
  if (en) {
    if (hour < 12) return `Morning, ${name}`;
    if (hour < 18) return `Afternoon, ${name}`;
    return `Evening, ${name}`;
  }
  if (hour < 12) return `上午好，${name}`;
  if (hour < 18) return `下午好，${name}`;
  return `晚上好，${name}`;
}

export function H5NewSessionModal({
  open,
  deviceLabel,
  senderName,
  workspaces,
  defaultWorkspaceId,
  onClose,
  onOpenDevices,
  onOpenSettings,
  onSubmit,
}: H5NewSessionModalProps) {
  const [selectedWs, setSelectedWs] = useState(defaultWorkspaceId || GLOBAL_CHAT_STORE_ID);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const en = useH5EnglishUi();
  useH5ModalLifecycle(open, onClose);

  useEffect(() => {
    if (!open) return;
    setSelectedWs(defaultWorkspaceId || GLOBAL_CHAT_STORE_ID);
    setPickerOpen(false);
    setPrompt('');
    setSubmitting(false);
    const id = window.requestAnimationFrame(() => textareaRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, [open, defaultWorkspaceId]);

  if (!open) return null;

  const globalLabel = en ? 'No project (Global)' : '全局对话';
  const currentWsLabel =
    selectedWs === GLOBAL_CHAT_STORE_ID
      ? globalLabel
      : workspaces.find((w) => w.id === selectedWs)?.name || globalLabel;

  const handleSend = async () => {
    const trimmed = prompt.trim();
    if (submitting || !trimmed) return;
    setSubmitting(true);
    try {
      await onSubmit(selectedWs, trimmed);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="pulse-h5-new-modal"
      data-h5-new-session-modal
      role="dialog"
      aria-modal="true"
      aria-label={en ? 'New conversation' : '新建会话'}
    >
      <div className="pulse-h5-new-head">
        <button
          type="button"
          className="pulse-h5-circle-close"
          data-h5-new-close
          aria-label={en ? 'Close' : '关闭'}
          onClick={onClose}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
          >
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div className="pulse-h5-new-hero">
        <img src="/icon.png" alt="Pulse" className="pulse-h5-new-hero-logo" draggable={false} />
        <h1 className="pulse-h5-new-hero-title">{greetingForNow(en, senderName)}</h1>
        <p className="pulse-h5-new-hero-sub">
          {en ? 'What should we work on?' : '接下来要一起处理什么？'}
        </p>
      </div>

      {pickerOpen ? (
        <div
          className="pulse-h5-ws-picker-pop"
          role="listbox"
          aria-label={en ? 'Select project' : '选择工作区'}
        >
          <button
            type="button"
            className={`pulse-h5-ws-picker-opt${selectedWs === GLOBAL_CHAT_STORE_ID ? ' is-selected' : ''}`}
            onClick={() => {
              setSelectedWs(GLOBAL_CHAT_STORE_ID);
              setPickerOpen(false);
            }}
          >
            <span>{globalLabel}</span>
            {selectedWs === GLOBAL_CHAT_STORE_ID ? <span>✓</span> : null}
          </button>
          {workspaces.map((ws) => (
            <button
              key={ws.id}
              type="button"
              className={`pulse-h5-ws-picker-opt${selectedWs === ws.id ? ' is-selected' : ''}`}
              onClick={() => {
                setSelectedWs(ws.id);
                setPickerOpen(false);
              }}
            >
              <span>{ws.name}</span>
              {selectedWs === ws.id ? <span>✓</span> : null}
            </button>
          ))}
        </div>
      ) : null}

      <div className="pulse-h5-new-context-row">
        <button
          type="button"
          className="pulse-h5-context-chip"
          data-h5-new-device
          onClick={onOpenDevices}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="3" y="4" width="18" height="12" rx="2" />
            <path d="M2 20h20" />
          </svg>
          <span className="pulse-h5-context-chip-label">{deviceLabel}</span>
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>

        <button
          type="button"
          className="pulse-h5-context-chip"
          data-h5-new-workspace
          aria-expanded={pickerOpen}
          onClick={() => setPickerOpen((prev) => !prev)}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          </svg>
          <span className="pulse-h5-context-chip-label">{currentWsLabel}</span>
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>

      <div className="pulse-h5-new-composer-wrap">
        <div className="pulse-h5-new-composer">
          <textarea
            ref={textareaRef}
            className="pulse-h5-new-textarea"
            data-h5-new-prompt
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={en ? 'Ask anything, or start a run' : '输入任何问题，或直接发起任务…'}
            rows={2}
          />
          <div className="pulse-h5-new-composer-bar">
            <button type="button" className="pulse-h5-inbox-canvas-chip" onClick={onOpenSettings}>
              {en ? 'Model & Settings' : '模型与设置'}
            </button>
            <button
              type="button"
              className="pulse-h5-new-send-btn"
              data-h5-new-submit
              disabled={submitting || !prompt.trim()}
              aria-label={en ? 'Start conversation' : '开始对话'}
              onClick={() => void handleSend()}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 19V5M5 12l7-7 7 7" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
