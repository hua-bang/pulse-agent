import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { PtyConnectionState } from '../../../../../../shared/api/workspace-api';
import { TERMINAL_OPTIONS } from '../../../../config/terminalTheme';
import { createDebouncedTerminalRefit } from '../../../coding-agent/terminal';
import type { WorkerTerminalTarget } from '../../../../shared/workerTerminalEvents';
import {
  extractTerminalText,
  installMobileTerminalInputBridge,
  installMobileTerminalTouchScroll,
  type MobileTouchScrollHandle,
} from './mobileTerminalInput';
import {
  DESKTOP_WIDTH_THRESHOLD_COLS,
  LEGACY_WORKER_COLS,
  LEGACY_WORKER_ROWS,
  MIN_TUI_SAFE_ROWS,
  XTERM_HORIZONTAL_PADDING_PX,
  XTERM_VERTICAL_PADDING_PX,
  createMobileTerminalStageController,
} from './mobileTerminalGeometry';
import { ORCA_DARK_THEME, getXtermCellMetrics, toControlChar } from './mobileTerminalTheme';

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
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const touchScrollRef = useRef<MobileTouchScrollHandle | null>(null);
  const leaseIdRef = useRef<string | undefined>(undefined);
  const lastSentPtySizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const widthModeRef = useRef<'fit' | 'desktop'>('fit');
  const userWidthOverrideRef = useRef<'fit' | 'desktop' | null>(null);
  const remoteSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const fullFitRowsRef = useRef<number>(MIN_TUI_SAFE_ROWS);
  const userPannedUpRef = useRef(false);
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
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
    remoteSizeRef.current = null;
    fullFitRowsRef.current = MIN_TUI_SAFE_ROWS;
    userPannedUpRef.current = false;
    initializedRef.current = false;
    leaseIdRef.current = undefined;
    lastSentPtySizeRef.current = null;
    const viewport = viewportRef.current;
    const container = containerRef.current;
    const api = window.canvasWorkspace?.pty;
    if (!viewport || !container || !api) return;
    delete viewport.dataset.hasScrollback;
    container.style.width = '100%';
    container.style.height = '100%';
    viewport.scrollTop = 0;
    viewport.scrollLeft = 0;

    let disposed = false;
    const minSafeRows =
      useAttachMode || target.agentType !== 'terminal' ? MIN_TUI_SAFE_ROWS : 12;

    const term = new Terminal({
      ...TERMINAL_OPTIONS,
      fontSize: fontSizeRef.current,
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

    const stage = createMobileTerminalStageController({
      viewport,
      container,
      term,
      fitAddon,
      minSafeRows,
      useAttachMode,
      getFontSize: () => fontSizeRef.current,
      isDisposed: () => disposed,
      isKeyboardOpen: () => keyboardOpenRef.current,
      isUserPannedUp: () => userPannedUpRef.current,
      getWidthMode: () => widthModeRef.current,
      setWidthMode: (mode) => {
        widthModeRef.current = mode;
        setWidthMode(mode);
      },
      getUserWidthOverride: () => userWidthOverrideRef.current,
      getRemoteSize: () => remoteSizeRef.current,
      setRemoteSize: (size) => {
        remoteSizeRef.current = size;
        setRemoteCols(size.cols);
      },
      getFullFitRows: () => fullFitRowsRef.current,
      setFullFitRows: (rows) => {
        fullFitRowsRef.current = rows;
      },
      getLastSentPtySize: () => lastSentPtySizeRef.current,
      setLastSentPtySize: (size) => {
        lastSentPtySizeRef.current = size;
      },
      onScrolledUpChange: (next) => {
        setScrolledUp((prev) => (prev === next ? prev : next));
      },
      onResizePty: (cols, rows) => {
        try {
          api.resize(target.ptySessionId, cols, rows);
        } catch {
          // Resize is best-effort while viewport transitions.
        }
      },
    });
    const {
      syncScrollIndicators,
      alignStageToCursor,
      syncPtySize,
      applyFit,
      handleRemoteGeometry,
    } = stage;

    const disposeInputBridge = installMobileTerminalInputBridge(term);
    const touchScroll = installMobileTerminalTouchScroll(viewport, term, () => {
      const stageMax = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      userPannedUpRef.current = stageMax - viewport.scrollTop > 4;
      syncScrollIndicators();
    });
    touchScrollRef.current = touchScroll;

    applyFit(false);
    const deferredFitFrame = window.requestAnimationFrame(() => applyFit(false));
    const deferredFitTimers = [80, 240].map((ms) => window.setTimeout(() => applyFit(false), ms));
    const debouncedRefit = createDebouncedTerminalRefit(() => applyFit(false));
    const observer = new ResizeObserver(() => {
      alignStageToCursor(true);
      debouncedRefit.schedule();
    });
    observer.observe(viewport);

    const scrollDisp =
      typeof term.onScroll === 'function' ? term.onScroll(syncScrollIndicators) : undefined;
    const writeDisp =
      typeof term.onWriteParsed === 'function'
        ? term.onWriteParsed(() => {
            syncScrollIndicators();
            alignStageToCursor(false);
          })
        : undefined;
    const bufferDisp =
      typeof term.buffer?.onBufferChange === 'function'
        ? term.buffer.onBufferChange(() => {
            syncScrollIndicators();
            alignStageToCursor(true);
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
    const removeRemoteResize = api.onRemoteResize?.(target.ptySessionId, ({ cols, rows }) => {
      handleRemoteGeometry(cols, rows);
    });
    let inputDisp: { dispose(): void } | undefined;
    let resizeDisp: { dispose(): void } | undefined;

    void (async () => {
      let sawFirstChunk = false;
      const onData = (data: string) => {
        if (disposed) return;
        if (!sawFirstChunk) {
          sawFirstChunk = true;
          // Backward compatibility with un-restarted pre-#1471 `vps-daemon` that does
          // not send an initial `resize` frame: adopt 120x32 before parsing TUI output.
          if (useAttachMode && !remoteSizeRef.current && target.agentType !== 'terminal') {
            handleRemoteGeometry(LEGACY_WORKER_COLS, LEGACY_WORKER_ROWS);
          }
        }
        term.write(data);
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
          lastSentPtySizeRef.current = { cols: term.cols, rows: term.rows };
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
          handleRemoteGeometry(res.cols, res.rows);
        }
        if (!api.onState) setConnState({ status: 'live', transport: 'ws' });
        removeData = api.onData(target.ptySessionId, onData);
        removeExit = api.onExit(target.ptySessionId, onExit);
      }
      initializedRef.current = true;
      inputDisp = term.onData((data) => {
        userPannedUpRef.current = false;
        alignStageToCursor(true);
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
      delete viewport.dataset.hasScrollback;
      container.style.width = '100%';
      container.style.height = '100%';
      viewport.scrollTop = 0;
      viewport.scrollLeft = 0;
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
  }, [target.agentType, target.cwd, target.ptySessionId, target.workspaceId, target.subscribe, useAttachMode, sessionNonce]);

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
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    if (widthModeRef.current === 'desktop' && remoteSizeRef.current && containerRef.current && viewportRef.current) {
      const { cols, rows } = remoteSizeRef.current;
      const metrics = getXtermCellMetrics(term, fontSize);
      containerRef.current.style.height = `${Math.max(viewportRef.current.clientHeight, Math.ceil(rows * metrics.height + XTERM_VERTICAL_PADDING_PX))}px`;
      containerRef.current.style.width = `${Math.max(viewportRef.current.clientWidth, Math.ceil(cols * metrics.width + XTERM_HORIZONTAL_PADDING_PX + 14))}px`;
    }
  }, [fontSize, target.ptySessionId]);

  const scrollToBottom = useCallback(() => {
    touchScrollRef.current?.stopInertia();
    userPannedUpRef.current = false;
    termRef.current?.scrollToBottom();
    const vp = viewportRef.current;
    if (vp) vp.scrollTop = Math.max(0, vp.scrollHeight - vp.clientHeight);
    setScrolledUp(false);
  }, []);

  const toggleWidthMode = useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    const vp = viewportRef.current;
    const host = containerRef.current;
    const api = window.canvasWorkspace?.pty;
    if (!term || !fit || !vp || !host) return;
    if (widthModeRef.current === 'desktop') {
      userWidthOverrideRef.current = 'fit';
      widthModeRef.current = 'fit';
      setWidthMode('fit');
      vp.scrollLeft = 0;
      host.style.width = '100%';
      host.style.height = '100%';
      const proposed = fit.proposeDimensions();
      if (proposed && proposed.cols >= 20) {
        const safeRows = Math.max(MIN_TUI_SAFE_ROWS, fullFitRowsRef.current, proposed.rows);
        const metrics = getXtermCellMetrics(term, fontSize);
        const targetH = Math.ceil(safeRows * metrics.height + XTERM_VERTICAL_PADDING_PX);
        host.style.height = targetH > vp.clientHeight + 2 ? `${targetH}px` : '100%';
        term.resize(proposed.cols, safeRows);
        lastSentPtySizeRef.current = { cols: proposed.cols, rows: safeRows };
        api?.resize(target.ptySessionId, proposed.cols, safeRows);
      }
    } else if (remoteSizeRef.current) {
      userWidthOverrideRef.current = 'desktop';
      widthModeRef.current = 'desktop';
      setWidthMode('desktop');
      const { cols, rows } = remoteSizeRef.current;
      const metrics = getXtermCellMetrics(term, fontSize);
      host.style.height = `${Math.max(vp.clientHeight, Math.ceil(rows * metrics.height + XTERM_VERTICAL_PADDING_PX))}px`;
      host.style.width = `${Math.max(vp.clientWidth, Math.ceil(cols * metrics.width + XTERM_HORIZONTAL_PADDING_PX + 14))}px`;
      term.resize(cols, rows);
    }
  }, [fontSize, target.ptySessionId]);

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
    viewportRef,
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
