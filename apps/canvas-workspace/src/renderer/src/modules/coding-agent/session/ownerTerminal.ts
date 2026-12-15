import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { getAgentCommand } from '../../../config/agentRegistry';
import { TERMINAL_OPTIONS, TerminalThemeAddon } from '../../../config/terminalTheme';
import { randomUuid } from '../../../utils/randomUuid';
import type { AgentNodeData, AgySessionsApi, CanvasWorkspaceApi, CodexSessionsApi } from '../../../types';
import {
  SCROLLBACK_SAVE_INTERVAL,
  claimTerminalSessionOwner,
  createPtySpawnLifecycle,
  createTerminalSnapshotPersister,
  finalizeTerminalSnapshotBeforeDispose,
  readTerminalSnapshot,
  scheduleTerminalFit,
  writeTerminalOutput,
} from '../components/AgentNodeBody/utils/terminal';
import { resolvePiSessionBinding } from './piSession';
import {
  makeAgyCaptureToken,
  prepareAgySessionCapture,
  startAgySessionCapture,
  type AgySessionCaptureHandle,
} from './agySessionCapture';
import {
  codexBindingComment,
  makeCodexBindingMarker,
  readCodexSessionBaseline,
  startCodexSessionCapture,
} from './codexSessionCapture';
import { formatCodingAgentLaunchError, planCodingAgentLaunchCommand } from './sessionLifecycle';

export interface OwnerTerminalRequest {
  nodeId: string;
  sessionId: string;
  agentType: string;
  cwd: string;
  inlinePromptOverride?: string;
  resume: boolean;
  rootFolder?: string;
  workspaceId?: string;
  /** True when attaching to an already-running remote/peer PTY: never kill on unmount. */
  attachOnly?: boolean;
}

export interface OwnerTerminalState {
  get: () => AgentNodeData;
  update: (
    mutate: (current: AgentNodeData) => AgentNodeData,
    options?: { history?: boolean },
  ) => AgentNodeData;
}

interface OwnerTerminalAdapters {
  pty: CanvasWorkspaceApi['pty'] | undefined;
  codexSessions?: CodexSessionsApi;
  agySessions?: AgySessionsApi;
}

interface OwnerTerminalEvents {
  onLoadingChange: (loading: boolean) => void;
  onExit: () => void;
  onKeyEvent: (event: KeyboardEvent) => boolean;
}

export interface OwnerTerminalMount {
  term: Terminal;
  fitAddon: FitAddon;
  dispose: () => void;
}

interface MountOwnerTerminalOptions {
  container: HTMLElement;
  request: OwnerTerminalRequest;
  state: OwnerTerminalState;
  adapters: OwnerTerminalAdapters;
  events: OwnerTerminalEvents;
}

/** Main's in-memory output for a session, or undefined when main has none. */
export const readLiveAgentOutput = async (sessionId: string): Promise<string | undefined> => {
  const read = window.canvasWorkspace?.pty?.getScrollback;
  if (!read) return undefined;
  const result = await read(sessionId);
  return result.ok ? result.text : undefined;
};

export const mountReadonlyTerminal = ({
  container,
  scrollback,
  readLiveOutput,
}: {
  container: HTMLElement;
  scrollback?: string;
  /** Main's in-memory output; agent output is no longer saved on the node. */
  readLiveOutput?: () => Promise<string | undefined>;
}): OwnerTerminalMount => {
  const term = new Terminal(TERMINAL_OPTIONS);
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(new TerminalThemeAddon());
  container.replaceChildren();
  term.open(container);
  let disposed = false;
  const show = (text?: string) => {
    term.writeln(`\x1b[2m--- ${text ? 'agent output' : 'no saved agent output'} ---\x1b[0m`);
    if (text) {
      term.write(text.split('\n').join('\r\n'));
      term.writeln('');
    }
    scheduleTerminalFit(fitAddon, term, container);
  };
  if (readLiveOutput) {
    void readLiveOutput().catch(() => undefined).then((live) => {
      if (!disposed) show(live || scrollback);
    });
  } else {
    show(scrollback);
  }
  return {
    term,
    fitAddon,
    dispose: () => {
      disposed = true;
      term.dispose();
    },
  };
};

export const mountOwnerTerminal = ({
  container,
  request,
  state,
  adapters,
  events,
}: MountOwnerTerminalOptions): OwnerTerminalMount => {
  const term = new Terminal(TERMINAL_OPTIONS);
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(new TerminalThemeAddon());
  container.replaceChildren();
  term.open(container);
  term.attachCustomKeyEventHandler(events.onKeyEvent);
  scheduleTerminalFit(fitAddon, term, container);
  events.onLoadingChange(true);

  const api = adapters.pty;
  if (!api) {
    term.writeln('\x1b[31mError: pty API not available (preload missing)\x1b[0m');
    events.onLoadingChange(false);
    return { term, fitAddon, dispose: () => term.dispose() };
  }

  const sessionOwner = claimTerminalSessionOwner(request.sessionId);
  const spawnLifecycle = createPtySpawnLifecycle(sessionOwner);
  const supportsCliSessionId = request.agentType === 'claude-code' || request.agentType === 'agy';
  const existingCliSessionId = supportsCliSessionId
    ? state.get().cliSessionId
    : undefined;
  const cliSessionId = request.agentType === 'claude-code'
    ? existingCliSessionId || randomUuid()
    : existingCliSessionId;
  const canResumeCliSession = !!existingCliSessionId;
  if (!request.attachOnly && request.agentType === 'claude-code' && cliSessionId && state.get().cliSessionId !== cliSessionId) {
    state.update((value) => ({ ...value, cliSessionId }));
  }
  const shouldCaptureAgy = !request.attachOnly && request.agentType === 'agy' && !request.resume;
  const agyCaptureToken = shouldCaptureAgy
    ? state.get().agySessionToken || makeAgyCaptureToken()
    : undefined;
  const piSession = resolvePiSessionBinding(request.agentType, state.get().piSessionKey);
  if (!request.attachOnly && piSession.key && state.get().piSessionKey !== piSession.key) {
    state.update((value) => ({ ...value, piSessionKey: piSession.key }));
  }
  let killSession = sessionOwner.finishFinalization;
  let codexCaptureCancel: (() => void) | null = null;
  let agyCapture: AgySessionCaptureHandle | null = null;
  let saveTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let prompted = false;
  let promptFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let commandStartTimer: ReturnType<typeof setTimeout> | null = null;
  let quiescenceTimer: ReturnType<typeof setTimeout> | null = null;
  let loadingDismissed = false;
  let bannerStarted = false;
  let writeCommandTime = 0;
  let removePromptData: (() => void) | null = null;
  let removeData: (() => void) | null = null;
  let removeExit: (() => void) | null = null;
  const ECHO_WINDOW_MS = 300;
  const QUIESCENCE_MS = 500;
  const FAILSAFE_MS = 15_000;

  let reusedSession = false;

  // Output is handed to main's in-memory capture, never saved on the canvas:
  // the CLI resumes its own conversation, and saving the text made every
  // output burst commit the whole canvas. Only a changed CWD is persisted.
  const snapshotPersister = createTerminalSnapshotPersister({
    initialSnapshot: { scrollback: '', cwd: state.get().cwd ?? '' },
    readSnapshot: () => readTerminalSnapshot(
      term,
      () => api.getCwd(request.sessionId),
      state.get().cwd ?? '',
    ),
    persist: (snapshot) => sessionOwner.persistIfCurrent(snapshot, ({ scrollback, cwd }) => {
      api.publishSnapshot?.(request.sessionId, scrollback);
      if (!request.attachOnly && cwd && cwd !== state.get().cwd) {
        state.update((current) => ({ ...current, cwd }), { history: false });
      }
    }),
  });

  const dismissLoading = () => {
    if (loadingDismissed) return;
    loadingDismissed = true;
    if (quiescenceTimer) clearTimeout(quiescenceTimer);
    quiescenceTimer = null;
    events.onLoadingChange(false);
  };
  const markTeamWarmupReady = () => {
    const current = state.get();
    if (!current.agentTeamId || !current.agentTeamWarmup || current.agentTeamWarmupReady) return;
    state.update((value) => ({ ...value, agentTeamWarmupReady: true }));
  };
  const scheduleQuiescence = () => {
    if (loadingDismissed) return;
    if (quiescenceTimer) clearTimeout(quiescenceTimer);
    quiescenceTimer = setTimeout(() => {
      quiescenceTimer = null;
      markTeamWarmupReady();
      dismissLoading();
    }, QUIESCENCE_MS);
  };
  const loadingTimeout = setTimeout(dismissLoading, FAILSAFE_MS);

  const writeCommand = async () => {
    if (spawnLifecycle.isCancelled()) return;
    const command = getAgentCommand(request.agentType);
    if (!command) {
      writeTerminalOutput(term, `\x1b[33mUnknown agent type: ${request.agentType}\x1b[0m`, snapshotPersister, true);
      dismissLoading();
      return;
    }
    const shouldCaptureCodex = request.agentType === 'codex' && !request.resume;
    const [codexBaselineIds, agyPrepared] = await Promise.all([
      shouldCaptureCodex ? readCodexSessionBaseline(adapters.codexSessions) : Promise.resolve(null),
      shouldCaptureAgy
        ? prepareAgySessionCapture(adapters.agySessions, {
            cwd: spawnCwd,
            workspaceId: request.workspaceId,
          })
        : Promise.resolve(null),
    ]);
    if (spawnLifecycle.isCancelled()) return;
    writeCommandTime = Date.now();

    const launchData = state.get();
    const effectivePrompt = request.inlinePromptOverride || launchData.inlinePrompt;
    const codexBindingMarker = shouldCaptureCodex
      ? launchData.codexSessionMarker || makeCodexBindingMarker(request.nodeId)
      : undefined;
    const commandPlan = planCodingAgentLaunchCommand({
      agentType: request.agentType,
      command,
      resume: request.resume && (!supportsCliSessionId || canResumeCliSession),
      cliSessionId,
      codexSessionId: launchData.codexSessionId,
      piFlags: piSession.flags(request.resume),
      prompt: effectivePrompt,
      promptFile: launchData.promptFile,
      codexBindingPrompt: codexBindingMarker ? codexBindingComment(codexBindingMarker) : '',
      dangerousMode: launchData.dangerousMode,
      agentArgs: launchData.agentArgs,
      teamManaged: !!launchData.agentTeamId,
    });
    if ('error' in commandPlan) {
      const message = formatCodingAgentLaunchError(commandPlan.error, request.agentType);
      writeTerminalOutput(term, `\x1b[33m${message}\x1b[0m`, snapshotPersister, true);
      dismissLoading();
      return;
    }
    api.write(request.sessionId, commandPlan.commandLine);

    if (shouldCaptureCodex && adapters.codexSessions) {
      codexCaptureCancel?.();
      codexCaptureCancel = startCodexSessionCapture({
        api: adapters.codexSessions,
        baselineIds: codexBaselineIds,
        launchStartedAt: writeCommandTime,
        marker: codexBindingMarker,
        cwd: request.cwd || request.rootFolder || undefined,
        onCaptured: (codexSessionId) => {
          const latest = state.get();
          if (latest.agentType !== 'codex' || latest.sessionId !== request.sessionId) return;
          state.update((value) => ({ ...value, codexSessionId, codexSessionMarker: undefined }));
        },
      });
    }

    if (shouldCaptureAgy && adapters.agySessions) {
      agyCapture?.cancel();
      agyCapture = startAgySessionCapture({
        api: adapters.agySessions,
        token: agyCaptureToken,
        hookInstalled: agyPrepared?.hookInstalled ?? false,
        baseline: agyPrepared?.baseline ?? null,
        launchStartedAt: writeCommandTime,
        cwd: spawnCwd,
        workspaceId: request.workspaceId,
        onCaptured: (capturedSessionId) => {
          const latest = state.get();
          if (latest.agentType !== 'agy' || latest.sessionId !== request.sessionId) return;
          state.update((value) => ({
            ...value,
            cliSessionId: capturedSessionId,
            agySessionToken: undefined,
          }));
        },
      });
    }

    if (effectivePrompt || launchData.promptFile || codexBindingMarker) {
      state.update((value) => ({
        ...value,
        inlinePrompt: '',
        promptFile: '',
        lastInitPrompt: effectivePrompt || value.lastInitPrompt || '',
        codexSessionMarker: codexBindingMarker ?? value.codexSessionMarker,
      }));
    }
  };

  const attachPermanentListener = () => {
    removeData = api.onData(request.sessionId, (data) => {
      writeTerminalOutput(term, data, snapshotPersister);
      if (loadingDismissed || writeCommandTime === 0) return;
      const since = Date.now() - writeCommandTime;
      if (!bannerStarted) {
        if (since <= ECHO_WINDOW_MS) return;
        bannerStarted = true;
      }
      scheduleQuiescence();
    });
  };
  let spawnResolved = false;
  let sawDataBeforeSpawn = false;

  const startInitialCommand = () => {
    if (prompted || reusedSession || spawnLifecycle.isCancelled()) return;
    prompted = true;
    if (promptFallbackTimer) clearTimeout(promptFallbackTimer);
    promptFallbackTimer = null;
    attachPermanentListener();
    removePromptData?.();
    removePromptData = null;
    commandStartTimer = setTimeout(() => {
      commandStartTimer = null;
      void writeCommand();
    }, 100);
  };

  removePromptData = api.onData(request.sessionId, (data) => {
    writeTerminalOutput(term, data, snapshotPersister);
    if (!spawnResolved) {
      sawDataBeforeSpawn = true;
      return;
    }
    if (!reusedSession) startInitialCommand();
  });
  removeExit = api.onExit(request.sessionId, (code) => {
    writeTerminalOutput(term, `\r\n\x1b[2m[Agent exited with code ${code}]\x1b[0m`, snapshotPersister, true);
    dismissLoading();
    void agyCapture?.checkOnce();
    if (!request.attachOnly) {
      state.update((current) => ({ ...current, status: 'done' }));
    }
    events.onExit();
  });

  const cleanupSpawnResources = () => {
    spawnLifecycle.cancel(() => {
      if (!prompted) removePromptData?.();
      if (promptFallbackTimer) clearTimeout(promptFallbackTimer);
      if (commandStartTimer) clearTimeout(commandStartTimer);
      removeData?.();
      removeExit?.();
      codexCaptureCancel?.();
      codexCaptureCancel = null;
      agyCapture?.cancel();
      agyCapture = null;
      clearTimeout(loadingTimeout);
      dismissLoading();
    });
  };

  const spawnCwd = request.cwd || request.rootFolder || undefined;
  void api.spawn(
    request.sessionId,
    term.cols,
    term.rows,
    spawnCwd,
    request.workspaceId,
    {
      PULSE_CANVAS_WORKSPACE_ID: request.workspaceId,
      PULSE_CANVAS_NODE_ID: request.nodeId,
      PULSE_CANVAS_TEAM_ID: state.get().agentTeamId,
      PULSE_CANVAS_TEAM_AGENT_ID: state.get().agentTeamAgentId,
      PULSE_CANVAS_TEAM_ROLE: state.get().agentTeamRole,
      PULSE_CANVAS_AGY_CAPTURE_TOKEN: agyCaptureToken,
    },
  ).then((result) => {
    if (spawnLifecycle.reclaimIfCancelled(result, (leaseId) => {
      // Passing leaseId detaches remote streams without killing the daemon PTY.
      api.kill(request.sessionId, leaseId);
    })) return;
    if (!result.ok) {
      cleanupSpawnResources();
      sessionOwner.finishFinalization();
      writeTerminalOutput(term, `\x1b[31mFailed to spawn shell: ${result.error}\x1b[0m`, snapshotPersister, true);
      if (!request.attachOnly) {
        state.update((current) => ({ ...current, status: 'error' }));
      }
      return;
    }
    spawnResolved = true;
    reusedSession = Boolean(result.reused);
    killSession = () => {
      try {
        // Passing leaseId detaches remote streams without killing the daemon PTY,
        // preventing Peer Mac SSE leaks and blank remounts when attachOnly is true.
        api.kill(request.sessionId, result.leaseId);
      } finally {
        sessionOwner.finishFinalization();
      }
    };
    if (reusedSession) {
      prompted = true;
      attachPermanentListener();
      removePromptData?.();
      removePromptData = null;
      dismissLoading();
    } else if (sawDataBeforeSpawn) {
      startInitialCommand();
    } else {
      promptFallbackTimer = setTimeout(startInitialCommand, 500);
    }
    let hasUserInput = false;
    term.onData((data) => {
      hasUserInput = true;
      api.write(request.sessionId, data);
    });
    term.onResize(({ cols, rows }) => {
      if ((!request.attachOnly && !reusedSession) || hasUserInput) {
        api.resize(request.sessionId, cols, rows);
      }
    });
    if (!request.attachOnly || !reusedSession) {
      state.update((current) => ({
        ...current,
        agentType: request.agentType,
        cwd: spawnCwd ?? '',
        status: 'running',
        sessionId: request.sessionId,
        // Output saved by earlier versions would read as current; drop it.
        scrollback: undefined,
        cliSessionId: request.agentType === 'claude-code'
          || (request.agentType === 'agy' && (request.resume || reusedSession))
          ? current.cliSessionId
          : undefined,
        agySessionToken: shouldCaptureAgy
          ? (reusedSession ? current.agySessionToken : agyCaptureToken)
          : undefined,
        codexSessionId: request.agentType === 'codex' && request.resume
          ? current.codexSessionId
          : undefined,
      }));
    }
    saveTimer = setInterval(
      () => void snapshotPersister.flush().catch(() => undefined),
      SCROLLBACK_SAVE_INTERVAL,
    );
  });

  return {
    term,
    fitAddon,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (saveTimer) clearInterval(saveTimer);
      cleanupSpawnResources();
      finalizeTerminalSnapshotBeforeDispose(term, snapshotPersister, () => {
        killSession();
        term.dispose();
      });
      container.replaceChildren();
    },
  };
};
