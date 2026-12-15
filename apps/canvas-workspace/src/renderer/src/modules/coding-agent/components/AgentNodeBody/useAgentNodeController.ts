import { useCallback, useEffect, useRef, useState } from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import type { AgentNodeData, CanvasNode } from '../../../../types';
import { handleTerminalShortcut } from '../../../../shortcuts/terminalShortcuts';
import { randomUuid } from '../../../../utils/randomUuid';
import {
  buildCodingAgentLaunchData,
  buildCodingAgentRestartData,
  getCodingAgentResumeBinding,
  resolveInitialCodingAgentView,
  shouldAutoResumeCodingAgentSession,
} from '../../session/sessionLifecycle';
import { mountMirrorTerminal } from '../../session/mirrorTerminal';
import { mountOwnerTerminal, mountReadonlyTerminal, readLiveAgentOutput } from '../../session/ownerTerminal';
import {
  mintCodingAgentSessionId,
  normalizeAgentType,
  resolveAgentNodeData,
  resolveAutoResumeSession,
  useAgentSessionActivation,
  type AgentSessionActivationIntent,
} from '../../session/useAgentSessionActivation';
import { useExternalSessionRecovery } from '../../session/useAgySessionRecovery';
import { createTerminalKeyArbiter } from './utils/terminalFocus';
import { findMissingAgentCommand } from './utils/agentCommandCheck';
import { useAgentPromptDraft } from './useAgentPromptDraft';
import type { AgentNodeBodyProps, ViewMode } from './types';
import {
  createDebouncedTerminalRefit,
  fitTerminalIfSane,
  loadRecentCwds,
  pushRecentCwd,
  syncTerminalFontSizeToCanvas,
} from './utils/terminal';

export const useAgentNodeController = ({
  node,
  getAllNodes,
  rootFolder,
  workspaceId,
  onUpdate,
  readOnly = false,
  terminalMode = 'owner',
  forceTeamWarmup = false,
}: AgentNodeBodyProps & { isRemoteVps?: boolean }) => {
  const data = resolveAgentNodeData(node.data as AgentNodeData, forceTeamWarmup);
  const isMirrorTerminal = terminalMode === 'mirror';
  const isTeamManagedAgent = !!data.agentTeamId;
  const defaultCwd = data.cwd || (isTeamManagedAgent ? rootFolder || '' : '');
  const shouldResumeOnMount = !isMirrorTerminal && !isTeamManagedAgent
    && shouldAutoResumeCodingAgentSession(data);
  const [selectedAgent, setSelectedAgent] = useState(normalizeAgentType(data.agentType));
  const [cwdInput, setCwdInput] = useState(defaultCwd);
  const [promptInput, setPromptInput] = useState(data.inlinePrompt || data.draftPrompt || data.lastInitPrompt || '');
  const [dangerousMode, setDangerousMode] = useState(data.dangerousMode ?? true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [recentCwds, setRecentCwds] = useState<string[]>(loadRecentCwds);
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    resolveInitialCodingAgentView(data, { isMirrorTerminal, shouldResumeOnMount, isTeamManagedAgent }),
  );
  const [rebindSeq, setRebindSeq] = useState(0);
  const [fromRestart, setFromRestart] = useState(false);
  const [loading, setLoading] = useState(false);
  const [launchErrorCommand, setLaunchErrorCommand] = useState<string | null>(null);

  const pendingAgentRef = useRef(normalizeAgentType(data.agentType));
  const pendingCwdRef = useRef(data.cwd || '');
  const pendingPromptRef = useRef(data.inlinePrompt || '');
  const pendingResumeRef = useRef(shouldResumeOnMount);
  const pendingAttachOnlyRef = useRef(false);
  const needsAutoMintRef = useRef(shouldResumeOnMount);
  const mountedSessionIdRef = useRef<string | undefined>(undefined);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  // Double-Escape is the only keyboard way out of a focused terminal; the
  // arbiter owns that window and the blur sequence.
  const arbitrateTerminalKey = useRef(createTerminalKeyArbiter({
    getTerminal: () => termRef.current,
    getContainer: () => containerRef.current,
  })).current;
  const fitRef = useRef<FitAddon | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const spawnedRef = useRef(false);
  const nodeIdRef = useRef(node.id);
  nodeIdRef.current = node.id;
  const dataRef = useRef(data);
  dataRef.current = data;
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const getAllNodesRef = useRef(getAllNodes);
  getAllNodesRef.current = getAllNodes;
  const getActiveSessionId = useCallback(() => mountedSessionIdRef.current, []);

  const handleSessionActivation = useCallback((intent: AgentSessionActivationIntent) => {
    pendingAgentRef.current = intent.agentType;
    pendingCwdRef.current = intent.cwd;
    pendingPromptRef.current = intent.prompt;
    pendingResumeRef.current = intent.resume;
    pendingAttachOnlyRef.current = Boolean(intent.attachOnly);
    setSelectedAgent(intent.agentType);
    if (intent.mintSession) needsAutoMintRef.current = true;
    if (intent.nextData) {
      dataRef.current = intent.nextData;
      onUpdateRef.current(nodeIdRef.current, { data: intent.nextData });
    }
    if (intent.rebind) setRebindSeq((n) => n + 1);
    setViewMode('running');
  }, []);
  const { pending: teamAutoResumePending } = useAgentSessionActivation({
    data,
    viewMode,
    disabled: readOnly || isMirrorTerminal,
    teamManaged: isTeamManagedAgent,
    workspaceId,
    rootFolder,
    api: window.canvasWorkspace?.agentTeams,
    getActiveSessionId,
    onActivate: handleSessionActivation,
  });
  const updateRecoveredSession = useCallback((patch: Partial<AgentNodeData>) => {
    const nextData = { ...dataRef.current, ...patch };
    dataRef.current = nextData;
    onUpdateRef.current(nodeIdRef.current, { data: nextData });
  }, []);
  useExternalSessionRecovery({
    data,
    disabled: readOnly || isMirrorTerminal,
    rootFolder,
    workspaceId,
    codexApi: window.canvasWorkspace?.codexSessions,
    agyApi: window.canvasWorkspace?.agySessions,
    onCodexRecovered: (codexSessionId) => updateRecoveredSession({ codexSessionId, codexSessionMarker: undefined }),
    onAgyRecovered: (cliSessionId) => updateRecoveredSession({ cliSessionId, agySessionToken: undefined }),
  });

  useEffect(() => {
    if (readOnly || isMirrorTerminal || !isTeamManagedAgent) return;
    const nextCwd = data.cwd || rootFolder || '';
    const needsCwd = !!nextCwd && data.cwd !== nextCwd;
    const needsDangerousMode = data.dangerousMode !== true;
    if (!needsCwd && !needsDangerousMode) return;
    onUpdateRef.current(nodeIdRef.current, {
      data: {
        ...dataRef.current,
        cwd: needsCwd ? nextCwd : dataRef.current.cwd,
        dangerousMode: true,
      },
    });
  }, [data.cwd, data.dangerousMode, isMirrorTerminal, isTeamManagedAgent, readOnly, rootFolder]);

  useEffect(() => {
    if (!isTeamManagedAgent) return;
    const nextCwd = data.cwd || rootFolder || '';
    if (nextCwd && cwdInput !== nextCwd) setCwdInput(nextCwd);
    if (!dangerousMode) setDangerousMode(true);
  }, [cwdInput, dangerousMode, data.cwd, isTeamManagedAgent, rootFolder]);

  // Team agent output markers and exit events are parsed in the MAIN process
  // (agent-teams/pty-bridge observes the PTY directly), so the renderer no
  // longer reports them — parsing keeps working with the window closed.
  const spawnAgent = useCallback(
    async (
      agentType: string,
      cwd: string,
      inlinePromptOverride: string | undefined,
      resumeMode: boolean,
      sessionId: string,
    ) => {
      if (!containerRef.current || termRef.current || spawnedRef.current) return;

      if (isMirrorTerminal) {
        spawnedRef.current = true;
        const activeSessionId = sessionId || dataRef.current.sessionId || nodeIdRef.current;
        const mirror = mountMirrorTerminal({
          container: containerRef.current,
          workspaceId,
          nodeId: nodeIdRef.current,
          sessionId: activeSessionId,
          readOnly,
          getSavedScrollback: () => dataRef.current.scrollback,
          onKeyEvent: (event) => {
            if (handleTerminalShortcut(event, {
              'terminal.mentionPicker': () => setPickerOpen(true),
            })) return false;
            return arbitrateTerminalKey(event);
          },
          pty: window.canvasWorkspace?.pty,
        });
        termRef.current = mirror.term;
        fitRef.current = mirror.fitAddon;
        cleanupRef.current = mirror.dispose;
        return;
      }

      if (readOnly) {
        spawnedRef.current = true;
        const mount = mountReadonlyTerminal({
          container: containerRef.current,
          scrollback: dataRef.current.scrollback,
          readLiveOutput: () => readLiveAgentOutput(dataRef.current.sessionId || nodeIdRef.current),
        });
        termRef.current = mount.term;
        fitRef.current = mount.fitAddon;
        cleanupRef.current = mount.dispose;
        return;
      }
      spawnedRef.current = true;
      mountedSessionIdRef.current = sessionId;
      const mount = mountOwnerTerminal({
        container: containerRef.current,
        request: {
          nodeId: nodeIdRef.current,
          sessionId,
          agentType,
          cwd,
          inlinePromptOverride,
          resume: resumeMode,
          rootFolder,
          workspaceId,
          attachOnly: pendingAttachOnlyRef.current,
        },
        state: {
          get: () => dataRef.current,
          update: (mutate, options) => {
            const nextData = mutate(dataRef.current);
            dataRef.current = nextData;
            if (options) onUpdateRef.current(nodeIdRef.current, { data: nextData }, options);
            else onUpdateRef.current(nodeIdRef.current, { data: nextData });
            return nextData;
          },
        },
        adapters: {
          pty: window.canvasWorkspace?.pty,
          codexSessions: window.canvasWorkspace?.codexSessions,
          agySessions: window.canvasWorkspace?.agySessions,
        },
        events: {
          onLoadingChange: setLoading,
          onExit: () => {
            if (dataRef.current.agentTeamId) setViewMode('restart');
          },
          onKeyEvent: (event) => {
            if (handleTerminalShortcut(event, {
              'terminal.mentionPicker': () => setPickerOpen(true),
            })) return false;
            return arbitrateTerminalKey(event);
          },
        },
      });
      termRef.current = mount.term;
      fitRef.current = mount.fitAddon;
      cleanupRef.current = mount.dispose;
    },
    [isMirrorTerminal, rootFolder, workspaceId, readOnly],
  );

  const mirrorSessionId = isMirrorTerminal ? data.sessionId : undefined;
  useEffect(() => {
    let cancelled = false;
    if (viewMode === 'running' && !spawnedRef.current) {
      const existingSessionId = dataRef.current.sessionId || nodeIdRef.current;
      if (!isMirrorTerminal && needsAutoMintRef.current) {
        needsAutoMintRef.current = false;
        void resolveAutoResumeSession(
          window.canvasWorkspace?.pty,
          existingSessionId,
          () => mintCodingAgentSessionId(nodeIdRef.current),
          true,
          workspaceId,
        ).then(({ sessionId: nextSessionId, attachOnly }) => {
          if (cancelled || spawnedRef.current) return;
          pendingAttachOnlyRef.current = attachOnly;
          if (!attachOnly) {
            onUpdateRef.current(nodeIdRef.current, {
              data: { ...dataRef.current, sessionId: nextSessionId, scrollback: '' },
            });
          }
          void spawnAgent(pendingAgentRef.current, pendingCwdRef.current, pendingPromptRef.current, pendingResumeRef.current, nextSessionId);
        });
      } else {
        void spawnAgent(pendingAgentRef.current, pendingCwdRef.current, pendingPromptRef.current, pendingResumeRef.current, existingSessionId);
      }
    }
    return () => {
      cancelled = true;
      const term = termRef.current;
      const cleanup = cleanupRef.current;
      cleanup?.();
      if (!cleanup) term?.dispose();
      containerRef.current?.replaceChildren();
      termRef.current = null;
      fitRef.current = null;
      spawnedRef.current = false;
      mountedSessionIdRef.current = undefined;
      cleanupRef.current = null;
      setLoading(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, mirrorSessionId, isMirrorTerminal, rebindSeq]);

  useEffect(() => {
    const container = containerRef.current;
    if (viewMode !== 'running' || !container) return;
    // Container CSS width/height resolve through `calc(100% * var(--canvas-scale))`
    // so canvas zoom changes also fire this observer. We update the xterm
    // font size to track the zoom (the inverse-scale wrapper keeps xterm
    // in a net `transform: 1` space, so selection math stays correct).
    // Debounced: bursts (canvas fit animation, node drag-resize) settle
    // to a single refit instead of one per frame per terminal.
    const refit = createDebouncedTerminalRefit(() => {
      const term = termRef.current;
      const fit = fitRef.current;
      if (!term || !fit) return;
      syncTerminalFontSizeToCanvas(term, containerRef.current);
      // Never scroll here: a refit can fire while the user reads history.
      fitTerminalIfSane(term, fit);
    });
    const observer = new ResizeObserver(refit.schedule);
    observer.observe(container);
    return () => {
      observer.disconnect();
      refit.cancel();
    };
  }, [viewMode]);

  useEffect(() => {
    if (readOnly || isMirrorTerminal) return;
    if (dataRef.current.viewMode === viewMode) return;
    // Never let a peer's local 'restart' fallback clobber a shared live 'running' node.
    if (viewMode === 'restart' && (dataRef.current.viewMode === 'running' || dataRef.current.status === 'running')) {
      return;
    }
    onUpdateRef.current(nodeIdRef.current, {
      data: { ...dataRef.current, viewMode },
    });
  }, [viewMode, isMirrorTerminal, readOnly]);

  useAgentPromptDraft({
    prompt: promptInput,
    active: viewMode === 'setup' && !readOnly && !isMirrorTerminal,
    dataRef,
    nodeIdRef,
    onUpdateRef,
  });

  const ensureAgentCommandAvailable = useCallback(async (agentType: string, skipPreflight = false): Promise<boolean> => {
    setLaunchErrorCommand(null);
    if (skipPreflight) return true;
    const missing = await findMissingAgentCommand(agentType, workspaceId);
    setLaunchErrorCommand(missing);
    return !missing;
  }, [workspaceId]);

  const handleLaunch = useCallback(async (options?: { skipPreflight?: boolean }) => {
    if (readOnly || isMirrorTerminal) return;
    if (!(await ensureAgentCommandAvailable(selectedAgent, options?.skipPreflight))) return;
    const effectiveCwd = cwdInput || dataRef.current.cwd || rootFolder || '';
    const prompt = promptInput.trim();
    const effectiveDangerousMode = dataRef.current.agentTeamId ? true : dangerousMode;
    pendingAgentRef.current = selectedAgent;
    pendingCwdRef.current = effectiveCwd;
    pendingPromptRef.current = prompt;
    pendingResumeRef.current = false;
    pendingAttachOnlyRef.current = false;
    if (effectiveCwd) setRecentCwds(pushRecentCwd(effectiveCwd));
    const api = window.canvasWorkspace?.pty;
    const oldSessionId = dataRef.current.sessionId;
    if (api && oldSessionId) api.kill(oldSessionId);
    const freshSessionId = mintCodingAgentSessionId(nodeIdRef.current);
    const freshCliSessionId = selectedAgent === 'claude-code' ? randomUuid() : undefined;
    const nextData = buildCodingAgentLaunchData(dataRef.current, {
      agentType: selectedAgent,
      cwd: effectiveCwd,
      prompt,
      dangerousMode: effectiveDangerousMode,
      sessionId: freshSessionId,
      cliSessionId: freshCliSessionId,
    });
    dataRef.current = nextData;
    onUpdateRef.current(nodeIdRef.current, {
      data: nextData,
    });
    setFromRestart(false);
    setViewMode('running');
  }, [selectedAgent, cwdInput, promptInput, dangerousMode, rootFolder, isMirrorTerminal, readOnly, ensureAgentCommandAvailable]);

  const handleMentionInsert = useCallback((text: string) => {
    if (readOnly) return;
    setPickerOpen(false);
    const api = window.canvasWorkspace?.pty;
    if (api) {
      const activeSessionId = dataRef.current.sessionId || nodeIdRef.current;
      void api.write(activeSessionId, text);
    }
    termRef.current?.focus();
  }, [readOnly]);

  const handleMentionClose = useCallback(() => {
    setPickerOpen(false);
    termRef.current?.focus();
  }, []);

  const handleRestartSession = useCallback(async (options?: { skipPreflight?: boolean }) => {
    if (readOnly || isMirrorTerminal) return;
    const savedAgent = data.agentType || selectedAgent;
    if (!(await ensureAgentCommandAvailable(savedAgent, options?.skipPreflight))) return;
    const savedCwd = data.cwd || rootFolder || '';
    const savedPrompt = data.lastInitPrompt || '';
    const shouldResumeSavedSession =
      savedAgent === dataRef.current.agentType
      && getCodingAgentResumeBinding(dataRef.current).canResume;
    pendingAgentRef.current = savedAgent;
    pendingCwdRef.current = savedCwd;
    pendingPromptRef.current = shouldResumeSavedSession ? '' : savedPrompt;
    pendingResumeRef.current = shouldResumeSavedSession;
    pendingAttachOnlyRef.current = false;
    const api = window.canvasWorkspace?.pty;
    const oldSessionId = dataRef.current.sessionId;
    if (api && oldSessionId) api.kill(oldSessionId);
    const freshSessionId = mintCodingAgentSessionId(nodeIdRef.current);
    const nextData = buildCodingAgentRestartData(dataRef.current, {
      agentType: savedAgent,
      cwd: savedCwd,
      savedPrompt,
      sessionId: freshSessionId,
      shouldResume: shouldResumeSavedSession,
    });
    dataRef.current = nextData;
    onUpdateRef.current(nodeIdRef.current, {
      data: nextData,
    });
    setFromRestart(false);
    setViewMode('running');
  }, [data.agentType, data.cwd, data.lastInitPrompt, selectedAgent, rootFolder, isMirrorTerminal, readOnly, ensureAgentCommandAvailable]);

  const handleSelectedAgentChange = useCallback((agentType: string) => {
    setLaunchErrorCommand(null);
    setSelectedAgent(agentType);
  }, []);

  const handleEditInit = useCallback(() => {
    if (readOnly || isMirrorTerminal) return;
    setSelectedAgent(normalizeAgentType(data.agentType || selectedAgent));
    setCwdInput(data.cwd || '');
    setPromptInput(data.lastInitPrompt || '');
    setDangerousMode(data.dangerousMode ?? true);
    setFromRestart(true);
    setViewMode('setup');
  }, [data.agentType, data.cwd, data.lastInitPrompt, data.dangerousMode, selectedAgent, isMirrorTerminal, readOnly]);

  const handleBackToRestart = useCallback(() => {
    setFromRestart(false);
    setViewMode('restart');
  }, []);

  const handlePickFolder = useCallback(async () => {
    if (readOnly || isMirrorTerminal) return;
    const api = window.canvasWorkspace?.dialog;
    if (!api) return;
    const result = await api.openFolder();
    if (result.ok && !result.canceled && result.folderPath) {
      setCwdInput(result.folderPath);
    }
  }, [isMirrorTerminal, readOnly]);

  return {
    containerRef,
    cwdInput,
    data,
    fromRestart,
    handleBackToRestart,
    handleEditInit,
    handleLaunch,
    handleMentionClose,
    handleMentionInsert,
    handlePickFolder,
    handleRestartSession,
    launchErrorCommand,
    loading,
    pickerOpen,
    promptInput,
    recentCwds,
    selectedAgent,
    setCwdInput,
    setPromptInput,
    setSelectedAgent: handleSelectedAgentChange,
    dangerousMode,
    setDangerousMode,
    status: data.status ?? 'idle',
    teamAutoResumePending,
    viewMode,
    visibleNodes: getAllNodesRef.current?.() ?? [],
  };
};
