import { useCallback, useEffect, useId, useState } from 'react';
import type { OwnedDeviceWorkspaceItem } from '../../../../../../shared/api/remote-vps';
import { CloseIcon } from '../../../../components/icons';
import { Button, Modal } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { devicesCopy } from '../../internal/Settings/devicesCopy';
import { PushWorkspaceModal } from '../PushWorkspaceModal';
import './index.css';

interface DeviceWorkspacesModalProps {
  open: boolean;
  deviceId: string;
  deviceName: string;
  onClose: () => void;
  onChanged?: () => void;
}

const DeviceWorkspacesModal = ({
  open,
  deviceId,
  deviceName,
  onClose,
  onChanged,
}: DeviceWorkspacesModalProps) => {
  const { language, t } = useI18n();
  const copy = devicesCopy(language).workspacesModal;
  const titleId = useId();
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<OwnedDeviceWorkspaceItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pullingId, setPullingId] = useState<string | null>(null);
  const [pushTarget, setPushTarget] = useState<{ id: string; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadWorkspaces = useCallback(async () => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.listDeviceWorkspaces || !deviceId) return;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.listDeviceWorkspaces(deviceId);
      if (!res.ok) {
        setError(res.error || copy.loadFailed);
        setItems([]);
        return;
      }
      setItems(res.workspaces ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.loadFailed);
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [deviceId, copy.loadFailed]);

  useEffect(() => {
    if (!open || !deviceId) return;
    void loadWorkspaces();
  }, [open, deviceId, loadWorkspaces]);

  const handleMount = async (item: OwnedDeviceWorkspaceItem) => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.mountDeviceWorkspace) return;
    setBusyId(item.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.mountDeviceWorkspace({
        deviceId,
        remoteWorkspaceId: item.id,
        name: item.name,
        rootFolder: item.rootFolder,
      });
      if (!res.ok) {
        setError(res.error || copy.mountFailed);
        return;
      }
      setItems((prev) =>
        prev.map((ws) =>
          ws.id === item.id
            ? { ...ws, mounted: true, localWorkspaceId: res.localWorkspaceId ?? item.id }
            : ws,
        ),
      );
      window.dispatchEvent(new CustomEvent('pulse:reload-workspaces'));
      onChanged?.();
    } finally {
      setBusyId(null);
    }
  };

  const handleUnmount = async (item: OwnedDeviceWorkspaceItem) => {
    const api = window.canvasWorkspace?.remoteVps;
    const localId = item.localWorkspaceId;
    if (!api?.unmountDeviceWorkspace || !localId) return;
    setBusyId(item.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.unmountDeviceWorkspace(localId);
      if (!res.ok) {
        setError(res.error || copy.unmountFailed);
        return;
      }
      setItems((prev) =>
        prev.map((ws) =>
          ws.id === item.id ? { ...ws, mounted: false, localWorkspaceId: undefined } : ws,
        ),
      );
      window.dispatchEvent(new CustomEvent('pulse:reload-workspaces'));
      onChanged?.();
    } finally {
      setBusyId(null);
    }
  };

  const handlePull = async (item: OwnedDeviceWorkspaceItem) => {
    const api = window.canvasWorkspace?.remoteVps;
    if (!api?.pullDeviceWorkspace) return;
    setPullingId(item.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.pullDeviceWorkspace({
        deviceId,
        remoteWorkspaceId: item.id,
        name: item.name,
      });
      if (!res.ok) {
        setError(res.error || copy.pullFailed);
        return;
      }
      setNotice(copy.pulledOk(res.workspaceName || item.name, res.downloadedFiles ?? 0));
      window.dispatchEvent(new CustomEvent('pulse:reload-workspaces'));
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.pullFailed);
    } finally {
      setPullingId(null);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={500}
      labelledBy={titleId}
      className="device-ws-modal"
    >
      <div className="device-ws-modal__header">
        <div className="device-ws-modal__heading">
          <h2 id={titleId} className="device-ws-modal__title">
            {copy.title}
          </h2>
          <p className="device-ws-modal__subtitle">{deviceName}</p>
        </div>
        <Button variant="icon" size="sm" aria-label={t('shell.close')} onClick={onClose}>
          <CloseIcon size={14} />
        </Button>
      </div>

      <div className="device-ws-modal__body">
        <p className="device-ws-modal__hint">{copy.singleHopHint}</p>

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
        ) : items.length === 0 ? (
          <div className="device-ws-modal__empty">{copy.empty}</div>
        ) : (
          <div className="device-ws-modal__list">
            {items.map((item) => {
              const isBusy = busyId === item.id;
              const isPulling = pullingId === item.id;
              const rowDisabled = isBusy || isPulling;
              return (
                <div key={item.id} className="device-ws-modal__row">
                  <div className="device-ws-modal__row-info">
                    <div className="device-ws-modal__row-title">
                      <span>{item.name}</span>
                      {item.mounted && (
                        <span className="device-ws-modal__badge">{copy.mountedBadge}</span>
                      )}
                    </div>
                    {item.rootFolder && (
                      <div className="device-ws-modal__row-path" title={item.rootFolder}>
                        {item.rootFolder}
                      </div>
                    )}
                  </div>
                  <div className="device-ws-modal__row-action">
                    {window.canvasWorkspace?.remoteVps?.pushWorkspaceToDevice && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={rowDisabled}
                        onClick={() => setPushTarget({ id: item.id, name: item.name })}
                      >
                        {copy.pushToBtn}
                      </Button>
                    )}
                    {window.canvasWorkspace?.remoteVps?.pullDeviceWorkspace && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={rowDisabled}
                        onClick={() => void handlePull(item)}
                      >
                        {isPulling ? copy.pulling : copy.pullBtn}
                      </Button>
                    )}
                    {item.mounted ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={rowDisabled}
                        onClick={() => void handleUnmount(item)}
                      >
                        {isBusy ? copy.unmounting : copy.unmountBtn}
                      </Button>
                    ) : (
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={rowDisabled}
                        onClick={() => void handleMount(item)}
                      >
                        {isBusy ? copy.mounting : copy.mountBtn}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <p className="device-ws-modal__note">{copy.unmountNote}</p>
      </div>
      {pushTarget && (
        <PushWorkspaceModal
          open
          workspaceId={pushTarget.id}
          workspaceName={pushTarget.name}
          sourceDeviceId={deviceId}
          sourceDeviceName={deviceName}
          onClose={() => setPushTarget(null)}
        />
      )}
    </Modal>
  );
};

export default DeviceWorkspacesModal;
