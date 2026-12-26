import { useCallback, useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { TERMINAL_OPTIONS, TerminalThemeAddon } from '../../../../../../config/terminalTheme';
import { handleTerminalShortcut } from '../../../../../../shortcuts/terminalShortcuts';
import type { CanvasNode, TerminalNodeData } from '../../../../../../types';
import {
  appendTerminalOutputTail,
  hasLikelyReturnedToShellPrompt,
  isCodingAgentCommand,
} from '../../../../../../utils/codingAgentCommand';
import {
  buildNodeMentionInsertion,
  buildSessionMentionInsertion,
  type MentionSessionRef,
} from '../../../../../../utils/nodeMention';
import { flushWorkspace, registerBeforeQuit } from '../../../../document/beforeQuit';
import {
  SCROLLBACK_SAVE_INTERVAL,
  claimTerminalSessionOwner,
  createDebouncedTerminalRefit,
  createPtySpawnLifecycle,
  createTerminalKeyArbiter,
  createTerminalSnapshotPersister,
  finalizeTerminalSnapshotBeforeDispose,
  fitTerminalWithCanvasScale,
  readTerminalSnapshot,
  serializeBuffer,
  syncTerminalFontSizeToCanvas,
  writeTerminalOutput,
} from '../../../../../coding-agent/terminal';

/**
 * Running output goes to main (in memory) on every save tick. The canvas copy,
 * the only one that survives a restart, is written at most this often, plus on
 * exit, unmount, and window unload: saving it every tick committed the whole
 * canvas and moved its revision under concurrent `pulse-canvas` writes.
 */
const CANVAS_SAVE_INTERVAL = 60_000;

interface Options {
  node: CanvasNode;
  rootFolder?: string;
  workspaceId?: string;
  onUpdate: (
    id: string,
    patch: Partial<CanvasNode>,
    options?: { history?: boolean },
  ) => void;
  readOnly: boolean;
  /** Starts a fresh shell after the process exits. Enter calls it too. */
  onRestart?: () => void;
}

export function useTerminalNodeRuntime({
  node,
  rootFolder,
  workspaceId,
  onUpdate,
  readOnly,
  onRestart,
}: Options) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const exitedRef = useRef(false);
  const onRestartRef = useRef(onRestart);
  onRestartRef.current = onRestart;
  const [mentionHintVisible, setMentionHintVisible] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const arbitrateTerminalKey = useRef(createTerminalKeyArbiter({
    getTerminal: () => termRef.current,
    getContainer: () => containerRef.current,
  })).current;
  const fitRef = useRef<FitAddon | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const killSessionRef = useRef<(() => void) | null>(null);
  const spawnedRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const snapshotPersisterRef = useRef<ReturnType<typeof createTerminalSnapshotPersister> | null>(null);
  // The shell's CWD as of the last publish tick; unload saves use it because
  // the canvas copy only refreshes on the once-a-minute save.
  const liveCwdRef = useRef<string | null>(null);
  const codingAgentActiveRef = useRef(false);
  const commandInputRef = useRef('');
  const terminalOutputTailRef = useRef('');
  const data = node.data as TerminalNodeData;
  const sessionId = data.sessionId || node.id;
  const nodeIdRef = useRef(node.id);
  nodeIdRef.current = node.id;
  const dataRef = useRef(data);
  dataRef.current = data;
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const initialScrollback = useRef(data.scrollback ?? '');
  const initialCwd = useRef(data.cwd ?? '');
  const initialCommand = useRef(data.initialCommand ?? '');

  const dismissMentionHint = useCallback(() => {
    setMentionHintVisible(false);
  }, []);

  const finishCodingAgentHint = useCallback(() => {
    codingAgentActiveRef.current = false;
    terminalOutputTailRef.current = '';
    setMentionHintVisible(false);
  }, []);

  const startCodingAgentHint = useCallback(() => {
    if (readOnly || codingAgentActiveRef.current) return;
    codingAgentActiveRef.current = true;
    terminalOutputTailRef.current = '';
    setMentionHintVisible(true);
  }, [readOnly]);

  const captureTerminalOutput = useCallback((output: string) => {
    if (!codingAgentActiveRef.current) return;
    terminalOutputTailRef.current = appendTerminalOutputTail(
      terminalOutputTailRef.current,
      output,
    );
    if (hasLikelyReturnedToShellPrompt(terminalOutputTailRef.current)) {
      finishCodingAgentHint();
    }
  }, [finishCodingAgentHint]);

  const captureTerminalInput = useCallback((input: string) => {
    for (const character of input) {
      if (character === '\r' || character === '\n') {
        const command = commandInputRef.current;
        commandInputRef.current = '';
        if (isCodingAgentCommand(command)) startCodingAgentHint();
      } else if (character === '\x7f' || character === '\b') {
        commandInputRef.current = commandInputRef.current.slice(0, -1);
      } else if (character === '\x15') {
        commandInputRef.current = '';
      } else if (character >= ' ') {
        commandInputRef.current += character;
      }
    }
  }, [startCodingAgentHint]);

  const initTerminal = useCallback(async () => {
    const container = containerRef.current;
    if (!container || termRef.current || spawnedRef.current) return;
    spawnedRef.current = true;
    const term = new Terminal(TERMINAL_OPTIONS);
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(new TerminalThemeAddon());
    term.open(container);
    termRef.current = term;
    fitRef.current = fitAddon;
    syncTerminalFontSizeToCanvas(term, container);

    if (readOnly) {
      if (initialScrollback.current) {
        term.write(initialScrollback.current.split('\n').join('\r\n'));
      } else {
        term.writeln('\x1b[2m--- no saved terminal output ---\x1b[0m');
      }
      requestAnimationFrame(() => {
        fitTerminalWithCanvasScale(term, fitAddon, containerRef.current);
        try { term.scrollToBottom(); } catch { /* ignore */ }
      });
      return;
    }

    if (initialScrollback.current) {
      const lastLines = initialScrollback.current
        .split('\n')
        .slice(-10)
        .join('\r\n');
      term.writeln('\x1b[2m--- session restored ---\x1b[0m');
      term.write(`${lastLines}\r\n`);
      term.writeln('\x1b[2m--- new session ---\x1b[0m\r\n');
    }

    term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      if (exitedRef.current && event.key === 'Enter' && onRestartRef.current) {
        if (event.type === 'keydown') onRestartRef.current();
        return false;
      }
      if (handleTerminalShortcut(event, {
        'terminal.mentionPicker': () => setPickerOpen(true),
      })) return false;
      return arbitrateTerminalKey(event);
    });

    requestAnimationFrame(() => {
      fitTerminalWithCanvasScale(term, fitAddon, containerRef.current);
      try { term.scrollToBottom(); } catch { /* ignore */ }
    });

    const api = window.canvasWorkspace?.pty;
    const sessionOwner = claimTerminalSessionOwner(sessionId);
    const spawnLifecycle = createPtySpawnLifecycle(sessionOwner);
    cleanupRef.current = spawnLifecycle.cancel;
    killSessionRef.current = sessionOwner.finishFinalization;
    const snapshotPersister = createTerminalSnapshotPersister({
      initialSnapshot: {
        scrollback: dataRef.current.scrollback ?? '',
        cwd: dataRef.current.cwd ?? '',
      },
      readSnapshot: () => api
        ? readTerminalSnapshot(term, () => api.getCwd(sessionId), dataRef.current.cwd ?? '')
        : Promise.resolve({
            scrollback: serializeBuffer(term),
            cwd: dataRef.current.cwd ?? '',
          }),
      persist: (snapshot) => sessionOwner.persistIfCurrent(snapshot, ({ scrollback, cwd }) => {
        onUpdateRef.current(nodeIdRef.current, {
          data: { sessionId: dataRef.current.sessionId, scrollback, cwd },
        }, { history: false });
      }),
    });
    snapshotPersisterRef.current = snapshotPersister;
    let publishPending = false;
    const outputMarker = {
      ...snapshotPersister,
      markDirty: () => {
        snapshotPersister.markDirty();
        publishPending = true;
      },
    };

    if (!api) {
      writeTerminalOutput(
        term,
        '\x1b[31mError: pty API not available (preload missing)\x1b[0m',
        outputMarker,
        true,
      );
      return;
    }

    const spawnCwd = initialCwd.current || rootFolder || undefined;
    const result = await api.spawn(
      sessionId,
      term.cols,
      term.rows,
      spawnCwd,
      workspaceIdRef.current,
    );
    if (spawnLifecycle.reclaimIfCancelled(result, (leaseId) => api.kill(sessionId, leaseId))) {
      return;
    }
    if (!result.ok) {
      writeTerminalOutput(
        term,
        `\x1b[31mFailed to spawn shell: ${result.error}\x1b[0m`,
        outputMarker,
        true,
      );
      return;
    }

    const reusedSession = Boolean(result.reused);
    const removeExit = api.onExit(sessionId, (code: number) => {
      exitedRef.current = true;
      setExitCode(code);
      writeTerminalOutput(
        term,
        `\r\n\x1b[2m[Process exited with code ${code}]\x1b[0m`,
        outputMarker,
        true,
      );
      // Queued behind the exit line, so the saved copy includes it.
      term.write('', () => {
        api.publishSnapshot?.(sessionId, serializeBuffer(term));
        void snapshotPersister.flush().catch(() => undefined);
      });
    });
    let removeData: (() => void) | null = null;
    let removePrompt: (() => void) | null = null;
    const command = initialCommand.current;

    if (command && !reusedSession) {
      let prompted = false;
      const promptRemove = api.onData(sessionId, (output: string) => {
        writeTerminalOutput(term, output, outputMarker);
        if (prompted) return;
        prompted = true;
        promptRemove();
        removePrompt = null;
        removeData = api.onData(sessionId, (nextOutput: string) => {
          writeTerminalOutput(term, nextOutput, outputMarker);
          captureTerminalOutput(nextOutput);
        });
        setTimeout(() => {
          api.write(sessionId, `${command}\n`);
          if (isCodingAgentCommand(command)) startCodingAgentHint();
        }, 100);
        initialCommand.current = '';
      });
      removePrompt = promptRemove;
    } else {
      removeData = api.onData(sessionId, (output: string) => {
        writeTerminalOutput(term, output, outputMarker);
        captureTerminalOutput(output);
      });
    }

    let hasUserInput = false;
    let geometryStale = Boolean(
      reusedSession && (result.cols !== term.cols || result.rows !== term.rows),
    );
    const removeRemoteResize = api.onRemoteResize?.(sessionId, ({ cols, rows }) => {
      if (cols !== term.cols || rows !== term.rows) geometryStale = true;
    });
    term.onData((input: string) => {
      hasUserInput = true;
      if (geometryStale) {
        geometryStale = false;
        api.resize(sessionId, term.cols, term.rows);
      }
      api.write(sessionId, input);
      captureTerminalInput(input);
    });
    term.onResize(({ cols, rows }) => {
      if (!reusedSession || hasUserInput) {
        geometryStale = false;
        api.resize(sessionId, cols, rows);
      }
    });
    let lastCanvasSave = Date.now();
    saveTimerRef.current = setInterval(() => {
      if (publishPending) {
        publishPending = false;
        api.publishSnapshot?.(sessionId, serializeBuffer(term));
        void api.getCwd(sessionId).then((cwdRes) => {
          if (cwdRes.ok && cwdRes.cwd) liveCwdRef.current = cwdRes.cwd;
        }, () => undefined);
      }
      if (Date.now() - lastCanvasSave < CANVAS_SAVE_INTERVAL) return;
      lastCanvasSave = Date.now();
      void snapshotPersister.flush().catch(() => undefined);
    }, SCROLLBACK_SAVE_INTERVAL);
    cleanupRef.current = () => {
      spawnLifecycle.cancel(() => {
        removePrompt?.();
        removeData?.();
        removeExit();
        removeRemoteResize?.();
      });
    };
    killSessionRef.current = () => {
      try {
        api.kill(sessionId, result.leaseId);
      } finally {
        sessionOwner.finishFinalization();
      }
    };
  }, [
    arbitrateTerminalKey,
    captureTerminalInput,
    captureTerminalOutput,
    readOnly,
    rootFolder,
    sessionId,
    startCodingAgentHint,
  ]);

  useEffect(() => {
    void initTerminal();
    return () => {
      if (saveTimerRef.current) clearInterval(saveTimerRef.current);
      const persister = snapshotPersisterRef.current;
      const term = termRef.current;
      const killSession = killSessionRef.current;
      cleanupRef.current?.();
      if (!readOnly && persister && term) {
        finalizeTerminalSnapshotBeforeDispose(term, persister, () => {
          // Main keeps this text after the node goes away; give it the last lines.
          window.canvasWorkspace?.pty?.publishSnapshot?.(sessionId, serializeBuffer(term));
          killSession?.();
          term.dispose();
        });
      } else {
        killSession?.();
        term?.dispose();
      }
      termRef.current = null;
      fitRef.current = null;
      spawnedRef.current = false;
      cleanupRef.current = null;
      killSessionRef.current = null;
      snapshotPersisterRef.current = null;
    };
    // The terminal session is intentionally bound to its first mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (readOnly) return;
    // Closing a window: beforeunload listeners run in registration order, so
    // the canvas's own flush may already have run; flush this workspace here.
    // Quitting: main asks for a final save before it closes storage.
    const writeLatestOutput = () => {
      const term = termRef.current;
      if (!term || !snapshotPersisterRef.current) return false;
      const scrollback = serializeBuffer(term);
      const cwd = liveCwdRef.current || dataRef.current.cwd || '';
      if (scrollback === (dataRef.current.scrollback ?? '') && cwd === (dataRef.current.cwd ?? '')) return false;
      onUpdateRef.current(nodeIdRef.current, {
        data: { sessionId: dataRef.current.sessionId, scrollback, cwd },
      }, { history: false });
      return true;
    };
    const saveLatestOutput = () => (
      writeLatestOutput() ? flushWorkspace(workspaceIdRef.current) : undefined
    );
    const saveBeforeUnload = () => { void saveLatestOutput(); };
    const unregisterBeforeQuit = registerBeforeQuit(saveLatestOutput);
    window.addEventListener('beforeunload', saveBeforeUnload);
    return () => {
      unregisterBeforeQuit();
      window.removeEventListener('beforeunload', saveBeforeUnload);
    };
  }, [readOnly]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const refit = createDebouncedTerminalRefit(() => {
      if (!termRef.current || !fitRef.current) return;
      fitTerminalWithCanvasScale(termRef.current, fitRef.current, containerRef.current);
    });
    const observer = new ResizeObserver(refit.schedule);
    observer.observe(container);
    return () => {
      observer.disconnect();
      refit.cancel();
    };
  }, []);

  const handleMentionSelect = useCallback((selected: CanvasNode) => {
    if (readOnly) return;
    setPickerOpen(false);
    const api = window.canvasWorkspace?.pty;
    if (api) void api.write(sessionId, buildNodeMentionInsertion(selected));
    termRef.current?.focus();
  }, [readOnly, sessionId]);

  const handleSessionMentionSelect = useCallback((selected: MentionSessionRef) => {
    if (readOnly) return;
    setPickerOpen(false);
    const api = window.canvasWorkspace?.pty;
    if (api) void api.write(sessionId, buildSessionMentionInsertion(selected));
    termRef.current?.focus();
  }, [readOnly, sessionId]);

  const handleMentionClose = useCallback(() => {
    setPickerOpen(false);
    termRef.current?.focus();
  }, []);

  return {
    containerRef,
    exitCode,
    pickerOpen,
    mentionHintVisible,
    dismissMentionHint,
    handleMentionSelect,
    handleSessionMentionSelect,
    handleMentionClose,
  };
}
