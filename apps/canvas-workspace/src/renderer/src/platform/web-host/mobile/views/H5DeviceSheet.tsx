import { useEffect, useMemo, useState } from 'react';
import { formatPrimaryHostLabel, readOwnedHosts, savePrimaryHost } from '../../primaryHost';
import { saveWebHostCredentials } from '../../authGate';
import { normalizeEndpoint, type WebHostAuthSession, type WebHostOwnedDevice } from '../../types';
import { useH5EnglishUi, useH5ModalLifecycle } from './useH5ViewHooks';

export interface H5DeviceSheetProps {
  open: boolean;
  session: WebHostAuthSession;
  onClose: () => void;
  onConnectDevice: () => void;
}

function isSameHost(
  a: Pick<WebHostAuthSession, 'endpoint' | 'token'>,
  b: WebHostOwnedDevice,
): boolean {
  return (
    normalizeEndpoint(a.endpoint) === normalizeEndpoint(b.endpoint) &&
    a.token.trim() === b.token.trim()
  );
}

export function H5DeviceSheet({ open, session, onClose, onConnectDevice }: H5DeviceSheetProps) {
  const [query, setQuery] = useState('');
  const en = useH5EnglishUi();
  useH5ModalLifecycle(open, onClose);

  useEffect(() => {
    if (open) setQuery('');
  }, [open]);

  const devices = useMemo(() => {
    const owned = readOwnedHosts();
    const activeInList = owned.some((host) => isSameHost(session, host));
    const merged: WebHostOwnedDevice[] = activeInList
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
    if (!q) return merged;
    return merged.filter((host) => {
      const label = (host.label || formatPrimaryHostLabel(host.endpoint)).toLowerCase();
      return label.includes(q) || host.endpoint.toLowerCase().includes(q);
    });
  }, [open, query, session]);

  if (!open) return null;

  const handleSelectDevice = (host: WebHostOwnedDevice) => {
    if (isSameHost(session, host)) {
      onClose();
      return;
    }
    savePrimaryHost(host);
    saveWebHostCredentials(host);
    onClose();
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
              const active = isSameHost(session, host);
              const label = host.label || formatPrimaryHostLabel(host.endpoint);
              const hostAddr = formatPrimaryHostLabel(host.endpoint);
              return (
                <button
                  key={`${host.endpoint}:${host.token.slice(0, 8)}`}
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
                        {active ? (
                          <span className="pulse-h5-online-dot" aria-hidden="true" />
                        ) : null}
                        <span>{active ? (en ? 'Connected' : '已连接') : hostAddr}</span>
                      </span>
                    </span>
                  </span>
                  {active ? (
                    <span className="pulse-h5-device-check" aria-hidden="true">
                      ✓
                    </span>
                  ) : null}
                </button>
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
        </div>
      </div>
    </div>
  );
}
