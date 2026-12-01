import { useEffect, useState } from 'react';
import type {
  LocalHostStatusResult,
  RemoteVpsWorkspaceConfigDto,
} from '../../../../../../shared/api/remote-vps';
import { Button } from '../../../../components/ui';
import type { remoteVpsCopy } from '../../components/RemoteFolderPickerModal/copy';

interface Props {
  workspaceId: string;
  currentConfig: RemoteVpsWorkspaceConfigDto | null;
  allowRelay: boolean;
  expanded: boolean;
  disabled: boolean;
  copy: ReturnType<typeof remoteVpsCopy>;
  onConfigChange: (config: RemoteVpsWorkspaceConfigDto | null) => void;
  onStatusMsg: (msg: { kind: 'ok' | 'err'; text: string } | null) => void;
}

export const LocalLanHostBanner = ({
  workspaceId,
  currentConfig,
  allowRelay,
  expanded,
  disabled,
  copy,
  onConfigChange,
  onStatusMsg,
}: Props) => {
  const [localHost, setLocalHost] = useState<LocalHostStatusResult | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.getLocalHostStatus) return;
    let cancelled = false;
    void api.getLocalHostStatus().then((res) => {
      if (!cancelled && res.ok) setLocalHost(res);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!localHost || (!expanded && !localHost.running)) return null;

  const bound = Boolean(currentConfig);
  const isBoundToLocalHost = bound && currentConfig?.endpoint === localHost.endpoint;

  const handleStart = async () => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.startLocalHost) return;
    setBusy(true);
    onStatusMsg(null);
    try {
      const res = await api.startLocalHost();
      setLocalHost(res);
      if (!res.ok || !res.token) {
        onStatusMsg({ kind: 'err', text: res.error || copy.connectFailed });
        return;
      }
      const resolvedConfig: RemoteVpsWorkspaceConfigDto = {
        kind: 'vps',
        endpoint: res.endpoint,
        token: res.token,
        remoteWorkspaceId: currentConfig?.remoteWorkspaceId || workspaceId,
        cwd: currentConfig?.cwd?.trim() || undefined,
        storage: 'vps',
        runtime: 'vps',
        autoBootstrap: false,
        allowCapabilityRelay: allowRelay,
      };
      const migRes = !bound
        ? await api.migrateLocal(workspaceId, resolvedConfig, { onlyIfRemoteEmpty: true })
        : null;
      if (!migRes?.ok) {
        const saveRes = await api.saveConfig(workspaceId, resolvedConfig);
        if (!saveRes.ok) {
          onStatusMsg({ kind: 'err', text: saveRes.error || copy.connectFailed });
          return;
        }
      }
      onConfigChange(resolvedConfig);
      onStatusMsg({ kind: 'ok', text: copy.lanHostStarted(res.endpoint) });
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.stopLocalHost) return;
    setBusy(true);
    onStatusMsg(null);
    try {
      const res = await api.stopLocalHost();
      if (!res.ok) {
        onStatusMsg({ kind: 'err', text: res.error || copy.unbindFailed });
        return;
      }
      setLocalHost((prev) => (prev ? { ...prev, running: false } : prev));
      onStatusMsg({ kind: 'ok', text: copy.lanHostStopped });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="remote-vps-banner">
      <span>{copy.lanHostLabel(localHost.endpoint)}</span>
      <div className="remote-vps-summary-actions">
        {(!localHost.running || !isBoundToLocalHost) && (
          <Button
            variant={bound ? 'secondary' : 'primary'}
            size="sm"
            disabled={disabled || busy}
            onClick={() => void handleStart()}
          >
            {busy ? copy.lanHostStarting : copy.lanHostStart}
          </Button>
        )}
        {localHost.running && (
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled || busy}
            onClick={() => void handleStop()}
          >
            {copy.lanHostStop}
          </Button>
        )}
      </div>
    </div>
  );
};
