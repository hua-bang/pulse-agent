import { useRef, useState } from 'react';
import type {
  DevicePairingTarget,
  OwnedSshDeviceSummary,
} from '../../../../../../shared/api/remote-vps';
import {
  CheckIcon,
  CopyIcon,
  MoreIcon,
  RefreshIcon,
  TrashIcon,
} from '../../../../components/icons';
import {
  Button,
  FieldRow,
  Popover,
  SectionHeader,
  SegmentedControl,
  TextField,
} from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { devicesCopy } from './devicesCopy';

interface DevicesRemoteServersCardProps {
  loading: boolean;
  sshServers: OwnedSshDeviceSummary[];
  discoveredSshHosts: string[];
  busyHost: string | null;
  copiedLinkKey: string | null;
  onRefresh: () => void;
  onConnectSsh: (sshHost: string) => void;
  onUpgradeSsh: (sshHost: string) => void;
  onRemoveServer: (server: OwnedSshDeviceSummary) => void;
  onAddDirectVps: (input: {
    endpoint?: string;
    token?: string;
    pairingUrl?: string;
    label?: string;
  }) => Promise<boolean>;
  onOpenQr: (deviceName: string, target: DevicePairingTarget) => void;
  onCopyLink: (key: string, target: DevicePairingTarget) => void;
  onOpenWorkspaces: (deviceId: string, deviceName: string) => void;
}

type AddDeviceMode = 'link' | 'manual';

interface DeviceServerRowProps {
  server: OwnedSshDeviceSummary;
  isBusy: boolean;
  isCopied: boolean;
  copy: ReturnType<typeof devicesCopy>;
  onUpgradeSsh: (sshHost: string) => void;
  onRemoveServer: (server: OwnedSshDeviceSummary) => void;
  onOpenQr: (deviceName: string, target: DevicePairingTarget) => void;
  onCopyLink: (key: string, target: DevicePairingTarget) => void;
  onOpenWorkspaces: (deviceId: string, deviceName: string) => void;
}

const DeviceServerRow = ({
  server,
  isBusy,
  isCopied,
  copy,
  onUpgradeSsh,
  onRemoveServer,
  onOpenQr,
  onCopyLink,
  onOpenWorkspaces,
}: DeviceServerRowProps) => {
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  const displayName = server.label || server.sshHost || server.endpoint || server.id;
  const inUse = server.workspaceCount > 0;
  const hasUpdate = Boolean(server.outdatedDaemon && server.sshHost);
  const target: DevicePairingTarget = {
    kind: server.connectionKind === 'direct' ? 'direct' : 'ssh',
    ...(server.sshHost ? { sshHost: server.sshHost } : {}),
    deviceId: server.id,
  };
  const metaParts = [
    server.tailscaleUrl || server.endpoint || `ssh://${server.sshHost}`,
    server.version ? `v${server.version}` : null,
  ].filter(Boolean);

  return (
    <div className="devices-row">
      <div className="devices-row__main">
        <span
          className={`devices-status-dot${server.online ? ' is-online' : ' is-offline'}`}
          aria-hidden="true"
        />
        <div className="devices-row__copy">
          <div className="devices-row__title">
            <span className="devices-row__name">{displayName}</span>
            <span className="devices-kind-badge">
              {server.connectionKind === 'direct' ? copy.remote.badgeDirect : copy.remote.badgeSsh}
            </span>
            {hasUpdate && (
              <span className="devices-update-badge">
                {isBusy ? copy.ssh.working : copy.remote.updateBadge}
              </span>
            )}
          </div>
          <div className="devices-row__meta">
            {server.online ? metaParts.join(' · ') : server.lastError || copy.remote.offline}
          </div>
        </div>
      </div>

      <div className="devices-row__actions">
        <Button
          variant="secondary"
          size="sm"
          disabled={!server.online || isBusy}
          onClick={() => onOpenWorkspaces(server.id, displayName)}
        >
          {inUse ? copy.remote.workspacesBtnWithCount(server.workspaceCount) : copy.remote.workspacesBtn}
        </Button>

        <div className="devices-row__more-wrap">
          <Button
            ref={moreBtnRef}
            variant="icon"
            size="md"
            aria-label={`${copy.remote.moreActions}: ${displayName}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={isBusy}
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            <MoreIcon size={15} />
          </Button>
          {hasUpdate && !isBusy && <span className="devices-row__more-dot" aria-hidden="true" />}
        </div>
      </div>

      {menuOpen && (
        <Popover
          anchorRef={moreBtnRef}
          placement="bottom"
          align="end"
          gap={4}
          ariaLabel={copy.remote.moreActions}
          className="context-menu context-menu--in-dock devices-row-menu"
          onClose={() => setMenuOpen(false)}
        >
          {hasUpdate && server.sshHost && (
            <Button
              size="sm"
              className="context-menu-item devices-row-menu__item is-accent"
              role="menuitem"
              disabled={isBusy}
              onClick={() => {
                setMenuOpen(false);
                onUpgradeSsh(server.sshHost);
              }}
            >
              <RefreshIcon size={13} />
              <span className="devices-row-menu__text">{copy.ssh.upgradeBtn}</span>
            </Button>
          )}
          <Button
            size="sm"
            className="context-menu-item devices-row-menu__item"
            role="menuitem"
            disabled={!server.online || isBusy}
            onClick={() => {
              setMenuOpen(false);
              onOpenQr(displayName, target);
            }}
          >
            <span className="devices-row-menu__text">{copy.remote.scanQr}</span>
          </Button>
          <Button
            size="sm"
            className="context-menu-item devices-row-menu__item"
            role="menuitem"
            disabled={!server.online || isBusy}
            onClick={() => {
              setMenuOpen(false);
              onCopyLink(server.id, target);
            }}
          >
            {isCopied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            <span className="devices-row-menu__text">
              {isCopied ? copy.remote.copiedLink : copy.remote.copyLinkBtn}
            </span>
          </Button>
          <div className="context-menu-separator" role="separator" />
          <Button
            size="sm"
            className="context-menu-item context-menu-item--danger devices-row-menu__item"
            role="menuitem"
            disabled={isBusy || inUse}
            title={inUse ? copy.remote.removeInUseTitle(server.workspaceCount) : undefined}
            onClick={() => {
              setMenuOpen(false);
              onRemoveServer(server);
            }}
          >
            <TrashIcon size={13} />
            <span className="context-menu-label">
              <strong>{copy.remote.removeBtn}</strong>
              {inUse && <small>{copy.remote.removeInUseTitle(server.workspaceCount)}</small>}
            </span>
          </Button>
        </Popover>
      )}
    </div>
  );
};

export const DevicesRemoteServersCard = ({
  loading,
  sshServers,
  discoveredSshHosts,
  busyHost,
  copiedLinkKey,
  onRefresh,
  onConnectSsh,
  onUpgradeSsh,
  onRemoveServer,
  onAddDirectVps,
  onOpenQr,
  onCopyLink,
  onOpenWorkspaces,
}: DevicesRemoteServersCardProps) => {
  const { language } = useI18n();
  const copy = devicesCopy(language);
  const [showDirectForm, setShowDirectForm] = useState(false);
  const [addMode, setAddMode] = useState<AddDeviceMode>('link');
  const [pairingUrl, setPairingUrl] = useState('');
  const [directEndpoint, setDirectEndpoint] = useState('');
  const [directToken, setDirectToken] = useState('');
  const [directLabel, setDirectLabel] = useState('');
  const [addingDirect, setAddingDirect] = useState(false);

  const canSubmit =
    addMode === 'link'
      ? Boolean(pairingUrl.trim())
      : Boolean(directEndpoint.trim() && directToken.trim());

  const handleSubmitDirect = async () => {
    setAddingDirect(true);
    try {
      const ok = await onAddDirectVps(
        addMode === 'link'
          ? { pairingUrl: pairingUrl.trim(), label: directLabel.trim() || undefined }
          : {
              endpoint: directEndpoint.trim(),
              token: directToken.trim(),
              label: directLabel.trim() || undefined,
            },
      );
      if (ok) {
        setPairingUrl('');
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
        <SectionHeader title={copy.remote.title} description={copy.remote.description} />
        <div className="devices-card__header-actions">
          <Button
            variant="icon"
            size="md"
            disabled={loading}
            aria-label={loading ? copy.remote.scanning : copy.remote.rescanSsh}
            title={loading ? copy.remote.scanning : copy.remote.rescanSsh}
            onClick={onRefresh}
          >
            <RefreshIcon size={14} />
          </Button>
          <Button
            variant={showDirectForm ? 'secondary' : 'primary'}
            size="sm"
            onClick={() => setShowDirectForm((prev) => !prev)}
          >
            {showDirectForm ? copy.direct.cancelBtn : copy.direct.openBtn}
          </Button>
        </div>
      </div>

      {showDirectForm && (
        <div className="devices-direct-form">
          <div className="devices-direct-form__mode">
            <SegmentedControl
              value={addMode}
              onChange={(val) => setAddMode(val as AddDeviceMode)}
              options={[
                { id: 'link', label: copy.direct.modeLink },
                { id: 'manual', label: copy.direct.modeManual },
              ]}
              ariaLabel={copy.direct.openBtn}
            />
          </div>

          {addMode === 'link' ? (
            <FieldRow label={copy.direct.pairingLabel} hint={copy.direct.pairingHint}>
              <TextField
                value={pairingUrl}
                onChange={(e) => setPairingUrl(e.target.value)}
                placeholder={copy.direct.pairingPlaceholder}
              />
            </FieldRow>
          ) : (
            <>
              <FieldRow label={copy.direct.endpointLabel} hint={copy.direct.endpointHint}>
                <TextField
                  value={directEndpoint}
                  onChange={(e) => setDirectEndpoint(e.target.value)}
                  placeholder="https://my-vps.tail1234.ts.net"
                />
              </FieldRow>
              <FieldRow label={copy.direct.tokenLabel}>
                <TextField
                  type="password"
                  value={directToken}
                  onChange={(e) => setDirectToken(e.target.value)}
                  placeholder="PULSE_VPS_TOKEN"
                />
              </FieldRow>
            </>
          )}

          <FieldRow label={copy.direct.nameLabel}>
            <TextField
              value={directLabel}
              onChange={(e) => setDirectLabel(e.target.value)}
              placeholder={copy.direct.namePlaceholder}
            />
          </FieldRow>
          <div className="devices-direct-form__actions">
            <Button
              variant="primary"
              size="sm"
              disabled={!canSubmit || addingDirect}
              onClick={() => void handleSubmitDirect()}
            >
              {addingDirect ? copy.direct.adding : copy.direct.submitBtn}
            </Button>
          </div>
        </div>
      )}

      {sshServers.length > 0 && (
        <div className="devices-list">
          {sshServers.map((server) => (
            <DeviceServerRow
              key={server.id}
              server={server}
              isBusy={busyHost === server.id || busyHost === server.sshHost}
              isCopied={copiedLinkKey === server.id}
              copy={copy}
              onUpgradeSsh={onUpgradeSsh}
              onRemoveServer={onRemoveServer}
              onOpenQr={onOpenQr}
              onCopyLink={onCopyLink}
              onOpenWorkspaces={onOpenWorkspaces}
            />
          ))}
        </div>
      )}

      {discoveredSshHosts.length > 0 && (
        <div className="devices-discovered">
          <div className="devices-subheading">{copy.ssh.discoveredTitle}</div>
          <div className="devices-list is-discovered">
            {discoveredSshHosts.map((host) => {
              const isBusy = busyHost === host;
              return (
                <div key={host} className="devices-row">
                  <div className="devices-row__main">
                    <span className="devices-status-dot is-idle" aria-hidden="true" />
                    <div className="devices-row__copy">
                      <div className="devices-row__title">{host}</div>
                      <div className="devices-row__meta">{copy.ssh.discoveredMeta}</div>
                    </div>
                  </div>
                  <div className="devices-row__actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isBusy}
                      onClick={() => onConnectSsh(host)}
                    >
                      {isBusy ? copy.ssh.connecting : copy.ssh.connectBtn}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!loading && sshServers.length === 0 && discoveredSshHosts.length === 0 && (
        <div className="devices-empty">{copy.remote.empty}</div>
      )}

      <p className="devices-ownership-note">{copy.ownershipNote}</p>
    </div>
  );
};
