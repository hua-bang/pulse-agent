import { useEffect, useState } from 'react';
import { getAgentCommand } from '../../../config/agentRegistry';
import type { AgentNodeData, AgentTeamsApi } from '../../../types';
import {
  getCodingAgentResumeBinding,
  getTeamAutoResumeDecision,
  nextTeamAutoResumeState,
  shouldConsiderTeamAutoResume,
} from './sessionLifecycle';

const DEFAULT_AGENT_TYPE = 'claude-code';
export const normalizeAgentType = (agentType?: string): string =>
  agentType && getAgentCommand(agentType) ? agentType : DEFAULT_AGENT_TYPE;
export const mintCodingAgentSessionId = (nodeId: string): string =>
  `${nodeId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const hasQueuedLaunchPrompt = (data: AgentNodeData): boolean =>
  !!(data.inlinePrompt?.trim() || data.promptFile?.trim());
const hasTeamWarmupLaunch = (data: AgentNodeData): boolean =>
  !!data.agentTeamId && data.agentTeamWarmup === true;

export const resolveAgentNodeData = (
  rawData: AgentNodeData,
  forceTeamWarmup: boolean,
): AgentNodeData => (
  forceTeamWarmup && rawData.agentTeamId
    ? {
      ...rawData,
      status: 'running' as const,
      viewMode: 'running' as const,
      inlinePrompt: '',
      promptFile: '',
      agentTeamWarmup: true,
    }
    : rawData
);

export interface AgentSessionActivationIntent {
  agentType: string;
  cwd: string;
  prompt: string;
  resume: boolean;
  mintSession: boolean;
  attachOnly?: boolean;
  rebind?: boolean;
  nextData?: AgentNodeData;
}

export async function isLivePtySession(
  pty: { getCwd?: (id: string, workspaceId?: string) => Promise<{ ok: boolean; cwd?: string | null }> } | undefined,
  sessionId: string | undefined,
  workspaceId?: string,
): Promise<string | null> {
  if (!pty?.getCwd || !sessionId) return null;
  try {
    const res = await pty.getCwd(sessionId, workspaceId);
    if (res?.ok && typeof res.cwd === 'string' && res.cwd.trim().length > 0) {
      return res.cwd.trim();
    }
    return null;
  } catch {
    return null;
  }
}

export async function resolveAutoResumeSession(
  pty: {
    getCwd?: (id: string, workspaceId?: string) => Promise<{ ok: boolean; cwd?: string | null }>;
    kill?: (id: string) => void;
  } | undefined,
  existingSessionId: string,
  mint: () => string,
  checkLive = true,
  workspaceId?: string,
): Promise<{ sessionId: string; attachOnly: boolean }> {
  if (checkLive && await isLivePtySession(pty, existingSessionId, workspaceId)) {
    return { sessionId: existingSessionId, attachOnly: true };
  }
  // Never kill `existingSessionId` here: if it is dead there is nothing to kill,
  // and if the liveness probe failed transiently, killing it without a leaseId
  // destroys another device's live Coding Agent PTY.
  return { sessionId: mint(), attachOnly: false };
}

interface UseAgentSessionActivationOptions {
  data: AgentNodeData;
  viewMode: 'setup' | 'running' | 'restart';
  disabled: boolean;
  teamManaged: boolean;
  isRemoteVps?: boolean;
  workspaceId?: string;
  rootFolder?: string;
  api?: Pick<AgentTeamsApi, 'prepareAgentAutoResume'>;
  pty?: { getCwd?: (id: string, workspaceId?: string) => Promise<{ ok: boolean; cwd?: string | null }> };
  getActiveSessionId?: () => string | undefined;
  onActivate: (intent: AgentSessionActivationIntent) => void;
}

export const useAgentSessionActivation = ({
  data,
  viewMode,
  disabled,
  teamManaged,
  workspaceId,
  rootFolder,
  api,
  pty,
  getActiveSessionId,
  onActivate,
}: UseAgentSessionActivationOptions): { pending: boolean } => {
  const [pending, setPending] = useState(false);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    if (disabled) return;
    if (data.viewMode !== 'running' && data.status !== 'running') return;
    const activeSessionId = getActiveSessionId?.();
    const isPeerSessionSwitch =
      viewMode === 'running'
      && !teamManaged
      && Boolean(data.sessionId)
      && Boolean(activeSessionId)
      && data.sessionId !== activeSessionId;
    if (viewMode === 'running' && !isPeerSessionSwitch) return;

    const hasPrompt = hasQueuedLaunchPrompt(data);
    const hasWarmup = hasTeamWarmupLaunch(data);
    if (!isPeerSessionSwitch && (hasPrompt || hasWarmup)) {
      onActivate({
        agentType: normalizeAgentType(data.agentType),
        cwd: data.cwd || rootFolder || '',
        prompt: data.inlinePrompt || '',
        resume: false,
        mintSession: hasWarmup,
      });
      return;
    }
    if (teamManaged) return;
    const canResume = getCodingAgentResumeBinding(data).canResume;
    if (!data.sessionId && !canResume) return;

    if (!data.sessionId) {
      onActivate({
        agentType: normalizeAgentType(data.agentType),
        cwd: data.cwd || rootFolder || '',
        prompt: '',
        resume: true,
        mintSession: false,
      });
      return;
    }

    const targetPty = pty ?? (typeof window !== 'undefined' ? window.canvasWorkspace?.pty : undefined);
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const maxAttempts = isPeerSessionSwitch ? 6 : 1;

    const probe = (attempt: number) => {
      void isLivePtySession(targetPty, data.sessionId, workspaceId).then((liveCwd) => {
        if (cancelled) return;
        if (liveCwd) {
          onActivate({
            agentType: normalizeAgentType(data.agentType),
            cwd: data.cwd || liveCwd || rootFolder || '',
            prompt: '',
            resume: false,
            mintSession: false,
            attachOnly: true,
            ...(isPeerSessionSwitch ? { rebind: true } : {}),
          });
          return;
        }
        if (isPeerSessionSwitch) {
          if (attempt < maxAttempts) {
            retryTimer = setTimeout(() => probe(attempt + 1), 350);
          }
          return;
        }
        if (!canResume) return;
        onActivate({
          agentType: normalizeAgentType(data.agentType),
          cwd: data.cwd || rootFolder || '',
          prompt: '',
          resume: true,
          mintSession: true,
        });
      });
    };

    probe(1);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [
    data.agentTeamWarmup,
    data.agentType,
    data.cliSessionId,
    data.codexSessionId,
    data.cwd,
    data.inlinePrompt,
    data.piSessionKey,
    data.promptFile,
    data.sessionId,
    data.status,
    data.viewMode,
    disabled,
    getActiveSessionId,
    onActivate,
    pty,
    rootFolder,
    teamManaged,
    viewMode,
    workspaceId,
  ]);

  useEffect(() => {
    if (disabled || !teamManaged || viewMode === 'running') return;
    if (!workspaceId || !data.agentTeamId || !data.agentTeamAgentId || !api) return;
    if (!shouldConsiderTeamAutoResume(data)) return;
    const decision = getTeamAutoResumeDecision(data);
    if (!decision.eligible) {
      if (decision.retryAfterMs != null) {
        setPending(true);
        const timer = setTimeout(() => setRetryTick((tick) => tick + 1), decision.retryAfterMs);
        return () => clearTimeout(timer);
      }
      return;
    }

    let cancelled = false;
    setPending(true);
    void api.prepareAgentAutoResume(
      workspaceId,
      data.agentTeamId,
      data.agentTeamAgentId,
    ).catch(() => null).then((result) => {
      if (cancelled) return;
      if (!result?.ok || !result.canResume) {
        setPending(false);
        return;
      }
      onActivate({
        agentType: normalizeAgentType(data.agentType),
        cwd: data.cwd || rootFolder || '',
        prompt: '',
        resume: true,
        mintSession: true,
        nextData: {
          ...data,
          status: 'running',
          inlinePrompt: '',
          promptFile: '',
          agentTeamAutoResume: nextTeamAutoResumeState(data),
        },
      });
      setPending(false);
    });
    return () => {
      cancelled = true;
      setPending(false);
    };
  }, [
    api,
    data,
    disabled,
    onActivate,
    retryTick,
    rootFolder,
    teamManaged,
    viewMode,
    workspaceId,
  ]);

  return { pending };
};
