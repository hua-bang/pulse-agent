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

export const useAgySessionRecovery = ({
  data,
  disabled,
  workspaceId,
  api,
  onRecovered,
}: UseAgySessionRecoveryOptions): void => {
  useEffect(() => {
    if (disabled || data.agentType !== 'agy' || data.cliSessionId || !data.agySessionToken || !api) {
      return undefined;
    }
    let cancelled = false;
    void api.findByToken({
      token: data.agySessionToken,
      workspaceId,
    }).then((result) => {
      if (!cancelled && result.ok && result.session?.id) onRecovered(result.session.id);
    });
    return () => { cancelled = true; };
  }, [
    api,
    data.agentType,
    data.agySessionToken,
    data.cliSessionId,
    disabled,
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
