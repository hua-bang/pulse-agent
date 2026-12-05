import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import type {
  DevicePairingTarget,
  LocalHostStatusResult,
  OwnedDevicesSnapshot,
  OwnedSshDeviceSummary,
} from '../../../../../../shared/api/remote-vps';
import { Button, FieldRow, SectionHeader, SegmentedControl, TextField } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { DevicesRemoteServersCard } from './DevicesRemoteServersCard';
import { devicesCopy } from './devicesCopy';
import './DevicesSection.css';

const QrPairingModal = lazy(() => import('../../components/QrPairingModal'));
const DeviceWorkspacesModal = lazy(() => import('../../components/DeviceWorkspacesModal'));

const DevicesSection = () => {
  const { language, t } = useI18n();
  const copy = devicesCopy(language);
  const [snapshot, setSnapshot] = useState<OwnedDevicesSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [togglingLocal, setTogglingLocal] = useState(false);
  const [publicUrlInput, setPublicUrlInput] = useState('');
  const [savingPublicUrl, setSavingPublicUrl] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedLinkKey, setCopiedLinkKey] = useState<string | null>(null);
  const [busyHost, setBusyHost] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerOk, setBannerOk] = useState<string | null>(null);
  const [qrState, setQrState] = useState<{
    deviceName: string;
    target: DevicePairingTarget;
  } | null>(null);
  const [workspacesTarget, setWorkspacesTarget] = useState<{
    deviceId: string;
    deviceName: string;
  } | null>(null);

  const refresh = useCallback(async () => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.listOwnedDevices) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const next = await api.listOwnedDevices();
      if (next.ok) {
        setSnapshot(next);
        setPublicUrlInput(next.localHost?.publicUrl ?? '');
      } else if (next.error) {
        setBannerError(next.error);
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const localHost: LocalHostStatusResult | null = snapshot?.localHost ?? null;

  const handleToggleLocalRemote = async (enable: boolean) => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api) return;
    setTogglingLocal(true);
    setBannerError(null);
    setBannerOk(null);
    try {
      if (enable) {
        const started = await api.startLocalHost?.();
        if (!started?.ok) {
          setBannerError(started?.error || copy.local.startFailed);
          return;
        }
        setSnapshot((prev) => (prev ? { ...prev, localHost: started } : prev));
        setPublicUrlInput(started.publicUrl ?? '');
        setBannerOk(copy.local.startedLan);
      } else {
        const stopped = await api.stopLocalHost?.();
        if (!stopped?.ok) {
          setBannerError(stopped?.error || copy.local.stopFailed);
          return;
        }
        await refresh();
      }
    } finally {
      setTogglingLocal(false);
    }
  };

  const handleSavePublicUrl = async () => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.setLocalHostPublicUrl) return;
    setSavingPublicUrl(true);
    setBannerError(null);
    setBannerOk(null);
    try {
      const trimmed = publicUrlInput.trim();
      const res = await api.setLocalHostPublicUrl(trimmed);
      if (!res.ok) {
        setBannerError(res.error || copy.remoteTip.savePublicUrlFailed);
        return;
      }
      setSnapshot((prev) => (prev ? { ...prev, localHost: res } : prev));
      setPublicUrlInput(res.publicUrl ?? '');
      setBannerOk(trimmed ? copy.remoteTip.savedPublicUrl : copy.remoteTip.clearedPublicUrl);
    } finally {
      setSavingPublicUrl(false);
    }
  };

  const handleCopyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1_500);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  const handleCopyPairingLink = async (key: string, target: DevicePairingTarget) => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.createDevicePairing) return;
    setBannerError(null);
    setBannerOk(null);
    try {
      const res = await api.createDevicePairing(target);
      if (!res.ok || !res.qrUrl) {
        setBannerError(res.error || copy.local.copyLinkFailed);
        return;
      }
      await navigator.clipboard?.writeText?.(res.qrUrl);
      setCopiedLinkKey(key);
      setBannerOk(copy.local.copiedLink);
      window.setTimeout(() => {
        setCopiedLinkKey((prev) => (prev === key ? null : prev));
      }, 1_800);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : copy.local.copyLinkFailed);
    }
  };

  const handleConnectSsh = async (sshHost: string) => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.connectSshDevice) return;
    setBusyHost(sshHost);
    setBannerError(null);
    setBannerOk(null);
    try {
      const res = await api.connectSshDevice(sshHost);
      if (!res.ok) {
        setBannerError(res.error || copy.ssh.connectFailed(sshHost));
        return;
      }
      setBannerOk(copy.ssh.connected(sshHost));
      await refresh();
    } finally {
      setBusyHost(null);
    }
  };

  const handleUpgradeSsh = async (sshHost: string) => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.upgradeSshDevice) return;
    setBusyHost(sshHost);
    setBannerError(null);
    setBannerOk(null);
    try {
      const res = await api.upgradeSshDevice(sshHost);
      if (!res.ok) {
        setBannerError(res.error || copy.ssh.upgradeFailed(sshHost));
        return;
      }
      setBannerOk(copy.ssh.upgraded(sshHost));
      await refresh();
    } finally {
      setBusyHost(null);
    }
  };

  const handleRemoveServer = async (server: OwnedSshDeviceSummary) => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.removeSshDevice) return;
    setBusyHost(server.id);
    setBannerError(null);
    setBannerOk(null);
    try {
      const res = await api.removeSshDevice(server.id);
      if (!res.ok) {
        setBannerError(res.error || copy.ssh.removeFailed);
        return;
      }
      await refresh();
    } finally {
      setBusyHost(null);
    }
  };

  const handleAddDirectVps = async (input: {
    endpoint?: string;
    token?: string;
    pairingUrl?: string;
    label?: string;
  }): Promise<boolean> => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.addDirectDevice) return false;
    setBannerError(null);
    setBannerOk(null);
    const res = await api.addDirectDevice(input);
    if (!res.ok) {
      setBannerError(res.error || copy.direct.addFailed);
      return false;
    }
    setBannerOk(copy.direct.added);
    await refresh();
    return true;
  };

  const hasPublicUrl = Boolean(localHost?.publicUrl);
  const localStatusTone = localHost?.running ? (hasPublicUrl ? 'https' : 'lan') : 'offline';
  const localStatusLabel = localHost?.running
    ? hasPublicUrl
      ? copy.local.statusExternal
      : copy.local.statusLan
    : copy.local.statusLocalOnly;
  const localPort = localHost?.port ?? 4770;
  const serveCmd = copy.remoteTip.command(localPort);

  return (
    <div className="settings-general-page devices-section">
      {bannerError && (
        <div className="devices-banner is-error" role="alert">
          {bannerError}
        </div>
      )}
      {bannerOk && (
        <div className="devices-banner is-ok" role="status">
          {bannerOk}
        </div>
      )}

      <div className="cfg-pane devices-card">
        <div className="devices-card__top">
          <SectionHeader title={copy.local.title} description={copy.local.description} />
          <span className={`devices-status-pill is-${localStatusTone}`}>
            <span className="devices-status-dot" aria-hidden="true" />
            {localStatusLabel}
          </span>
        </div>

        <div className="devices-local-switch-row">
          <div className="devices-local-switch-copy">
            <div className="devices-local-switch-label">{copy.local.toggleLabel}</div>
            <div className="devices-local-switch-hint">{copy.local.toggleHint}</div>
          </div>
          <SegmentedControl
            value={localHost?.running ? 'on' : 'off'}
            onChange={(id) => {
              if (togglingLocal) return;
              const next = id === 'on';
              if (next !== Boolean(localHost?.running)) {
                void handleToggleLocalRemote(next);
              }
            }}
            options={[
              { id: 'on', label: t('experimental.on') },
              { id: 'off', label: t('experimental.off') },
            ]}
            ariaLabel={copy.local.toggleLabel}
          />
        </div>

        {localHost?.running && (
          <div className="devices-local-active">
            <div className="devices-address-list">
              {localHost.publicUrl && (
                <div className="devices-address-row">
                  <span className="devices-address-tag is-https">{copy.local.publicTag}</span>
                  <code className="devices-address-code">{localHost.publicUrl}</code>
                </div>
              )}
              <div className="devices-address-row">
                <span className="devices-address-tag">{copy.local.lanTag}</span>
                <code className="devices-address-code">{localHost.endpoint}</code>
              </div>
            </div>

            <div className="devices-local-actions">
              <Button
                variant="primary"
                size="sm"
                onClick={() =>
                  setQrState({
                    deviceName: copy.local.title,
                    target: { kind: 'local' },
                  })
                }
              >
                {copy.local.scanQr}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleCopyPairingLink('local', { kind: 'local' })}
              >
                {copiedLinkKey === 'local' ? copy.local.copiedLink : copy.local.copyLink}
              </Button>
            </div>

            <details className="devices-remote-tip" open={hasPublicUrl}>
              <summary className="devices-remote-tip__summary">{copy.remoteTip.summary}</summary>
              <div className="devices-remote-tip__body">
                <FieldRow label={copy.remoteTip.publicUrlLabel} hint={copy.remoteTip.publicUrlHint}>
                  <div className="devices-public-url-row">
                    <TextField
                      value={publicUrlInput}
                      onChange={(e) => setPublicUrlInput(e.target.value)}
                      placeholder={copy.remoteTip.publicUrlPlaceholder}
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={savingPublicUrl}
                      onClick={() => void handleSavePublicUrl()}
                    >
                      {savingPublicUrl
                        ? copy.remoteTip.savingPublicUrl
                        : copy.remoteTip.savePublicUrl}
                    </Button>
                  </div>
                </FieldRow>
                <p className="devices-remote-tip__text">{copy.remoteTip.body(localPort)}</p>
                <div className="devices-remote-tip__cmd-row">
                  <code className="devices-address-code">{serveCmd}</code>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleCopyCommand(serveCmd)}
                  >
                    {copiedCmd ? copy.remoteTip.copied : copy.remoteTip.copyCmd}
                  </Button>
                </div>
              </div>
            </details>
          </div>
        )}
      </div>

      <DevicesRemoteServersCard
        loading={loading}
        sshServers={snapshot?.sshServers ?? []}
        discoveredSshHosts={snapshot?.discoveredSshHosts ?? []}
        busyHost={busyHost}
        copiedLinkKey={copiedLinkKey}
        onRefresh={() => void refresh()}
        onConnectSsh={(host) => void handleConnectSsh(host)}
        onUpgradeSsh={(host) => void handleUpgradeSsh(host)}
        onRemoveServer={(server) => void handleRemoveServer(server)}
        onAddDirectVps={handleAddDirectVps}
        onOpenQr={(deviceName, target) => setQrState({ deviceName, target })}
        onCopyLink={(key, target) => void handleCopyPairingLink(key, target)}
        onOpenWorkspaces={(deviceId, deviceName) =>
          setWorkspacesTarget({ deviceId, deviceName })
        }
      />

      {qrState && (
        <Suspense fallback={null}>
          <QrPairingModal
            open={Boolean(qrState)}
            deviceName={qrState.deviceName}
            target={qrState.target}
            onClose={() => setQrState(null)}
          />
        </Suspense>
      )}

      {workspacesTarget && (
        <Suspense fallback={null}>
          <DeviceWorkspacesModal
            open={Boolean(workspacesTarget)}
            deviceId={workspacesTarget.deviceId}
            deviceName={workspacesTarget.deviceName}
            onClose={() => setWorkspacesTarget(null)}
            onChanged={() => void refresh()}
          />
        </Suspense>
      )}
    </div>
  );
};

export default DevicesSection;
