import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import '@xterm/xterm/css/xterm.css';
import { Portal } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import type { WorkerTerminalTarget } from '../../../../shared/workerTerminalEvents';
import { TerminalTopBar } from './TerminalTopBar';
import { TerminalAccessoryBar } from './TerminalAccessoryBar';
import { TerminalCopySheet } from './TerminalCopySheet';
import { focusTerminalWithoutScroll } from './mobileTerminalTheme';
import { canRestartMobileTarget } from './mobileTerminalRecovery';
import { useMobileTerminalSession } from './useMobileTerminalSession';
import './index.css';

export {
  shouldSendMobilePtyResize,
  type MobilePtyResizeDecisionInput,
} from './mobileTerminalInput';

interface MobileWorkerTerminalProps {
  target: WorkerTerminalTarget;
  embedded?: boolean;
  visible?: boolean;
  actionsHost?: HTMLElement | null;
  sessions?: readonly WorkerTerminalTarget[];
  onSelectSession?: (target: WorkerTerminalTarget) => void;
  onSessionExit?: (ptySessionId: string, exitCode: number) => void;
  onClose: () => void;
}

const FONT_SIZE_KEY = 'pulse_h5_terminal_font_size';
const MIN_FONT_SIZE = 11;
const MAX_FONT_SIZE = 18;
const DEFAULT_FONT_SIZE = 13;

function readInitialFontSize(): number {
  try {
    const raw = Number(window.localStorage.getItem(FONT_SIZE_KEY));
    if (Number.isFinite(raw) && raw >= MIN_FONT_SIZE && raw <= MAX_FONT_SIZE) return raw;
  } catch {
    // Ignore storage read errors in restricted webviews.
  }
  return DEFAULT_FONT_SIZE;
}

export const MobileWorkerTerminal = ({
  target,
  embedded = false,
  visible = true,
  actionsHost,
  sessions = [],
  onSelectSession,
  onSessionExit,
  onClose,
}: MobileWorkerTerminalProps) => {
  const { language } = useI18n();
  const zh = language === 'zh';
  const ctrlArmedRef = useRef(false);
  const keyboardOpenRef = useRef(false);

  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(
    () =>
      typeof document !== 'undefined' &&
      document.documentElement.dataset.pulseH5Keyboard === 'true',
  );
  const [fontSize, setFontSize] = useState<number>(readInitialFontSize);
  const [copySnapshot, setCopySnapshot] = useState<{ screen: string; recent: string } | null>(null);

  ctrlArmedRef.current = ctrlArmed;

  const useAttachMode = target.attachMode === 'attach' || Boolean(target.subscribe);
  const canRestart = canRestartMobileTarget(target, useAttachMode);

  // Hide underlying H5 chrome while full-screen mobile terminal is active.
  // Use layoutEffect so cleanup runs synchronously before browser Back observers.
  useLayoutEffect(() => {
    if (embedded) return;
    document.documentElement.dataset.pulseMobileTerminal = 'true';
    return () => {
      delete document.documentElement.dataset.pulseMobileTerminal;
    };
  }, [embedded]);

  // Follow mobileViewport.ts as the single SSOT for soft-keyboard open state.
  useEffect(() => {
    const syncKeyboard = () => {
      const open = document.documentElement.dataset.pulseH5Keyboard === 'true';
      keyboardOpenRef.current = open;
      setKeyboardOpen(open);
    };
    syncKeyboard();
    const observer = new MutationObserver(syncKeyboard);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-pulse-h5-keyboard'],
    });
    return () => observer.disconnect();
  }, []);

  const session = useMobileTerminalSession({
    target,
    useAttachMode,
    fontSize,
    visible,
    zh,
    ctrlArmedRef,
    setCtrlArmed,
    keyboardOpenRef,
    onSessionExit,
  });

  const sendRaw = useCallback(
    (data: string) => {
      window.canvasWorkspace?.pty?.write(target.ptySessionId, data);
    },
    [target.ptySessionId],
  );

  const handleFontSizeChange = useCallback((delta: number) => {
    setFontSize((prev) => {
      const next = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, prev + delta));
      try {
        window.localStorage.setItem(FONT_SIZE_KEY, String(next));
      } catch {
        // Ignore storage errors.
      }
      return next;
    });
  }, []);

  const handlePaste = useCallback(async (): Promise<boolean> => {
    try {
      const text = await navigator.clipboard?.readText?.();
      if (!text) return false;
      sendRaw(text);
      return true;
    } catch {
      return false;
    }
  }, [sendRaw]);

  const handleHistoryUp = useCallback(() => {
    session.touchScrollRef.current?.stopInertia();
    sendRaw('\x1b[A');
  }, [sendRaw, session.touchScrollRef]);

  const handleToggleKeyboard = useCallback(() => {
    const active = document.activeElement as HTMLElement | null;
    if (keyboardOpen || active?.classList.contains('xterm-helper-textarea')) {
      active?.blur();
      keyboardOpenRef.current = false;
      setKeyboardOpen(false);
    } else {
      focusTerminalWithoutScroll(session.termRef.current);
      keyboardOpenRef.current = true;
      setKeyboardOpen(true);
    }
  }, [keyboardOpen, session.termRef]);

  const handleRefocusTerminal = useCallback(() => {
    focusTerminalWithoutScroll(session.termRef.current);
  }, [session.termRef]);

  const handleOpenCopyMode = useCallback(() => {
    const snap = session.captureCopySnapshot();
    if (snap) setCopySnapshot(snap);
  }, [session]);

  const terminal = (
    <div
      className="pulse-h5-worker-term orca-term"
      role="region"
      aria-label={`Terminal ${target.title}`}
      data-h5-worker-terminal={target.ptySessionId}
    >
      <TerminalTopBar
        embedded={embedded}
        actionsHost={actionsHost}
        target={target}
        sessions={sessions}
        connState={session.connState}
        widthMode={session.widthMode}
        remoteCols={session.remoteCols}
        canToggleWidthMode={session.canToggleWidthMode}
        canRestart={canRestart}
        zh={zh}
        fontSize={fontSize}
        onClose={onClose}
        onSelectSession={onSelectSession}
        onFontSizeChange={handleFontSizeChange}
        onSendRaw={sendRaw}
        onScrollToBottom={session.scrollToBottom}
        onOpenCopyMode={handleOpenCopyMode}
        onToggleWidthMode={session.toggleWidthMode}
        onReconnect={session.reconnect}
        onRestart={session.restart}
        onStopProcess={session.stopProcess}
      />

      <div className="orca-term__body">
        <div
          ref={session.viewportRef}
          className="orca-term__viewport"
          data-width-mode={session.widthMode}
        >
          <div ref={session.containerRef} className="orca-term__canvas-host" />
        </div>
        {session.scrolledUp && (
          <button
            type="button"
            className="orca-term__scroll-bottom"
            onPointerDown={(e) => e.preventDefault()}
            onClick={session.scrollToBottom}
            aria-label={zh ? '回到底部' : 'Scroll to bottom'}
          >
            ↓ {zh ? '回到底部' : 'Bottom'}
          </button>
        )}
      </div>

      <TerminalAccessoryBar
        codexPrompt={embedded && useAttachMode && target.agentType === 'codex'}
        zh={zh}
        ctrlArmed={ctrlArmed}
        keyboardOpen={keyboardOpen}
        onToggleCtrl={() => setCtrlArmed((prev) => !prev)}
        onSendRaw={sendRaw}
        onPaste={handlePaste}
        onHistoryOrBottom={handleHistoryUp}
        onToggleKeyboard={handleToggleKeyboard}
        onRefocusTerminal={handleRefocusTerminal}
      />

      {copySnapshot && (
        <TerminalCopySheet
          zh={zh}
          screenText={copySnapshot.screen}
          recentText={copySnapshot.recent}
          onClose={() => setCopySnapshot(null)}
        />
      )}
    </div>
  );
  return embedded ? terminal : <Portal>{terminal}</Portal>;
};
