import { formatWorkerSubmission } from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

interface TerminalAccessoryBarProps {
  zh: boolean;
  codexPrompt?: boolean;
  ctrlArmed: boolean;
  keyboardOpen: boolean;
  onToggleCtrl: () => void;
  onSendRaw: (data: string) => void;
  onPaste: () => Promise<boolean>;
  onHistoryOrBottom: () => void;
  onToggleKeyboard: () => void;
  onRefocusTerminal?: () => void;
}

const CTRL_COMBOS: ReadonlyArray<{ label: string; data: string }> = [
  { label: 'C', data: '\x03' },
  { label: 'D', data: '\x04' },
  { label: 'Z', data: '\x1a' },
  { label: 'L', data: '\x0c' },
  { label: 'A', data: '\x01' },
  { label: 'E', data: '\x05' },
  { label: 'O', data: '\x0f' },
];

const DPAD_KEYS: ReadonlyArray<{ label: string; data: string; aria: string }> = [
  { label: '←', data: '\x1b[D', aria: 'Left' },
  { label: '↑', data: '\x1b[A', aria: 'Up' },
  { label: '↓', data: '\x1b[B', aria: 'Down' },
  { label: '→', data: '\x1b[C', aria: 'Right' },
  { label: 'S-Tab', data: '\x1b[Z', aria: 'Shift+Tab' },
  { label: 'y', data: 'y\r', aria: 'Yes' },
  { label: 'n', data: 'n\r', aria: 'No' },
  { label: '↵', data: '\r', aria: 'Enter' },
];

export const TerminalAccessoryBar = ({
  zh,
  codexPrompt,
  ctrlArmed,
  keyboardOpen,
  onToggleCtrl,
  onSendRaw,
  onPaste,
  onHistoryOrBottom,
  onToggleKeyboard,
  onRefocusTerminal,
}: TerminalAccessoryBarProps) => {
  const [dpadOpen, setDpadOpen] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const composeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const submitEnterTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (submitEnterTimerRef.current !== null) {
        window.clearTimeout(submitEnterTimerRef.current);
        submitEnterTimerRef.current = null;
      }
    };
  }, []);

  const openComposeAndFocus = () => {
    flushSync(() => {
      setDpadOpen(false);
      setComposeOpen(true);
    });
    composeInputRef.current?.focus();
  };

  const submitDraft = () => {
    const text = draft;
    if (!text.trim()) {
      onSendRaw('\r');
      return;
    }
    if (codexPrompt) {
      onSendRaw(formatWorkerSubmission('codex', text));
    } else {
      onSendRaw(text);
      if (submitEnterTimerRef.current !== null) {
        window.clearTimeout(submitEnterTimerRef.current);
      }
      submitEnterTimerRef.current = window.setTimeout(() => {
        submitEnterTimerRef.current = null;
        onSendRaw('\r');
      }, 30);
    }
    setDraft('');
    flushSync(() => setComposeOpen(false));
    onRefocusTerminal?.();
  };

  const handlePasteClick = () => {
    if (typeof navigator.clipboard?.readText !== 'function') {
      openComposeAndFocus();
      return;
    }
    void onPaste().then((pasted) => {
      if (!pasted) openComposeAndFocus();
    });
  };

  return (
    <div className="orca-term__dock">
      {ctrlArmed && (
        <div className="orca-term__subbar" role="group" aria-label="Ctrl shortcuts">
          <span className="orca-term__subbar-tag">Ctrl +</span>
          {CTRL_COMBOS.map((combo) => (
            <button
              key={combo.label}
              type="button"
              className="orca-term__subbar-key"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => {
                onSendRaw(combo.data);
                onToggleCtrl();
              }}
            >
              {combo.label}
            </button>
          ))}
        </div>
      )}

      {dpadOpen && (
        <div className="orca-term__subbar" role="group" aria-label="Directional and action keys">
          {DPAD_KEYS.map((item) => (
            <button
              key={item.label}
              type="button"
              className="orca-term__subbar-key"
              aria-label={item.aria}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => onSendRaw(item.data)}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}

      {composeOpen && (
        <div className="orca-term__compose">
          <textarea
            ref={composeInputRef}
            className="orca-term__compose-input"
            rows={2}
            value={draft}
            placeholder={
              zh ? '输入中文或多行指令，发送至终端…' : 'Type a prompt or command to send…'
            }
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submitDraft();
              }
            }}
          />
          <button
            type="button"
            className="orca-term__compose-send"
            aria-label={zh ? '发送' : 'Send'}
            onPointerDown={(e) => e.preventDefault()}
            onClick={submitDraft}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M5 12h14M13 6l6 6-6 6"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      )}

      <div className="orca-term__pill" role="toolbar" aria-label="Terminal accessory bar">
        <button
          type="button"
          className={`orca-term__pill-btn orca-term__pill-text${ctrlArmed ? ' is-active' : ''}`}
          aria-pressed={ctrlArmed}
          onPointerDown={(e) => e.preventDefault()}
          onClick={onToggleCtrl}
        >
          Ctrl
        </button>

        <button
          type="button"
          className="orca-term__pill-btn orca-term__pill-text"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => onSendRaw('\x1b')}
        >
          Esc
        </button>

        <button
          type="button"
          className="orca-term__pill-btn orca-term__pill-text"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => onSendRaw('\t')}
        >
          Tab
        </button>

        <button
          type="button"
          className={`orca-term__pill-btn${dpadOpen ? ' is-active' : ''}`}
          aria-label={zh ? '方向键与快捷确认' : 'Arrow keys'}
          aria-pressed={dpadOpen}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => {
            setComposeOpen(false);
            setDpadOpen((prev) => !prev);
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M12 3l2.5 3h-5L12 3zM12 21l-2.5-3h5L12 21zM3 12l3-2.5v5L3 12zM21 12l-3 2.5v-5L21 12z"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
            <circle cx="12" cy="12" r="1.4" fill="currentColor" />
          </svg>
        </button>

        <button
          type="button"
          className={`orca-term__pill-btn${composeOpen ? ' is-active' : ''}`}
          aria-label={zh ? '中文 / 多行输入' : 'Compose input'}
          aria-pressed={composeOpen}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => {
            if (composeOpen) {
              setComposeOpen(false);
              onRefocusTerminal?.();
            } else {
              openComposeAndFocus();
            }
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M4 6h10M4 12h16M4 18h12"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
            <path
              d="M18 5v6m-3-3h6"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </svg>
        </button>

        <button
          type="button"
          className="orca-term__pill-btn"
          aria-label={zh ? '粘贴' : 'Paste'}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => void handlePasteClick()}
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect
              x="7"
              y="5"
              width="10"
              height="15"
              rx="2"
              stroke="currentColor"
              strokeWidth="1.7"
            />
            <path
              d="M9.5 5V4a1.5 1.5 0 011.5-1.5h2A1.5 1.5 0 0114.5 4v1"
              stroke="currentColor"
              strokeWidth="1.7"
            />
          </svg>
        </button>

        <button
          type="button"
          className="orca-term__pill-btn"
          aria-label={zh ? '回到底部 / 上一条命令' : 'Scroll to bottom or history'}
          onPointerDown={(e) => e.preventDefault()}
          onClick={onHistoryOrBottom}
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M3 12a9 9 0 103-6.7L3 8"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M3 3v5h5"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path d="M12 7v5l3 2" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          </svg>
        </button>

        <button
          type="button"
          className={`orca-term__pill-btn${keyboardOpen ? ' is-active' : ''}`}
          aria-label={zh ? '切换键盘' : 'Toggle keyboard'}
          aria-pressed={keyboardOpen}
          onPointerDown={(e) => e.preventDefault()}
          onClick={onToggleKeyboard}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect
              x="2.5"
              y="5.5"
              width="19"
              height="13"
              rx="2.5"
              stroke="currentColor"
              strokeWidth="1.6"
            />
            <path
              d="M6.5 9.5h1M10 9.5h1M13.5 9.5h1M17 9.5h1M6.5 12.5h1M10 12.5h1M13.5 12.5h1M17 12.5h1M8 15.5h8"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
    </div>
  );
};
