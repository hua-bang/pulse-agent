import { useCallback, useEffect, useId, useState } from 'react';
import type { OwnedSshDeviceSummary } from '../../../../../../shared/api/remote-vps';
import { CloseIcon } from '../../../../components/icons';
import { Button, FieldRow, Modal, SegmentedControl, TextField } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { devicesCopy } from '../../internal/Settings/devicesCopy';
import '../DeviceWorkspacesModal/index.css';

type PushMode = 'copy' | 'switch';

interface PushWorkspaceModalProps {
  open: boolean;
  workspaceId: string;
  workspaceName: string;
  /** When pushing from another owned device (e.g. VPS1 -> Mac), identifies the source device. */
  sourceDeviceId?: string;
  sourceDeviceName?: string;
  onClose: () => void;
}

export const PushWorkspaceModal = ({
  open,
  workspaceId,
  workspaceName,
  sourceDeviceId,
  sourceDeviceName,
  onClose,
}: PushWorkspaceModalProps) => {
  const { language, t } = useI18n();
  const copy = devicesCopy(language).pushModal;
  const titleId = useId();
  const [loading, setLoading] = useState(false);
  const [devices, setDevices] = useState<OwnedSshDeviceSummary[]>([]);
  const [mode, setMode] = useState<PushMode>('copy');
  const [targetRootFolder, setTargetRootFolder] = useState('');
  const [pushingId, setPushingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadDevices = useCallback(async () => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.listOwnedDevices) return;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const snapshot = await api.listOwnedDevices();
      if (!snapshot.ok) {
        setError(snapshot.error || copy.loadFailed);
        setDevices([]);
        return;
      }
      const all = snapshot.sshServers ?? [];
      setDevices(sourceDeviceId ? all.filter((d) => d.id !== sourceDeviceId) : all);
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.loadFailed);
      setDevices([]);
    } finally {
      setLoading(false);
    }
  }, [copy.loadFailed, sourceDeviceId]);

  useEffect(() => {
    if (!open) return;
    setMode('copy');
    setTargetRootFolder('');
    void loadDevices();
  }, [open, loadDevices]);

  const handlePush = async (device: OwnedSshDeviceSummary) => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.pushWorkspaceToDevice) return;
    setPushingId(device.id);
    setError(null);
    setNotice(null);
    try {
      const switchMountToTarget = !sourceDeviceId && mode === 'switch';
      const cleanRoot = targetRootFolder.trim();
      const res = await api.pushWorkspaceToDevice({
        ...(sourceDeviceId
          ? { sourceDeviceId, sourceWorkspaceId: workspaceId }
          : { localWorkspaceId: workspaceId }),
        deviceId: device.id,
        name: workspaceName,
        ...(cleanRoot ? { targetRootFolder: cleanRoot } : {}),
        ...(switchMountToTarget ? { switchMountToTarget: true } : {}),
      });
      if (!res.ok) {
        setError(res.error || copy.pushFailed);
        return;
      }
      const displayName = device.label || device.sshHost || device.endpoint || device.id;
      if (res.switchedMount) {
        window.dispatchEvent(new CustomEvent('pulse:reload-workspaces'));
        setNotice(copy.pushedAndSwitchedOk(displayName, res.uploadedFiles ?? 0));
      } else {
        setNotice(copy.pushedOk(displayName, res.uploadedFiles ?? 0));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.pushFailed);
    } finally {
      setPushingId(null);
    }
  };

  const subtitle = sourceDeviceName ? `${sourceDeviceName} / ${workspaceName}` : workspaceName;

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={480}
      labelledBy={titleId}
      className="device-ws-modal"
    >
      <div className="device-ws-modal__header">
        <div className="device-ws-modal__heading">
          <h2 id={titleId} className="device-ws-modal__title">
            {copy.title}
          </h2>
          <p className="device-ws-modal__subtitle">{subtitle}</p>
        </div>
        <Button variant="icon" size="sm" aria-label={t('shell.close')} onClick={onClose}>
          <CloseIcon size={14} />
        </Button>
      </div>

      <div className="device-ws-modal__body">
        <p className="device-ws-modal__hint">
          {sourceDeviceName ? copy.remoteSourceHint(sourceDeviceName) : copy.hint}
        </p>

        {!sourceDeviceId && (
          <SegmentedControl
            value={mode}
            onChange={(id) => setMode(id === 'switch' ? 'switch' : 'copy')}
            options={[
              { id: 'copy', label: copy.modeCopyOnly },
              { id: 'switch', label: copy.modeSwitchMount },
            ]}
          />
        )}

        <FieldRow label={copy.targetRootLabel} hint={copy.targetRootHint}>
          <TextField
            value={targetRootFolder}
            onChange={(e) => setTargetRootFolder(e.target.value)}
            placeholder={copy.targetRootPlaceholder}
            disabled={Boolean(pushingId)}
          />
        </FieldRow>

        {error && (
          <div className="device-ws-modal__error" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className="device-ws-modal__success" role="status">
            {notice}
          </div>
        )}

        {loading ? (
          <div className="device-ws-modal__empty">{copy.loading}</div>
        ) : devices.length === 0 ? (
          <div className="device-ws-modal__empty">{copy.empty}</div>
        ) : (
          <div className="device-ws-modal__list">
            {devices.map((device) => {
              const displayName = device.label || device.sshHost || device.endpoint || device.id;
              const subtitle = device.sshHost || device.tailscaleUrl || device.endpoint || '';
              const isPushing = pushingId === device.id;
              return (
                <div key={device.id} className="device-ws-modal__row">
                  <div className="device-ws-modal__row-info">
                    <div className="device-ws-modal__row-title">
                      <span>{displayName}</span>
                      <span
                        className={`device-ws-modal__badge${device.online ? '' : ' device-ws-modal__badge--offline'}`}
                      >
                        {device.online ? copy.online : copy.offline}
                      </span>
                    </div>
                    {subtitle && subtitle !== displayName && (
                      <div className="device-ws-modal__row-path" title={subtitle}>
                        {subtitle}
                      </div>
                    )}
                  </div>
                  <div className="device-ws-modal__row-action">
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!device.online || Boolean(pushingId)}
                      onClick={() => void handlePush(device)}
                    >
                      {isPushing ? copy.pushing : copy.pushBtn}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
};
