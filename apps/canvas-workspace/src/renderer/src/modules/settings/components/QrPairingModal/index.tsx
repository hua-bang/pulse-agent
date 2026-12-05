import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type {
  DevicePairingCreateResult,
  DevicePairingTarget,
} from '../../../../../../shared/api/remote-vps';
import { CloseIcon } from '../../../../components/icons';
import { Button, Modal, SegmentedControl } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { buildQrSvgPath, encodeQrMatrix } from './qrEncode';
import './index.css';

export interface QrPairingModalProps {
  open: boolean;
  deviceName: string;
  target: DevicePairingTarget | null;
  onClose: () => void;
  onConnected?: (clientLabel?: string) => void;
}

type RouteMode = 'primary' | 'lan';

function formatCountdown(ms: number): string {
  const secs = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

const QrPairingModal = ({
  open,
  deviceName,
  target,
  onClose,
  onConnected,
}: QrPairingModalProps) => {
  const { t } = useI18n();
  const titleId = useId();
  const [loading, setLoading] = useState(false);
  const [pairing, setPairing] = useState<DevicePairingCreateResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [routeMode, setRouteMode] = useState<RouteMode>('primary');
  const [remainingMs, setRemainingMs] = useState(0);
  const [pairedClient, setPairedClient] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [copied, setCopied] = useState(false);

  const createCode = useCallback(async () => {
    if (!target) return;
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.createDevicePairing) {
      setError(t('devices.qr.unavailable'));
      return;
    }
    setLoading(true);
    setError(null);
    setPairedClient(null);
    setExpired(false);
    setCopied(false);
    try {
      const res = await api.createDevicePairing(target);
      if (!res.ok || !res.code || !res.qrUrl) {
        setPairing(null);
        setError(res.error || t('devices.qr.createFailed'));
        return;
      }
      setPairing(res);
      setRouteMode('primary');
      setRemainingMs(Math.max(0, (res.expiresAt ?? Date.now() + 300_000) - Date.now()));
    } catch (err) {
      setPairing(null);
      setError(err instanceof Error ? err.message : t('devices.qr.createFailed'));
    } finally {
      setLoading(false);
    }
  }, [target, t]);

  useEffect(() => {
    if (!open || !target) return;
    void createCode();
  }, [open, target, createCode]);

  // Countdown tick.
  useEffect(() => {
    if (!open || !pairing?.expiresAt || pairedClient || expired) return;
    const timer = window.setInterval(() => {
      const left = (pairing.expiresAt ?? 0) - Date.now();
      setRemainingMs(Math.max(0, left));
      if (left <= 0) {
        setExpired(true);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, pairing?.expiresAt, pairedClient, expired]);

  // Live status polling for instant connected receipt.
  useEffect(() => {
    if (!open || !target || !pairing?.code || pairedClient || expired) return;
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.getDevicePairingStatus) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const status = await api.getDevicePairingStatus!(target, pairing.code!);
        if (cancelled || !status.ok) return;
        if (status.state === 'consumed') {
          setPairedClient(status.clientLabel || t('devices.qr.defaultClient'));
          onConnected?.(status.clientLabel);
        } else if (status.state === 'expired') {
          setExpired(true);
        }
      } catch {
        // Ignore transient poll errors; next tick retries.
      }
    };
    const timer = window.setInterval(() => void poll(), 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, target, pairing?.code, pairedClient, expired, onConnected, t]);

  const hasBothRoutes = Boolean(pairing?.tailscaleUrl && pairing?.lanUrl);
  const activeUrl =
    routeMode === 'lan' && pairing?.lanUrl
      ? pairing.lanUrl
      : pairing?.qrUrl || '';

  const qrSvg = useMemo(() => {
    if (!activeUrl) return null;
    try {
      return buildQrSvgPath(encodeQrMatrix(activeUrl), 4);
    } catch {
      return null;
    }
  }, [activeUrl]);

  const handleCopy = async () => {
    if (!activeUrl) return;
    try {
      await navigator.clipboard.writeText(activeUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard permission errors.
    }
  };

  return (
    <Modal open={open} onClose={onClose} width={400} labelledBy={titleId} className="qr-pairing-modal">
      <div className="qr-pairing-modal__header">
        <div className="qr-pairing-modal__heading">
          <h2 id={titleId} className="qr-pairing-modal__title">
            {t('devices.qr.title')}
          </h2>
          <p className="qr-pairing-modal__subtitle">{deviceName}</p>
        </div>
        <Button variant="icon" size="sm" aria-label={t('shell.close')} onClick={onClose}>
          <CloseIcon size={14} />
        </Button>
      </div>

      <div className="qr-pairing-modal__body">
        {hasBothRoutes && !pairedClient && (
          <div className="qr-pairing-modal__route-switch">
            <SegmentedControl
              value={routeMode}
              onChange={(val) => setRouteMode(val as RouteMode)}
              options={[
                { id: 'primary', label: t('devices.qr.routeTailscale') },
                { id: 'lan', label: t('devices.qr.routeLan') },
              ]}
            />
          </div>
        )}

        {pairedClient ? (
          <div className="qr-pairing-modal__success" role="status">
            <div className="qr-pairing-modal__success-badge">✓</div>
            <div className="qr-pairing-modal__success-title">{t('devices.qr.connectedTitle')}</div>
            <div className="qr-pairing-modal__success-sub">
              {t('devices.qr.connectedDetail', { client: pairedClient })}
            </div>
            <Button variant="primary" size="sm" onClick={onClose}>
              {t('devices.qr.done')}
            </Button>
          </div>
        ) : error ? (
          <div className="qr-pairing-modal__error">
            <p>{error}</p>
            <Button variant="secondary" size="sm" onClick={() => void createCode()}>
              {t('devices.qr.retry')}
            </Button>
          </div>
        ) : (
          <>
            <div className={`qr-pairing-modal__frame${expired ? ' is-expired' : ''}`}>
              {loading || !qrSvg ? (
                <div className="qr-pairing-modal__loading">{t('devices.qr.generating')}</div>
              ) : (
                <svg
                  className="qr-pairing-modal__svg"
                  viewBox={qrSvg.viewBox}
                  role="img"
                  aria-label={t('devices.qr.codeAria')}
                  shapeRendering="crispEdges"
                >
                  <rect width="100%" height="100%" fill="#ffffff" />
                  <path d={qrSvg.path} fill="#111111" />
                </svg>
              )}
              {expired && (
                <div className="qr-pairing-modal__expired-overlay">
                  <span>{t('devices.qr.expired')}</span>
                  <Button variant="primary" size="sm" onClick={() => void createCode()}>
                    {t('devices.qr.refresh')}
                  </Button>
                </div>
              )}
            </div>

            <div className="qr-pairing-modal__meta">
              <span className="qr-pairing-modal__hint">
                {expired
                  ? t('devices.qr.expiredHint')
                  : t('devices.qr.countdownHint', { time: formatCountdown(remainingMs) })}
              </span>
              {activeUrl && (
                <code className="qr-pairing-modal__url" title={activeUrl}>
                  {activeUrl.replace(/\?pair=.*$/, '')}
                </code>
              )}
            </div>

            <div className="qr-pairing-modal__actions">
              <Button
                variant="secondary"
                size="sm"
                disabled={!activeUrl || loading || expired}
                onClick={() => void handleCopy()}
              >
                {copied ? t('devices.qr.copied') : t('devices.qr.copyLink')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={loading}
                onClick={() => void createCode()}
              >
                {t('devices.qr.refresh')}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
};

export default QrPairingModal;
