import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { PtyConnectionState } from '../../../../../../shared/api/workspace-api';
import { TERMINAL_OPTIONS } from '../../../../config/terminalTheme';
import {
  createDebouncedTerminalRefit,
  fitTerminalIfSane,
} from '../../../coding-agent/terminal';
import type { WorkerTerminalTarget } from '../../../../shared/workerTerminalEvents';
import {
  extractTerminalText,
  installMobileTerminalInputBridge,
  installMobileTerminalTouchScroll,
  shouldSendMobilePtyResize,
  type MobileTouchScrollHandle,
} from './mobileTerminalInput';

const DESKTOP_WIDTH_THRESHOLD_COLS = 10;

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

function toControlChar(data: string): string | null {
  if (data.length !== 1) return null;
  const code = data.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  return null;
}

export function focusTerminalWithoutScroll(term: Terminal | null): void {
  if (!term) return;
  const textarea = term.textarea;
  if (textarea && typeof textarea.focus === 'function') {
    try {
      textarea.focus({ preventScroll: true });
      return;
    } catch {
      // Fall back to standard xterm focus.
    }
  }
  term.focus();
}

interface UseMobileTerminalSessionOptions {
  target: WorkerTerminalTarget;
  useAttachMode: boolean;
  fontSize: number;
  visible: boolean;
  zh: boolean;
  ctrlArmedRef: React.MutableRefObject<boolean>;
  setCtrlArmed: (armed: boolean) => void;
  keyboardOpenRef: React.MutableRefObject<boolean>;
  onSessionExit?: (ptySessionId: string, exitCode: number) => void;
}

export function useMobileTerminalSession({
  target,
  useAttachMode,
  fontSize,
  visible,
  zh,
  ctrlArmedRef,
  setCtrlArmed,
  keyboardOpenRef,
  onSessionExit,
}: UseMobileTerminalSessionOptions) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const touchScrollRef = useRef<MobileTouchScrollHandle | null>(null);
  const leaseIdRef = useRef<string | undefined>(undefined);
  const lastSentPtySizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const widthModeRef = useRef<'fit' | 'desktop'>('fit');
  const userWidthOverrideRef = useRef<'fit' | 'desktop' | null>(null);
  const remoteColsRef = useRef<number | undefined>(undefined);
  const initializedRef = useRef(false);
  const onSessionExitRef = useRef(onSessionExit);
  onSessionExitRef.current = onSessionExit;

  const [connState, setConnState] = useState<PtyConnectionState>({ status: 'connecting' });
  const [scrolledUp, setScrolledUp] = useState(false);
  const [widthMode, setWidthMode] = useState<'fit' | 'desktop'>('fit');
  const [remoteCols, setRemoteCols] = useState<number | undefined>(undefined);
  const [sessionNonce, setSessionNonce] = useState(0);

  widthModeRef.current = widthMode;

  useEffect(() => {
    setConnState({ status: 'connecting' });
    setScrolledUp(false);
    setWidthMode('fit');
    setRemoteCols(undefined);
    widthModeRef.current = 'fit';
    userWidthOverrideRef.current = null;
    remoteColsRef.current = undefined;
    initializedRef.current = false;
    leaseIdRef.current = undefined;
    lastSentPtySizeRef.current = null;
    const container = containerRef.current;
    const api = window.canvasWorkspace?.pty;
    if (!container || !api) return;
    delete container.dataset.hasScrollback;

    let disposed = false;
    const term = new Terminal({
      ...TERMINAL_OPTIONS,
      fontSize,
      lineHeight: 1.32,
      scrollback: 2000,
      allowTransparency: false,
      smoothScrollDuration: 0,
      theme: ORCA_DARK_THEME,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    termRef.current = term;
    fitRef.current = fitAddon;
    const disposeInputBridge = installMobileTerminalInputBridge(term);
    const touchScroll = installMobileTerminalTouchScroll(container, term);
    touchScrollRef.current = touchScroll;

    const syncScrollIndicators = () => {
      if (disposed) return;
      const buf = term.buffer?.active;
      const hasScrollback = Boolean(buf && buf.type !== 'alternate' && buf.baseY > 0);
      if (hasScrollback) {
        if (container.dataset.hasScrollback !== 'true') container.dataset.hasScrollback = 'true';
      } else if ('hasScrollback' in container.dataset) {
        delete container.dataset.hasScrollback;
      }
      const nextScrolledUp = Boolean(buf && buf.type !== 'alternate' && buf.viewportY < buf.baseY);
      setScrolledUp((prev) => (prev === nextScrolledUp ? prev : nextScrolledUp));
    };

    const syncPtySize = (cols: number, rows: number, force = false) => {
      if (disposed || widthModeRef.current === 'desktop') return;
      const isAlternateBuffer = term.buffer?.active?.type === 'alternate';
      if (
        !shouldSendMobilePtyResize({
          cols,
          rows,
          lastSent: lastSentPtySizeRef.current,
          isAlternateBuffer,
          keyboardOpen: keyboardOpenRef.current,
          force,
        })
      ) {
        return;
      }
      lastSentPtySizeRef.current = { cols, rows };
      try {
        api.resize(target.ptySessionId, cols, rows);
      } catch {
        // Resize is best-effort while viewport transitions.
      }
    };

    const applyDesktopWidth = (cols: number) => {
      if (disposed) return;
      const proposed = fitAddon.proposeDimensions();
      const rows = proposed?.rows && proposed.rows >= 4 ? proposed.rows : term.rows;
      if (term.cols !== cols || term.rows !== rows) {
        term.resize(cols, rows);
      }
      syncScrollIndicators();
    };

    const applyFit = (forceResize = false) => {
      if (disposed) return;
      if (widthModeRef.current === 'desktop' && remoteColsRef.current) {
        applyDesktopWidth(remoteColsRef.current);
        return;
      }
      const prevCols = term.cols;
      const prevRows = term.rows;
      if (!fitTerminalIfSane(term, fitAddon)) return;
      syncScrollIndicators();
      if (forceResize && term.cols === prevCols && term.rows === prevRows) {
        syncPtySize(term.cols, term.rows, true);
      }
    };

    const handleRemoteGeometry = (cols: number) => {
      if (disposed || !Number.isFinite(cols) || cols < 2) return;
      remoteColsRef.current = cols;
      setRemoteCols(cols);
      const localCols = fitAddon.proposeDimensions()?.cols ?? term.cols;
      if (
        cols > localCols + DESKTOP_WIDTH_THRESHOLD_COLS &&
        userWidthOverrideRef.current !== 'fit'
      ) {
        widthModeRef.current = 'desktop';
        setWidthMode('desktop');
        applyDesktopWidth(cols);
      }
    };

    applyFit(false);
    const deferredFitFrame = window.requestAnimationFrame(() => applyFit(false));
    const deferredFitTimers = [80, 240].map((ms) => window.setTimeout(() => applyFit(false), ms));
    const debouncedRefit = createDebouncedTerminalRefit(() => applyFit(false));
    const observer = new ResizeObserver(() => debouncedRefit.schedule());
    observer.observe(container);

    const scrollDisp =
      typeof term.onScroll === 'function' ? term.onScroll(syncScrollIndicators) : undefined;
    const writeDisp =
      typeof term.onWriteParsed === 'function' ? term.onWriteParsed(syncScrollIndicators) : undefined;
    const bufferDisp =
      typeof term.buffer?.onBufferChange === 'function'
        ? term.buffer.onBufferChange(() => {
            syncScrollIndicators();
            if (term.buffer?.active?.type === 'alternate') {
              syncPtySize(term.cols, term.rows, false);
            }
          })
        : undefined;

    let removeData: (() => void) | undefined;
    let removeExit: (() => void) | undefined;
    const removeState = api.onState?.(target.ptySessionId, (nextState) => {
      if (!disposed) setConnState(nextState);
    });
    const removeRemoteResize = api.onRemoteResize?.(target.ptySessionId, ({ cols }) => {
      handleRemoteGeometry(cols);
    });
    let inputDisp: { dispose(): void } | undefined;
    let resizeDisp: { dispose(): void } | undefined;

    void (async () => {
      const onData = (data: string) => {
        if (!disposed) term.write(data);
      };
      const onExit = (code: number) => {
        if (disposed) return;
        setConnState({
          status: 'exited',
          exitCode: code,
          reason: code < 0 ? 'not_found' : 'process',
        });
        onSessionExitRef.current?.(target.ptySessionId, code);
        term.writeln(
          code < 0
            ? `\r\n\x1b[2m[${zh ? '终端会话已结束或不可连接' : 'Terminal session is no longer running'}]\x1b[0m`
            : `\r\n\x1b[2m[Process exited with code ${code}]\x1b[0m`,
        );
      };
      if (useAttachMode) {
        const subscribeFn = target.subscribe ?? api.subscribe;
        if (subscribeFn) {
          removeData = subscribeFn(target.ptySessionId, onData, onExit);
          if (!api.onState) setConnState({ status: 'live', transport: 'ws' });
        } else {
          setConnState({
            status: 'error',
            message: zh ? '终端连接不可用' : 'Terminal subscription unavailable',
            retryable: false,
          });
          return;
        }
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
          setConnState({
            status: 'error',
            message: res.error ?? (zh ? '无法连接终端' : 'Failed to attach terminal'),
            retryable: true,
          });
          return;
        }
        leaseIdRef.current = res.leaseId;
        if (res.reused && typeof res.cols === 'number') {
          handleRemoteGeometry(res.cols);
        }
        if (!api.onState) setConnState({ status: 'live', transport: 'ws' });
        removeData = api.onData(target.ptySessionId, onData);
        removeExit = api.onExit(target.ptySessionId, onExit);
      }
      initializedRef.current = true;
      inputDisp = term.onData((data) => {
        if (ctrlArmedRef.current) {
          ctrlArmedRef.current = false;
          setCtrlArmed(false);
          const ctrlChar = toControlChar(data);
          if (ctrlChar) {
            api.write(target.ptySessionId, ctrlChar);
            return;
          }
        }
        api.write(target.ptySessionId, data);
      });
      resizeDisp = term.onResize(({ cols, rows }) => {
        syncScrollIndicators();
        syncPtySize(cols, rows, false);
      });
      if (widthModeRef.current !== 'desktop') {
        applyFit(!useAttachMode);
      }
    })();

    return () => {
      disposed = true;
      window.cancelAnimationFrame(deferredFitFrame);
      for (const timer of deferredFitTimers) window.clearTimeout(timer);
      delete container.dataset.hasScrollback;
      termRef.current = null;
      fitRef.current = null;
      touchScrollRef.current = null;
      lastSentPtySizeRef.current = null;
      debouncedRefit.cancel();
      observer.disconnect();
      scrollDisp?.dispose();
      writeDisp?.dispose();
      bufferDisp?.dispose();
      disposeInputBridge();
      touchScroll.dispose();
      removeData?.();
      removeExit?.();
      removeState?.();
      removeRemoteResize?.();
      inputDisp?.dispose();
      resizeDisp?.dispose();
      const leaseId = leaseIdRef.current;
      leaseIdRef.current = undefined;
      if (!useAttachMode) api.kill(target.ptySessionId, leaseId ?? 'h5-detach');
      term.dispose();
    };
  }, [target.cwd, target.ptySessionId, target.workspaceId, target.subscribe, useAttachMode, sessionNonce]);

  useEffect(() => {
    if (!visible) {
      touchScrollRef.current?.stopInertia();
      return;
    }
    const term = termRef.current;
    if (term && typeof term.refresh === 'function') {
      try {
        term.refresh(0, Math.max(0, term.rows - 1));
      } catch {
        // Ignore refresh errors during mount/dispose races.
      }
    }
  }, [visible]);

  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    if (widthModeRef.current === 'fit' && fit) fitTerminalIfSane(term, fit);
  }, [fontSize, target.ptySessionId]);

  const scrollToBottom = useCallback(() => {
    touchScrollRef.current?.stopInertia();
    termRef.current?.scrollToBottom();
    setScrolledUp(false);
  }, []);

  const toggleWidthMode = useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    const api = window.canvasWorkspace?.pty;
    if (!term || !fit) return;
    if (widthModeRef.current === 'desktop') {
      userWidthOverrideRef.current = 'fit';
      widthModeRef.current = 'fit';
      setWidthMode('fit');
      if (containerRef.current) containerRef.current.scrollLeft = 0;
      if (fitTerminalIfSane(term, fit)) {
        lastSentPtySizeRef.current = { cols: term.cols, rows: term.rows };
        api?.resize(target.ptySessionId, term.cols, term.rows);
      }
    } else if (remoteColsRef.current) {
      userWidthOverrideRef.current = 'desktop';
      widthModeRef.current = 'desktop';
      setWidthMode('desktop');
      const rows = fit.proposeDimensions()?.rows ?? term.rows;
      term.resize(remoteColsRef.current, Math.max(4, rows));
    }
  }, [target.ptySessionId]);

  const captureCopySnapshot = useCallback(() => {
    const term = termRef.current;
    if (!term) return null;
    return {
      screen: extractTerminalText(term, 'screen'),
      recent: extractTerminalText(term, 'recent'),
    };
  }, []);

  const stopProcess = useCallback(() => {
    window.canvasWorkspace?.pty?.kill(target.ptySessionId);
    setConnState({ status: 'exited', exitCode: 0, reason: 'stopped' });
    onSessionExitRef.current?.(target.ptySessionId, 0);
  }, [target.ptySessionId]);

  const reconnect = useCallback(() => {
    if (!initializedRef.current) {
      setSessionNonce((n) => n + 1);
      return;
    }
    window.canvasWorkspace?.pty?.reconnect?.(target.ptySessionId);
  }, [target.ptySessionId]);

  const restart = useCallback(() => {
    setSessionNonce((n) => n + 1);
  }, []);

  const canToggleWidthMode = Boolean(
    remoteCols &&
      (widthMode === 'desktop' ||
        remoteCols > (termRef.current?.cols ?? 40) + DESKTOP_WIDTH_THRESHOLD_COLS),
  );

  return {
    containerRef,
    termRef,
    touchScrollRef,
    connState,
    scrolledUp,
    widthMode,
    remoteCols,
    canToggleWidthMode,
    scrollToBottom,
    toggleWidthMode,
    captureCopySnapshot,
    stopProcess,
    reconnect,
    restart,
  };
}
