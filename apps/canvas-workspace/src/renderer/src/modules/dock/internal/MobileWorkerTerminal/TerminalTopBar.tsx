import { useEffect, useState } from 'react';
import { Button, Portal } from '../../../../components/ui';
import { isH5AgentTab } from '../../../../shared/canvasMotion';
import { AgentIcon } from '../../../coding-agent/icon';
import type { WorkerTerminalTarget } from '../../../../shared/workerTerminalEvents';

interface TerminalTopBarProps {
  target: WorkerTerminalTarget;
  embedded?: boolean;
  actionsHost?: HTMLElement | null;
  sessions: readonly WorkerTerminalTarget[];
  exited: boolean;
  zh: boolean;
  fontSize: number;
  onClose: () => void;
  onSelectSession?: (target: WorkerTerminalTarget) => void;
  onFontSizeChange: (delta: number) => void;
  onSendRaw: (data: string) => void;
  onScrollToBottom: () => void;
  onStopProcess: () => void;
}

function shortCwdName(cwd: string | undefined): string {
  if (!cwd) return '';
  const cleaned = cwd.replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

export const TerminalTopBar = ({
  target,
  embedded,
  actionsHost,
  sessions,
  exited,
  zh,
  fontSize,
  onClose,
  onSelectSession,
  onFontSizeChange,
  onSendRaw,
  onScrollToBottom,
  onStopProcess,
}: TerminalTopBarProps) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [armedStop, setArmedStop] = useState(false);

  useEffect(() => {
    if (!menuOpen) setArmedStop(false);
  }, [menuOpen]);

  useEffect(() => {
    setArmedStop(false);
  }, [target.ptySessionId]);

  const cwdLabel = shortCwdName(target.cwd);
  const subtitle = exited ? (zh ? '已退出' : 'Exited') : cwdLabel || target.agentType;
  const sessionCount = Math.max(1, sessions.length);

  const actions = (
    <>
      <div className="orca-term__popover-row orca-term__font-row">
        <span>{zh ? '字号' : 'Font size'}</span>
        <div className="orca-term__font-stepper">
          <button
            type="button"
            onClick={() => onFontSizeChange(-1)}
            aria-label="Decrease font size"
          >
            A-
          </button>
          <span>{fontSize}px</span>
          <button type="button" onClick={() => onFontSizeChange(1)} aria-label="Increase font size">
            A+
          </button>
        </div>
      </div>
      <button
        type="button"
        className="orca-term__popover-item"
        onClick={() => {
          onSendRaw('\x03');
          setMenuOpen(false);
        }}
      >
        <span>{zh ? '中断当前任务' : 'Interrupt'}</span>
        <kbd>Ctrl+C</kbd>
      </button>
      <button
        type="button"
        className="orca-term__popover-item"
        onClick={() => {
          onSendRaw('\x1b[Z');
          setMenuOpen(false);
        }}
      >
        <span>{zh ? '切换模式' : 'Cycle mode'}</span>
        <kbd>Shift+Tab</kbd>
      </button>
      <button
        type="button"
        className="orca-term__popover-item"
        onClick={() => {
          onScrollToBottom();
          setMenuOpen(false);
        }}
      >
        <span>{zh ? '滚动到底部' : 'Scroll to bottom'}</span>
      </button>
      {!embedded && !exited && (
        <button
          type="button"
          className="orca-term__popover-item is-danger"
          onClick={() => {
            if (isH5AgentTab() && !armedStop) {
              setArmedStop(true);
              return;
            }
            setArmedStop(false);
            onStopProcess();
            setMenuOpen(false);
          }}
        >
          <span>
            {armedStop
              ? zh
                ? '再次点击确认终止'
                : 'Tap again to stop'
              : zh
                ? '终止进程'
                : 'Stop process'}
          </span>
        </button>
      )}
    </>
  );

  if (embedded) {
    if (!actionsHost) return null;
    return (
      <Portal target={actionsHost}>
        <small>
          {zh ? '终端' : 'Terminal'} · {subtitle}
        </small>
        {actions}
        <Button variant="secondary" onClick={onClose}>
          {zh ? '断开终端视图' : 'Detach terminal'}
        </Button>
      </Portal>
    );
  }

  return (
    <header className="orca-term__topbar">
      <button
        type="button"
        className="orca-term__circle-btn"
        aria-label={zh ? '返回' : 'Back'}
        onClick={onClose}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M15 18l-6-6 6-6"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      <div className="orca-term__title-wrap" title={`${target.dispatchId} · ${target.title}`}>
        <div className="orca-term__title-row">
          <AgentIcon id={target.agentType} size={15} />
          <span className="orca-term__title">{target.title}</span>
        </div>
        <div className="orca-term__subtitle">
          {isH5AgentTab() ? `${subtitle} · ${target.dispatchId}` : subtitle}
        </div>
      </div>

      <div className="orca-term__top-actions">
        <button
          type="button"
          className={`orca-term__circle-btn${menuOpen ? ' is-active' : ''}`}
          aria-label={zh ? '更多操作' : 'More actions'}
          aria-expanded={menuOpen}
          onClick={() => {
            setSessionsOpen(false);
            setMenuOpen((prev) => !prev);
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="1.7" />
            <circle cx="12" cy="12" r="1.7" />
            <circle cx="19" cy="12" r="1.7" />
          </svg>
        </button>

        <button
          type="button"
          className={`orca-term__circle-btn orca-term__count-btn${sessionsOpen ? ' is-active' : ''}`}
          aria-label={zh ? `终端会话 (${sessionCount})` : `Terminal sessions (${sessionCount})`}
          aria-expanded={sessionsOpen}
          onClick={() => {
            setMenuOpen(false);
            setSessionsOpen((prev) => !prev);
          }}
        >
          <span className="orca-term__count-box">{sessionCount}</span>
        </button>
      </div>

      {menuOpen && (
        <>
          <div className="orca-term__popover-backdrop" onClick={() => setMenuOpen(false)} />
          <div className="orca-term__popover" role="menu">
            {actions}
          </div>
        </>
      )}

      {sessionsOpen && (
        <>
          <div className="orca-term__popover-backdrop" onClick={() => setSessionsOpen(false)} />
          <div className="orca-term__popover orca-term__sessions-popover" role="menu">
            <div className="orca-term__popover-header">
              {zh ? `终端会话 (${sessionCount})` : `Sessions (${sessionCount})`}
            </div>
            {(sessions.length > 0 ? sessions : [target]).map((item) => {
              const active = item.ptySessionId === target.ptySessionId;
              return (
                <button
                  key={item.ptySessionId}
                  type="button"
                  className={`orca-term__popover-item${active ? ' is-current' : ''}`}
                  onClick={() => {
                    setSessionsOpen(false);
                    if (!active) onSelectSession?.(item);
                  }}
                >
                  <span className="orca-term__session-item-label">
                    <AgentIcon id={item.agentType} size={14} />
                    <span>{item.title}</span>
                  </span>
                  {active && <span className="orca-term__session-dot" />}
                </button>
              );
            })}
          </div>
        </>
      )}
    </header>
  );
};
