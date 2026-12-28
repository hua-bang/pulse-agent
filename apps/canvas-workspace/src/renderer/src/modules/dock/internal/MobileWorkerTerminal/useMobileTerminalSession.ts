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
  MIN_TUI_SAFE_ROWS,
  createMobileTerminalStageController,
} from './mobileTerminalGeometry';
import { ORCA_DARK_THEME, toControlChar } from './mobileTerminalTheme';
import {
  canAutoResumeMobileTarget,
  connectMobilePtySession,
  type MobileRecoveryMode,
} from './mobileTerminalRecovery';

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
  const stageRef = useRef<ReturnType<typeof createMobileTerminalStageController> | null>(null);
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
  const targetRef = useRef(target);
  targetRef.current = target;
  const recoveryModeRef = useRef<{ sessionId: string; mode: MobileRecoveryMode }>({
    sessionId: target.ptySessionId,
    mode: 'none',
  });
  if (recoveryModeRef.current.sessionId !== target.ptySessionId) {
    recoveryModeRef.current = { sessionId: target.ptySessionId, mode: 'none' };
  }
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
    const recoveryMode =
      recoveryModeRef.current.sessionId === target.ptySessionId
        ? recoveryModeRef.current.mode
        : 'none';
    const effectiveAttachMode = useAttachMode && recoveryMode === 'none';
    const minSafeRows =
      effectiveAttachMode || target.agentType !== 'terminal' ? MIN_TUI_SAFE_ROWS : 12;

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
      useAttachMode: effectiveAttachMode,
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
      setUserWidthOverride: (mode) => {
        userWidthOverrideRef.current = mode;
      },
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
    stageRef.current = stage;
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

    const removeState = api.onState?.(target.ptySessionId, (nextState) => {
      if (disposed) return;
      if (
        effectiveAttachMode &&
        nextState.status === 'exited' &&
        nextState.reason === 'not_found' &&
        canAutoResumeMobileTarget(targetRef.current)
      ) {
        return;
      }
      setConnState(nextState);
    });
    const removeRemoteResize = api.onRemoteResize?.(target.ptySessionId, ({ cols, rows }) => {
      handleRemoteGeometry(cols, rows);
    });
    let inputDisp: { dispose(): void } | undefined;
    let resizeDisp: { dispose(): void } | undefined;

    const disconnectPty = connectMobilePtySession({
      api,
      term,
      target,
      getLatestTarget: () => targetRef.current,
      effectiveAttachMode,
      recoveryMode,
      zh,
      isDisposed: () => disposed,
      hasRemoteSize: () => remoteSizeRef.current !== null,
      handleRemoteGeometry,
      setConnState,
      setLastSentPtySize: (size) => {
        lastSentPtySizeRef.current = size;
      },
      setLeaseId: (leaseId) => {
        leaseIdRef.current = leaseId;
      },
      onSessionExit: (id, code) => onSessionExitRef.current?.(id, code),
      onAutoResumeRequested: () => {
        recoveryModeRef.current = { sessionId: target.ptySessionId, mode: 'resume' };
        setSessionNonce((n) => n + 1);
      },
      onConnected: () => {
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
          applyFit(!effectiveAttachMode);
        }
      },
    });

    return () => {
      disposed = true;
      disconnectPty();
      window.cancelAnimationFrame(deferredFitFrame);
      for (const timer of deferredFitTimers) window.clearTimeout(timer);
      delete viewport.dataset.hasScrollback;
      container.style.width = '100%';
      container.style.height = '100%';
      viewport.scrollTop = 0;
      viewport.scrollLeft = 0;
      termRef.current = null;
      fitRef.current = null;
      stageRef.current = null;
      touchScrollRef.current = null;
      lastSentPtySizeRef.current = null;
      debouncedRefit.cancel();
      observer.disconnect();
      scrollDisp?.dispose();
      writeDisp?.dispose();
      bufferDisp?.dispose();
      disposeInputBridge();
      touchScroll.dispose();
      removeState?.();
      removeRemoteResize?.();
      inputDisp?.dispose();
      resizeDisp?.dispose();
      const leaseId = leaseIdRef.current;
      leaseIdRef.current = undefined;
      if (!effectiveAttachMode) api.kill(target.ptySessionId, leaseId ?? 'h5-detach');
      term.dispose();
    };
  }, [
    target.agentType,
    target.cwd,
    target.ptySessionId,
    target.workspaceId,
    target.subscribe,
    useAttachMode,
    sessionNonce,
  ]);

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
    fontSizeRef.current = fontSize;
    term.options.fontSize = fontSize;
    stageRef.current?.applyFit(false);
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
    stageRef.current?.toggleWidthMode();
  }, []);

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
    if (useAttachMode) {
      recoveryModeRef.current = {
        sessionId: target.ptySessionId,
        mode: canAutoResumeMobileTarget(targetRef.current) ? 'resume' : 'restart',
      };
    }
    setSessionNonce((n) => n + 1);
  }, [target.ptySessionId, useAttachMode]);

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
