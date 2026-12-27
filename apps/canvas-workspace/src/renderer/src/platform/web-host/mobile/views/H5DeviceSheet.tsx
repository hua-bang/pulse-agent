import { useEffect, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { saveWebHostCredentials } from '../../authGate';
import {
  clearPrimaryHost,
  formatPrimaryHostLabel,
  readOwnedHosts,
  readPrimaryHost,
  removeOwnedHost,
  savePrimaryHost,
} from '../../primaryHost';
import {
  normalizeEndpoint,
  WEB_HOST_STORAGE_KEY,
  type WebHostAuthSession,
  type WebHostOwnedDevice,
} from '../../types';
import { useH5EnglishUi, useH5ModalLifecycle } from './useH5ViewHooks';

export interface H5DeviceSheetProps {
  open: boolean;
  session: Pick<WebHostAuthSession, 'endpoint' | 'token' | 'role' | 'workspaceId'>;
  onClose: () => void;
  onConnectDevice: () => void;
  onToast?: (msg: string) => void;
}

function isSameHost(
  a: Pick<WebHostAuthSession, 'endpoint' | 'token'>,
  b: Pick<WebHostOwnedDevice, 'endpoint' | 'token'>,
): boolean {
  return (
    normalizeEndpoint(a.endpoint) === normalizeEndpoint(b.endpoint) &&
    a.token.trim() === b.token.trim()
  );
}

export function H5DeviceSheet({
  open,
  session,
  onClose,
  onConnectDevice,
  onToast,
}: H5DeviceSheetProps) {
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(0);
  const en = useH5EnglishUi();
  useH5ModalLifecycle(open, onClose);

  useEffect(() => {
    if (open) {
      setQuery('');
      setRevision((v) => v + 1);
    }
  }, [open]);

  const isPrimaryAdminSession = session.role === 'admin' && !session.workspaceId;

  const { devices, ownedEndpoints, hasPrimary } = useMemo(() => {
    void revision;
    const owned = readOwnedHosts();
    const ownedSet = new Set(owned.map((host) => normalizeEndpoint(host.endpoint)));
    const activeInList = owned.some((host) => isSameHost(session, host));
    const merged: WebHostOwnedDevice[] =
      activeInList || !isPrimaryAdminSession
        ? owned
        : [
            {
              endpoint: session.endpoint,
              token: session.token,
              label: formatPrimaryHostLabel(session.endpoint),
            },
            ...owned,
          ];
    const q = query.trim().toLowerCase();
    const filtered = !q
      ? merged
      : merged.filter((host) => {
          const label = (host.label || formatPrimaryHostLabel(host.endpoint)).toLowerCase();
          return label.includes(q) || host.endpoint.toLowerCase().includes(q);
        });
    return {
      devices: filtered,
      ownedEndpoints: ownedSet,
      hasPrimary: Boolean(readPrimaryHost()),
    };
  }, [isPrimaryAdminSession, open, query, revision, session]);

  if (!open) return null;

  const handleSelectDevice = (host: WebHostOwnedDevice) => {
    const isSavedOwned = ownedEndpoints.has(normalizeEndpoint(host.endpoint));
    if (!isSavedOwned && !isPrimaryAdminSession) {
      onClose();
      return;
    }
    if (isPrimaryAdminSession && isSameHost(session, host)) {
      onClose();
      return;
    }
    savePrimaryHost(host);
    saveWebHostCredentials(host);
    onClose();
    window.location.reload();
  };

  const handleRemoveDevice = (host: WebHostOwnedDevice, active: boolean) => {
    const remaining = removeOwnedHost(host.endpoint);
    onToast?.(en ? 'Device removed' : '已移除设备');
    if (active) {
      try {
        window.localStorage.removeItem(WEB_HOST_STORAGE_KEY);
      } catch {
        // Ignore storage errors.
      }
      if (remaining.length > 0) {
        savePrimaryHost(remaining[0]);
        saveWebHostCredentials(remaining[0]);
      }
      onClose();
      window.location.reload();
      return;
    }
    if (remaining.length === 0) {
      onClose();
      return;
    }
    setRevision((v) => v + 1);
  };

  const handleUnbindPrimary = () => {
    onClose();
    clearPrimaryHost();
    try {
      window.localStorage.removeItem(WEB_HOST_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
    onToast?.(
      en
        ? 'Primary device unbound; mounted shared workspaces remain saved locally'
        : '已解绑主机器，已挂载的共享工作区仍保留在本机',
    );
    window.location.reload();
  };

  return (
    <div
      className="pulse-h5-modal-backdrop"
      data-h5-devices-sheet
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pulse-h5-devices-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={en ? 'Devices' : '设备'}
      >
        <div className="pulse-h5-devices-handle" aria-hidden="true" />
        <div className="pulse-h5-devices-head">
          <button
            type="button"
            className="pulse-h5-circle-close"
            data-h5-devices-close
            aria-label={en ? 'Close' : '关闭'}
            onClick={onClose}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap="round"
            >
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
          <span className="pulse-h5-devices-title">{en ? 'Devices' : '设备'}</span>
        </div>

        <div className="pulse-h5-pill-search">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={en ? 'Search devices' : '搜索设备'}
            aria-label={en ? 'Search devices' : '搜索设备'}
            autoComplete="off"
          />
        </div>

        <div className="pulse-h5-devices-scroll">
          <div className="pulse-h5-devices-section-label">
            {en ? 'Saved devices' : '已保存设备'}
          </div>
          {devices.length === 0 ? (
            <div className="pulse-h5-inbox-empty">
              {en ? 'No matching devices' : '未找到匹配的设备'}
            </div>
          ) : (
            devices.map((host) => {
              const active =
                session.role === 'admin' && !session.workspaceId && isSameHost(session, host);
              const isCurrentEndpoint = isSameHost(session, host);
              const isSavedOwned = ownedEndpoints.has(normalizeEndpoint(host.endpoint));
              const label = host.label || formatPrimaryHostLabel(host.endpoint);
              const hostAddr = formatPrimaryHostLabel(host.endpoint);
              return (
                <div
                  key={`${host.endpoint}:${host.token.slice(0, 8)}`}
                  className="pulse-h5-device-card-row"
                >
                  <button
                    type="button"
                    className="pulse-h5-device-card"
                    data-h5-device-option={host.endpoint}
                    onClick={() => handleSelectDevice(host)}
                  >
                    <span className="pulse-h5-device-card-main">
                      <span className="pulse-h5-device-card-icon" aria-hidden="true">
                        <svg
                          width="17"
                          height="17"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.9"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <rect x="3" y="4" width="18" height="12" rx="2" />
                          <path d="M2 20h20" />
                        </svg>
                      </span>
                      <span className="pulse-h5-device-card-text">
                        <span className="pulse-h5-device-card-name">{label}</span>
                        <span className="pulse-h5-device-card-sub">
                          {isCurrentEndpoint ? (
                            <span className="pulse-h5-online-dot" aria-hidden="true" />
                          ) : null}
                          <span>
                            {isCurrentEndpoint ? (en ? 'Connected' : '已连接') : hostAddr}
                          </span>
                        </span>
                      </span>
                    </span>
                    {isCurrentEndpoint ? (
                      <span className="pulse-h5-device-check" aria-hidden="true">
                        ✓
                      </span>
                    ) : null}
                  </button>
                  {isSavedOwned ? (
                    <button
                      type="button"
                      className="pulse-h5-device-remove-btn"
                      data-h5-device-remove={host.endpoint}
                      aria-label={en ? `Remove ${label}` : `移除 ${label}`}
                      onClick={() => handleRemoveDevice(host, active)}
                    >
                      {en ? 'Remove' : '移除'}
                    </button>
                  ) : null}
                </div>
              );
            })
          )}

          <button
            type="button"
            className="pulse-h5-device-card"
            data-h5-connect-device
            onClick={() => {
              onClose();
              onConnectDevice();
            }}
          >
            <span className="pulse-h5-device-card-main">
              <span className="pulse-h5-device-card-icon" aria-hidden="true">
                <svg
                  width="17"
                  height="17"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                >
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </span>
              <span className="pulse-h5-device-connect-label">
                {en ? 'Connect a Computer…' : '连接新电脑 / 扫码配对…'}
              </span>
            </span>
          </button>

          {hasPrimary ? (
            <button
              type="button"
              className="pulse-h5-device-unbind-btn"
              data-drawer-unbind-primary
              onClick={handleUnbindPrimary}
            >
              {en ? 'Unbind primary device' : '解绑主机器'}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

let activeDeviceSheetClose: (() => void) | null = null;

/** Mount the unified React Devices bottom sheet from imperative H5 drawer triggers. */
export function mountH5DeviceSheet(opts: Omit<H5DeviceSheetProps, 'open' | 'onClose'>): void {
  const HOST_ID = 'pulse-h5-device-switcher-host';
  activeDeviceSheetClose?.();
  document.getElementById(HOST_ID)?.remove();

  const host = document.createElement('div');
  host.id = HOST_ID;
  document.body.appendChild(host);

  let root: Root | null = createRoot(host);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (activeDeviceSheetClose === close) activeDeviceSheetClose = null;
    const r = root;
    root = null;
    r?.unmount();
    host.remove();
  };
  activeDeviceSheetClose = close;

  flushSync(() => {
    root?.render(<H5DeviceSheet {...opts} open onClose={close} />);
  });
}
