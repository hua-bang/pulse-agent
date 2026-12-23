import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { Portal } from '../../../../components/ui';
import { TERMINAL_OPTIONS } from '../../../../config/terminalTheme';
import {
  createDebouncedTerminalRefit,
  fitTerminalIfSane,
  scheduleTerminalFit,
} from '../../../coding-agent/terminal';
import { useI18n } from '../../../../i18n';
import type { WorkerTerminalTarget } from '../../../../shared/workerTerminalEvents';
import { TerminalTopBar } from './TerminalTopBar';
import { TerminalAccessoryBar } from './TerminalAccessoryBar';
import { installMobileTerminalInputBridge } from './mobileTerminalInput';
import './index.css';

interface MobileWorkerTerminalProps {
  target: WorkerTerminalTarget;
  embedded?: boolean;
  actionsHost?: HTMLElement | null;
  sessions?: readonly WorkerTerminalTarget[];
  onSelectSession?: (target: WorkerTerminalTarget) => void;
  onClose: () => void;
}

const FONT_SIZE_KEY = 'pulse_h5_terminal_font_size';
const MIN_FONT_SIZE = 11;
const MAX_FONT_SIZE = 18;
const DEFAULT_FONT_SIZE = 13;

const ORCA_DARK_THEME = {
  background: '#191c22',
  foreground: '#e6e9ef',
  cursor: '#ffffff',
  cursorAccent: '#191c22',
  selectionBackground: 'rgba(91, 147, 255, 0.34)',
  black: '#1f232b',
  red: '#f7768e',
  green: '#9ece6a',
  yellow: '#e0af68',
  blue: '#7aa2f7',
  magenta: '#bb9af7',
  cyan: '#7dcfff',
  white: '#c0caf5',
  brightBlack: '#666e80',
  brightRed: '#ff8ea3',
  brightGreen: '#b3e084',
  brightYellow: '#f0c47e',
  brightBlue: '#93b6ff',
  brightMagenta: '#ccaef9',
  brightCyan: '#99dcff',
  brightWhite: '#f4f6fa',
};

function readInitialFontSize(): number {
  try {
    const raw = Number(window.localStorage.getItem(FONT_SIZE_KEY));
    if (Number.isFinite(raw) && raw >= MIN_FONT_SIZE && raw <= MAX_FONT_SIZE) return raw;
  } catch {
    // Ignore storage read errors in restricted webviews.
  }
  return DEFAULT_FONT_SIZE;
}

function toControlChar(data: string): string | null {
  if (data.length !== 1) return null;
  const code = data.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) {
    return String.fromCharCode(code - 64);
  }
  return null;
}

export const MobileWorkerTerminal = ({
  target,
  embedded = false,
  actionsHost,
  sessions = [],
  onSelectSession,
  onClose,
}: MobileWorkerTerminalProps) => {
  const { language } = useI18n();
  const zh = language === 'zh';
  const rootRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const leaseIdRef = useRef<string | undefined>(undefined);
  const ctrlArmedRef = useRef(false);

  const [exited, setExited] = useState(false);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [fontSize, setFontSize] = useState<number>(readInitialFontSize);

  ctrlArmedRef.current = ctrlArmed;

  // Hide underlying H5 chrome while full-screen mobile terminal is active.
  useEffect(() => {
    if (embedded) return;
    document.documentElement.dataset.pulseMobileTerminal = 'true';
    return () => {
      delete document.documentElement.dataset.pulseMobileTerminal;
    };
  }, [embedded]);

  // Sync visualViewport height/offset so soft keyboard pushes the floating pill up cleanly
  // without forcing terminal scrollToBottom() or spamming PTY resizes mid-transition.
  useEffect(() => {
    const root = rootRef.current;
    const vv = window.visualViewport;
    if (!root || !vv) return;

    let lastTop = '';
    let lastHeight = '';

    const syncViewport = () => {
      if (!embedded) {
        const nextTop = `${Math.max(0, Math.round(vv.offsetTop))}px`;
        const nextHeight = `${Math.round(vv.height)}px`;
        if (nextTop !== lastTop) {
          lastTop = nextTop;
          root.style.top = nextTop;
        }
        if (nextHeight !== lastHeight) {
          lastHeight = nextHeight;
          root.style.height = nextHeight;
        }
      }
      setKeyboardOpen(window.innerHeight - vv.height > 120);
    };

    syncViewport();
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    return () => {
      vv.removeEventListener('resize', syncViewport);
      vv.removeEventListener('scroll', syncViewport);
    };
  }, [embedded]);

  useEffect(() => {
    setExited(false);
    const container = containerRef.current;
    const api = window.canvasWorkspace?.pty;
    if (!container || !api) return;

    let disposed = false;
    const term = new Terminal({
      ...TERMINAL_OPTIONS,
      fontSize,
      lineHeight: 1.32,
      theme: ORCA_DARK_THEME,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    termRef.current = term;
    fitRef.current = fitAddon;
    const disposeInputBridge = installMobileTerminalInputBridge(term);

    const applyFit = (forceResize = false) => {
      if (disposed) return;
      const prevCols = term.cols;
      const prevRows = term.rows;
      if (!fitTerminalIfSane(term, fitAddon)) return;
      if (forceResize && term.cols === prevCols && term.rows === prevRows) {
        try {
          api.resize(target.ptySessionId, term.cols, term.rows);
        } catch {
          // Resize is best-effort while viewport transitions.
        }
      }
    };

    scheduleTerminalFit(fitAddon, term);
    const debouncedRefit = createDebouncedTerminalRefit(() => applyFit(false));
    const observer = new ResizeObserver(() => debouncedRefit.schedule());
    observer.observe(container);

    let removeData: (() => void) | undefined;
    let removeExit: (() => void) | undefined;
    let inputDisp: { dispose(): void } | undefined;
    let resizeDisp: { dispose(): void } | undefined;

    void (async () => {
      const onData = (data: string) => {
        if (!disposed) term.write(data);
      };
      const onExit = (code: number) => {
        if (disposed) return;
        setExited(true);
        term.writeln(
          code < 0
            ? `\r\n\x1b[2m[${zh ? '终端会话已结束或不可连接' : 'Terminal session is no longer running'}]\x1b[0m`
            : `\r\n\x1b[2m[Process exited with code ${code}]\x1b[0m`,
        );
      };
      if (target.subscribe) {
        removeData = target.subscribe(target.ptySessionId, onData, onExit);
      } else {
        const res = await api.spawn(
          target.ptySessionId,
          term.cols,
          term.rows,
          target.cwd,
          target.workspaceId,
        );
        if (disposed) {
          if (res.ok && res.leaseId) api.kill(target.ptySessionId, res.leaseId);
          return;
        }
        if (!res.ok) {
          term.writeln(`\x1b[31mFailed to attach terminal: ${res.error ?? 'unknown error'}\x1b[0m`);
          setExited(true);
          return;
        }
        leaseIdRef.current = res.leaseId;
        removeData = api.onData(target.ptySessionId, onData);
        removeExit = api.onExit(target.ptySessionId, onExit);
      }
      inputDisp = term.onData((data) => {
        if (ctrlArmedRef.current) {
          const ctrlChar = toControlChar(data);
          setCtrlArmed(false);
          if (ctrlChar) {
            api.write(target.ptySessionId, ctrlChar);
            return;
          }
        }
        api.write(target.ptySessionId, data);
      });
      resizeDisp = term.onResize(({ cols, rows }) => {
        api.resize(target.ptySessionId, cols, rows);
      });
      applyFit(true);
    })();

    return () => {
      disposed = true;
      termRef.current = null;
      fitRef.current = null;
      debouncedRefit.cancel();
      observer.disconnect();
      disposeInputBridge();
      removeData?.();
      removeExit?.();
      inputDisp?.dispose();
      resizeDisp?.dispose();
      // Pass leaseId so closing the H5 overlay only detaches and keeps the daemon PTY alive.
      if (!target.subscribe) api.kill(target.ptySessionId, leaseIdRef.current ?? 'h5-detach');
      term.dispose();
    };
  }, [target.cwd, target.ptySessionId, target.workspaceId, target.subscribe]);

  // Apply font size changes live without re-spawning the PTY.
  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    if (fit && fitTerminalIfSane(term, fit)) {
      window.canvasWorkspace?.pty?.resize(target.ptySessionId, term.cols, term.rows);
    }
  }, [fontSize, target.ptySessionId]);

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

  const handleScrollToBottom = useCallback(() => {
    termRef.current?.scrollToBottom();
  }, []);

  const handleHistoryOrBottom = useCallback(() => {
    const term = termRef.current;
    if (term) {
      const buf = term.buffer.active;
      if (buf.viewportY < buf.baseY) {
        term.scrollToBottom();
        return;
      }
    }
    sendRaw('\x1b[A');
  }, [sendRaw]);

  const handleToggleKeyboard = useCallback(() => {
    const active = document.activeElement as HTMLElement | null;
    if (keyboardOpen || active?.classList.contains('xterm-helper-textarea')) {
      active?.blur();
      setKeyboardOpen(false);
    } else {
      termRef.current?.focus();
      setKeyboardOpen(true);
    }
  }, [keyboardOpen]);

  const stopProcess = useCallback(() => {
    window.canvasWorkspace?.pty?.kill(target.ptySessionId);
    setExited(true);
  }, [target.ptySessionId]);

  const terminal = (
    <div
      ref={rootRef}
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
        exited={exited}
        zh={zh}
        fontSize={fontSize}
        onClose={onClose}
        onSelectSession={onSelectSession}
        onFontSizeChange={handleFontSizeChange}
        onSendRaw={sendRaw}
        onScrollToBottom={handleScrollToBottom}
        onStopProcess={stopProcess}
      />

      <div ref={containerRef} className="orca-term__viewport" />

      <TerminalAccessoryBar
        codexPrompt={embedded && Boolean(target.subscribe) && target.agentType === 'codex'}
        zh={zh}
        ctrlArmed={ctrlArmed}
        keyboardOpen={keyboardOpen}
        onToggleCtrl={() => setCtrlArmed((prev) => !prev)}
        onSendRaw={sendRaw}
        onPaste={handlePaste}
        onHistoryOrBottom={handleHistoryOrBottom}
        onToggleKeyboard={handleToggleKeyboard}
      />
    </div>
  );
  return embedded ? terminal : <Portal>{terminal}</Portal>;
};
