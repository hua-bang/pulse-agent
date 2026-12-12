import { useCallback, useEffect, useRef } from 'react';
import type { AgentNodeData, AgySessionsApi, CodexSessionsApi } from '../../../types';
import { useCodexSessionRecovery } from './useCodexSessionRecovery';

interface UseAgySessionRecoveryOptions {
  data: AgentNodeData;
  disabled: boolean;
  workspaceId?: string;
  api?: Pick<AgySessionsApi, 'findByToken'>;
  onRecovered: (sessionId: string) => void;
}

const RECOVERY_POLL_MS = 5_000;

export const useAgySessionRecovery = ({
  data,
  disabled,
  workspaceId,
  api,
  onRecovered,
}: UseAgySessionRecoveryOptions): void => {
  const isActive = data.status === 'running' || data.viewMode === 'running';
  useEffect(() => {
    if (disabled || data.agentType !== 'agy' || data.cliSessionId || !data.agySessionToken || !api) {
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const token = data.agySessionToken;

    const probe = async () => {
      const result = await api.findByToken({ token, workspaceId }).catch(() => null);
      if (cancelled) return;
      if (result?.ok && result.session?.id) {
        onRecovered(result.session.id);
        return;
      }
      if (isActive) {
        timer = setTimeout(() => {
          timer = null;
          void probe();
        }, RECOVERY_POLL_MS);
      }
    };

    void probe();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    api,
    data.agentType,
    data.agySessionToken,
    data.cliSessionId,
    disabled,
    isActive,
    onRecovered,
    workspaceId,
  ]);
};

interface UseExternalSessionRecoveryOptions {
  data: AgentNodeData;
  disabled: boolean;
  rootFolder?: string;
  workspaceId?: string;
  codexApi?: Pick<CodexSessionsApi, 'findByMarker'>;
  agyApi?: Pick<AgySessionsApi, 'findByToken'>;
  onCodexRecovered: (codexSessionId: string) => void;
  onAgyRecovered: (cliSessionId: string) => void;
}

export const useExternalSessionRecovery = ({
  data,
  disabled,
  rootFolder,
  workspaceId,
  codexApi,
  agyApi,
  onCodexRecovered,
  onAgyRecovered,
}: UseExternalSessionRecoveryOptions): void => {
  const codexCbRef = useRef(onCodexRecovered);
  codexCbRef.current = onCodexRecovered;
  const agyCbRef = useRef(onAgyRecovered);
  agyCbRef.current = onAgyRecovered;
  const stableCodexRecovered = useCallback((id: string) => codexCbRef.current(id), []);
  const stableAgyRecovered = useCallback((id: string) => agyCbRef.current(id), []);

  useCodexSessionRecovery({
    data,
    disabled,
    rootFolder,
    api: codexApi,
    onRecovered: stableCodexRecovered,
  });
  useAgySessionRecovery({
    data,
    disabled,
    workspaceId,
    api: agyApi,
    onRecovered: stableAgyRecovered,
  });
};
