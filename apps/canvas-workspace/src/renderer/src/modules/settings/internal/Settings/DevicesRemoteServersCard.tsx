import { useState } from 'react';
import type {
  DevicePairingTarget,
  OwnedSshDeviceSummary,
} from '../../../../../../shared/api/remote-vps';
import { Button, FieldRow, SectionHeader, TextField } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';

interface DevicesRemoteServersCardProps {
  loading: boolean;
  sshServers: OwnedSshDeviceSummary[];
  discoveredSshHosts: string[];
  busyHost: string | null;
  onRefresh: () => void;
  onConnectSsh: (sshHost: string) => void;
  onUpgradeSsh: (sshHost: string) => void;
  onRemoveServer: (server: OwnedSshDeviceSummary) => void;
  onAddDirectVps: (input: { endpoint: string; token: string; label?: string }) => Promise<boolean>;
  onOpenQr: (deviceName: string, target: DevicePairingTarget) => void;
}

export const DevicesRemoteServersCard = ({
  loading,
  sshServers,
  discoveredSshHosts,
  busyHost,
  onRefresh,
  onConnectSsh,
  onUpgradeSsh,
  onRemoveServer,
  onAddDirectVps,
  onOpenQr,
}: DevicesRemoteServersCardProps) => {
  const { t } = useI18n();
  const [showDirectForm, setShowDirectForm] = useState(false);
  const [directEndpoint, setDirectEndpoint] = useState('');
  const [directToken, setDirectToken] = useState('');
  const [directLabel, setDirectLabel] = useState('');
  const [addingDirect, setAddingDirect] = useState(false);

  const handleSubmitDirect = async () => {
    setAddingDirect(true);
    try {
      const ok = await onAddDirectVps({
        endpoint: directEndpoint,
        token: directToken,
        label: directLabel,
      });
      if (ok) {
        setDirectEndpoint('');
        setDirectToken('');
        setDirectLabel('');
        setShowDirectForm(false);
      }
    } finally {
      setAddingDirect(false);
    }
  };

  return (
    <div className="cfg-pane devices-card">
      <div className="devices-card__top">
        <SectionHeader
          title={t('devices.remote.title')}
          description={t('devices.remote.description')}
        />
        <div className="devices-card__header-actions">
          <Button variant="secondary" size="sm" disabled={loading} onClick={onRefresh}>
            {loading ? t('devices.remote.scanning') : t('devices.remote.rescanSsh')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setShowDirectForm((prev) => !prev)}
          >
            {showDirectForm ? t('devices.direct.cancelBtn') : t('devices.direct.openBtn')}
          </Button>
        </div>
      </div>

      {showDirectForm && (
        <div className="devices-direct-form">
          <FieldRow label={t('devices.direct.endpointLabel')} hint={t('devices.direct.endpointHint')}>
            <TextField
              value={directEndpoint}
              onChange={(e) => setDirectEndpoint(e.target.value)}
              placeholder="https://my-vps.tail1234.ts.net"
            />
          </FieldRow>
          <FieldRow label={t('devices.direct.tokenLabel')}>
            <TextField
              type="password"
              value={directToken}
              onChange={(e) => setDirectToken(e.target.value)}
              placeholder="PULSE_VPS_TOKEN"
            />
          </FieldRow>
          <FieldRow label={t('devices.direct.nameLabel')}>
            <TextField
              value={directLabel}
              onChange={(e) => setDirectLabel(e.target.value)}
              placeholder={t('devices.direct.namePlaceholder')}
            />
          </FieldRow>
          <div className="devices-direct-form__actions">
            <Button
              variant="primary"
              size="sm"
              disabled={!directEndpoint.trim() || !directToken.trim() || addingDirect}
              onClick={() => void handleSubmitDirect()}
            >
              {addingDirect ? t('devices.direct.adding') : t('devices.direct.submitBtn')}
            </Button>
          </div>
        </div>
      )}

      {sshServers.length > 0 && (
        <div className="devices-list">
          {sshServers.map((server) => {
            const displayName = server.sshHost || server.label || server.endpoint || server.id;
            const isBusy = busyHost === server.id || busyHost === server.sshHost;
            const metaParts = [
              server.tailscaleUrl || server.endpoint || `ssh://${server.sshHost}`,
              server.version ? `v${server.version}` : null,
              server.workspaceCount > 0
                ? t('devices.remote.workspaceCount', { count: String(server.workspaceCount) })
                : null,
            ].filter(Boolean);
            return (
              <div key={server.id} className="devices-row">
                <div className="devices-row__main">
                  <span
                    className={`devices-status-dot${server.online ? ' is-online' : ' is-offline'}`}
                    aria-hidden="true"
                  />
                  <div className="devices-row__copy">
                    <div className="devices-row__title">
                      <span>{displayName}</span>
                      <span className="devices-kind-badge">
                        {server.connectionKind === 'direct'
                          ? t('devices.remote.badgeDirect')
                          : t('devices.remote.badgeSsh')}
                      </span>
                    </div>
                    <div className="devices-row__meta">
                      {server.online
                        ? metaParts.join(' · ')
                        : server.lastError || t('devices.remote.offline')}
                    </div>
                  </div>
                </div>
                <div className="devices-row__actions">
                  {server.outdatedDaemon && server.sshHost && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isBusy}
                      onClick={() => onUpgradeSsh(server.sshHost)}
                    >
                      {isBusy ? t('devices.ssh.working') : t('devices.ssh.upgradeBtn')}
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!server.online || isBusy}
                    onClick={() =>
                      onOpenQr(displayName, {
                        kind: server.connectionKind === 'direct' ? 'direct' : 'ssh',
                        ...(server.sshHost ? { sshHost: server.sshHost } : {}),
                        deviceId: server.id,
                      })
                    }
                  >
                    {t('devices.remote.scanQr')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={isBusy}
                    onClick={() => onRemoveServer(server)}
                  >
                    {t('devices.remote.removeBtn')}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {discoveredSshHosts.length > 0 && (
        <div className="devices-discovered">
          <div className="devices-subheading">{t('devices.ssh.discoveredTitle')}</div>
          <div className="devices-list">
            {discoveredSshHosts.map((host) => {
              const isBusy = busyHost === host;
              return (
                <div key={host} className="devices-row is-discovered">
                  <div className="devices-row__main">
                    <span className="devices-status-dot is-idle" aria-hidden="true" />
                    <div className="devices-row__copy">
                      <div className="devices-row__title">{host}</div>
                      <div className="devices-row__meta">{t('devices.ssh.discoveredMeta')}</div>
                    </div>
                  </div>
                  <div className="devices-row__actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isBusy}
                      onClick={() => onConnectSsh(host)}
                    >
                      {isBusy ? t('devices.ssh.connecting') : t('devices.ssh.connectBtn')}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!loading && sshServers.length === 0 && discoveredSshHosts.length === 0 && (
        <div className="devices-empty">{t('devices.remote.empty')}</div>
      )}

      <p className="devices-ownership-note">{t('devices.ownershipNote')}</p>
    </div>
  );
};
