import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import type {
  DevicePairingTarget,
  LocalHostStatusResult,
  OwnedDevicesSnapshot,
  OwnedSshDeviceSummary,
} from '../../../../../../shared/api/remote-vps';
import { Button, SectionHeader, SegmentedControl } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { DevicesRemoteServersCard } from './DevicesRemoteServersCard';
import './DevicesSection.css';

const QrPairingModal = lazy(() => import('../../components/QrPairingModal'));

const TAILSCALE_DOWNLOAD_URL = 'https://tailscale.com/download';

function openExternalUrl(url: string): void {
  if (window.canvasWorkspace?.shell?.openExternal) {
    void window.canvasWorkspace.shell.openExternal(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

const DevicesSection = () => {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<OwnedDevicesSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [togglingLocal, setTogglingLocal] = useState(false);
  const [retryingTailscale, setRetryingTailscale] = useState(false);
  const [busyHost, setBusyHost] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerOk, setBannerOk] = useState<string | null>(null);
  const [qrState, setQrState] = useState<{
    deviceName: string;
    target: DevicePairingTarget;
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
  const tailscale = localHost?.tailscale;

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
          setBannerError(started?.error || t('devices.local.startFailed'));
          return;
        }
        setSnapshot((prev) => (prev ? { ...prev, localHost: started } : prev));
        setBannerOk(
          started.tailscale?.state === 'serving'
            ? t('devices.local.startedHttps')
            : t('devices.local.startedLan'),
        );
      } else {
        const stopped = await api.stopLocalHost?.();
        if (!stopped?.ok) {
          setBannerError(stopped?.error || t('devices.local.stopFailed'));
          return;
        }
        await refresh();
      }
    } finally {
      setTogglingLocal(false);
    }
  };

  const handleRetryTailscale = async () => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.enableLocalTailscaleHttps) return;
    setRetryingTailscale(true);
    setBannerError(null);
    setBannerOk(null);
    try {
      const next = await api.enableLocalTailscaleHttps();
      setSnapshot((prev) => (prev ? { ...prev, localHost: next } : prev));
      if (next.tailscale?.state === 'serving') {
        setBannerOk(t('devices.local.startedHttps'));
      } else if (next.tailscale?.error) {
        setBannerError(next.tailscale.error);
      }
    } finally {
      setRetryingTailscale(false);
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
        setBannerError(res.error || t('devices.ssh.connectFailed', { host: sshHost }));
        return;
      }
      setBannerOk(t('devices.ssh.connected', { host: sshHost }));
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
        setBannerError(res.error || t('devices.ssh.upgradeFailed', { host: sshHost }));
        return;
      }
      setBannerOk(t('devices.ssh.upgraded', { host: sshHost }));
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
        setBannerError(res.error || t('devices.ssh.removeFailed'));
        return;
      }
      await refresh();
    } finally {
      setBusyHost(null);
    }
  };

  const handleAddDirectVps = async (input: {
    endpoint: string;
    token: string;
    label?: string;
  }): Promise<boolean> => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.addDirectDevice) return false;
    setBannerError(null);
    setBannerOk(null);
    const res = await api.addDirectDevice(input);
    if (!res.ok) {
      setBannerError(res.error || t('devices.direct.addFailed'));
      return false;
    }
    setBannerOk(t('devices.direct.added'));
    await refresh();
    return true;
  };

  const localStatusTone = !localHost?.running
    ? 'offline'
    : tailscale?.state === 'serving'
      ? 'https'
      : 'lan';

  const localStatusLabel =
    localStatusTone === 'https'
      ? t('devices.local.statusHttps')
      : localStatusTone === 'lan'
        ? t('devices.local.statusLan')
        : t('devices.local.statusLocalOnly');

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
          <SectionHeader
            title={t('devices.local.title')}
            description={t('devices.local.description')}
          />
          <span className={`devices-status-pill is-${localStatusTone}`}>
            <span className="devices-status-dot" aria-hidden="true" />
            {localStatusLabel}
          </span>
        </div>

        <div className="devices-local-switch-row">
          <div className="devices-local-switch-copy">
            <div className="devices-local-switch-label">{t('devices.local.toggleLabel')}</div>
            <div className="devices-local-switch-hint">{t('devices.local.toggleHint')}</div>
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
            ariaLabel={t('devices.local.toggleLabel')}
          />
        </div>

        {localHost?.running && (
          <div className="devices-local-active">
            <div className="devices-address-list">
              {tailscale?.httpsUrl && (
                <div className="devices-address-row">
                  <span className="devices-address-tag is-https">{t('devices.local.httpsTag')}</span>
                  <code className="devices-address-code">{tailscale.httpsUrl}</code>
                </div>
              )}
              {!tailscale?.httpsUrl && tailscale?.directIpUrl && (
                <div className="devices-address-row">
                  <span className="devices-address-tag">{t('devices.local.tailscaleIpTag')}</span>
                  <code className="devices-address-code">{tailscale.directIpUrl}</code>
                </div>
              )}
              <div className="devices-address-row">
                <span className="devices-address-tag">{t('devices.local.lanTag')}</span>
                <code className="devices-address-code">{localHost.endpoint}</code>
              </div>
            </div>

            <div className="devices-local-actions">
              <Button
                variant="primary"
                size="sm"
                onClick={() =>
                  setQrState({
                    deviceName: t('devices.local.title'),
                    target: { kind: 'local' },
                  })
                }
              >
                {t('devices.local.scanQr')}
              </Button>
            </div>

            {tailscale && tailscale.state !== 'serving' && (
              <div className="devices-tailscale-notice">
                {tailscale.state === 'not_installed' && (
                  <>
                    <span>{t('devices.tailscale.notInstalled')}</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => openExternalUrl(TAILSCALE_DOWNLOAD_URL)}
                    >
                      {t('devices.tailscale.installBtn')}
                    </Button>
                  </>
                )}
                {(tailscale.state === 'stopped' || tailscale.state === 'needs_login') && (
                  <>
                    <span>{t('devices.tailscale.needsLogin')}</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={retryingTailscale}
                      onClick={() => void handleRetryTailscale()}
                    >
                      {t('devices.tailscale.recheckBtn')}
                    </Button>
                  </>
                )}
                {tailscale.state === 'needs_serve_activation' && (
                  <>
                    <span>{t('devices.tailscale.needsActivation')}</span>
                    <div className="devices-tailscale-actions">
                      {tailscale.activationUrl && (
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => openExternalUrl(tailscale.activationUrl!)}
                        >
                          {t('devices.tailscale.activateBtn')}
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={retryingTailscale}
                        onClick={() => void handleRetryTailscale()}
                      >
                        {t('devices.tailscale.recheckBtn')}
                      </Button>
                    </div>
                  </>
                )}
                {tailscale.state === 'ready' && (
                  <>
                    <span>{tailscale.error || t('devices.tailscale.readyHint')}</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={retryingTailscale}
                      onClick={() => void handleRetryTailscale()}
                    >
                      {retryingTailscale
                        ? t('devices.tailscale.enabling')
                        : t('devices.tailscale.enableBtn')}
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <DevicesRemoteServersCard
        loading={loading}
        sshServers={snapshot?.sshServers ?? []}
        discoveredSshHosts={snapshot?.discoveredSshHosts ?? []}
        busyHost={busyHost}
        onRefresh={() => void refresh()}
        onConnectSsh={(host) => void handleConnectSsh(host)}
        onUpgradeSsh={(host) => void handleUpgradeSsh(host)}
        onRemoveServer={(server) => void handleRemoveServer(server)}
        onAddDirectVps={handleAddDirectVps}
        onOpenQr={(deviceName, target) => setQrState({ deviceName, target })}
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
    </div>
  );
};

export default DevicesSection;
