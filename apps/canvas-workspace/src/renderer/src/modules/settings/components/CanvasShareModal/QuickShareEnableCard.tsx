import { useState } from 'react';
import type {
  LocalHostStatusResult,
  RemoteVpsStatusResult,
  RemoteVpsWorkspaceConfigDto,
} from '../../../../../../shared/api/remote-vps';
import { Button } from '../../../../components/ui';
import type { canvasShareCopy } from '../RemoteFolderPickerModal/copy';

interface Props {
  workspaceId: string;
  hostInfo: LocalHostStatusResult | null;
  copy: ReturnType<typeof canvasShareCopy>;
  onHostInfoChange: (info: LocalHostStatusResult) => void;
  onEnabled: (config: RemoteVpsWorkspaceConfigDto, status: RemoteVpsStatusResult) => void;
  onOpenSettings: () => void;
}

export async function bindRemoteWorkspace(
  workspaceId: string,
  resolved: RemoteVpsWorkspaceConfigDto,
  tryMigrate: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const api = window.canvasWorkspace?.remoteVps;
  if (!api) return { ok: false };
  if (tryMigrate) {
    const mig = await api.migrateLocal(workspaceId, resolved, { onlyIfRemoteEmpty: true });
    if (mig.ok) return { ok: true };
  }
  return api.saveConfig(workspaceId, resolved);
}

export async function startAndBindLan(
  workspaceId: string,
  base?: Partial<RemoteVpsWorkspaceConfigDto>,
): Promise<{ ok: boolean; host?: LocalHostStatusResult; config?: RemoteVpsWorkspaceConfigDto; error?: string }> {
  const api = window.canvasWorkspace?.remoteVps;
  if (!api?.startLocalHost) return { ok: false };
  const host = await api.startLocalHost();
  if (!host.ok || !host.token) return { ok: false, host, error: host.error };
  const config: RemoteVpsWorkspaceConfigDto = {
    kind: 'vps',
    endpoint: host.endpoint,
    token: host.token,
    remoteWorkspaceId: base?.remoteWorkspaceId || workspaceId,
    cwd: base?.cwd?.trim() || undefined,
    storage: 'vps',
    runtime: 'vps',
    ...(base?.chatRuntime ? { chatRuntime: base.chatRuntime } : {}),
    autoBootstrap: false,
    allowCapabilityRelay: base?.allowCapabilityRelay !== false,
  };
  const saved = await bindRemoteWorkspace(workspaceId, config, !base?.endpoint && !base?.sshHost);
  return saved.ok ? { ok: true, host, config } : { ok: false, host, error: saved.error };
}

export const QuickShareEnableCard = ({
  workspaceId,
  hostInfo,
  copy,
  onHostInfoChange,
  onEnabled,
  onOpenSettings,
}: Props) => {
  const [enabling, setEnabling] = useState<'vps' | 'lan' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const defaultVps = hostInfo?.defaultRemoteVps;
  const vpsLabel = defaultVps?.sshHost || defaultVps?.endpoint || '';

  const enable = async (mode: 'vps' | 'lan') => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api) return;
    setEnabling(mode);
    setError(null);
    try {
      if (mode === 'vps' && defaultVps) {
        const draft: RemoteVpsWorkspaceConfigDto = {
          ...defaultVps,
          remoteWorkspaceId: workspaceId,
          storage: 'vps',
          runtime: 'vps',
        };
        const test = await api.testAndBootstrap(workspaceId, draft);
        if (!test.ok) return setError(test.error || copy.enableFailed);
        const resolved = { ...draft, token: test.token || draft.token };
        const saved = await bindRemoteWorkspace(workspaceId, resolved, true);
        if (!saved.ok) return setError(saved.error || copy.enableFailed);
        onEnabled(resolved, await api.getStatus(workspaceId));
      } else {
        const res = await startAndBindLan(workspaceId);
        if (res.host) onHostInfoChange({ ...res.host, defaultRemoteVps: defaultVps });
        if (!res.ok || !res.config) return setError(res.error || copy.enableFailed);
        onEnabled(res.config, await api.getStatus(workspaceId));
      }
    } finally {
      setEnabling(null);
    }
  };

  return (
    <div className="canvas-share-modal__local-card">
      <div className="canvas-share-modal__local-title">{copy.localOnlyTitle}</div>
      <p className="canvas-share-modal__local-body">
        {defaultVps
          ? copy.localOnlyVpsBody(vpsLabel)
          : hostInfo
            ? copy.localOnlyLanBody(hostInfo.endpoint)
            : copy.localOnlyBody}
      </p>
      {error && <div className="remote-vps-status is-error">{error}</div>}
      <div className="remote-vps-actions">
        {hostInfo ? (
          <>
            <Button
              variant="primary"
              size="sm"
              disabled={enabling !== null}
              onClick={() => void enable(defaultVps ? 'vps' : 'lan')}
            >
              {enabling === (defaultVps ? 'vps' : 'lan')
                ? copy.enablingShare
                : defaultVps
                  ? copy.shareViaVps(vpsLabel)
                  : copy.shareViaLan}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={enabling !== null}
              onClick={() => (defaultVps ? void enable('lan') : onOpenSettings())}
            >
              {defaultVps
                ? enabling === 'lan'
                  ? copy.enablingShare
                  : copy.useLanInstead
                : copy.useVpsInstead}
            </Button>
          </>
        ) : (
          <Button variant="primary" size="sm" onClick={onOpenSettings}>
            {copy.setupRemoteHosting}
          </Button>
        )}
      </div>
    </div>
  );
};
