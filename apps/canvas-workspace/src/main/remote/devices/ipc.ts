import { ipcMain } from 'electron';
import type { PulseStorage } from '@pulse-coder/storage';

export interface OwnedDevicesIpcDeps {
  getLocalStorage: () => Promise<PulseStorage | null>;
}

let registered = false;

export function setupOwnedDevicesIpc(deps: OwnedDevicesIpcDeps): void {
  if (registered) return;
  registered = true;

  ipcMain.handle('remote-vps:listOwnedDevices', async () => {
    try {
      const { listOwnedDevices } = await import('./index');
      return await listOwnedDevices();
    } catch (error) {
      return {
        ok: false,
        localHost: {
          ok: false,
          running: false,
          port: 4770,
          lanIp: '127.0.0.1',
          endpoint: 'http://127.0.0.1:4770',
          localUrl: 'http://127.0.0.1:4770',
        },
        sshServers: [],
        discoveredSshHosts: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  ipcMain.handle('remote-vps:connectSshDevice', async (_event, payload: { sshHost: string }) => {
    const { connectOrUpgradeSshDevice } = await import('./index');
    return connectOrUpgradeSshDevice(payload?.sshHost ?? '');
  });

  ipcMain.handle(
    'remote-vps:addDirectDevice',
    async (
      _event,
      payload: { endpoint?: string; token?: string; pairingUrl?: string; label?: string },
    ) => {
      const { addDirectAdminDevice } = await import('./index');
      return addDirectAdminDevice(payload ?? {});
    },
  );

  ipcMain.handle('remote-vps:upgradeSshDevice', async (_event, payload: { sshHost: string }) => {
    const { connectOrUpgradeSshDevice } = await import('./index');
    return connectOrUpgradeSshDevice(payload?.sshHost ?? '');
  });

  ipcMain.handle(
    'remote-vps:removeSshDevice',
    async (_event, payload: { deviceId?: string; sshHost?: string }) => {
      try {
        const { removeOwnedSshDevice } = await import('./index');
        return removeOwnedSshDevice(payload?.deviceId ?? payload?.sshHost ?? '');
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    'remote-vps:listDeviceWorkspaces',
    async (_event, payload: { deviceId?: string }) => {
      const { listOwnedDeviceWorkspaces } = await import('./mount');
      return listOwnedDeviceWorkspaces(payload?.deviceId ?? '');
    },
  );

  ipcMain.handle(
    'remote-vps:mountDeviceWorkspace',
    async (
      _event,
      payload: {
        deviceId: string;
        remoteWorkspaceId: string;
        name?: string;
        rootFolder?: string;
      },
    ) => {
      const { mountOwnedDeviceWorkspace } = await import('./mount');
      return mountOwnedDeviceWorkspace(payload);
    },
  );

  ipcMain.handle(
    'remote-vps:unmountDeviceWorkspace',
    async (_event, payload: { localWorkspaceId?: string }) => {
      const { unmountOwnedDeviceWorkspace } = await import('./mount');
      return unmountOwnedDeviceWorkspace(payload?.localWorkspaceId ?? '');
    },
  );

  ipcMain.handle(
    'remote-vps:pushWorkspaceToDevice',
    async (
      _event,
      payload: {
        localWorkspaceId?: string;
        sourceDeviceId?: string;
        sourceWorkspaceId?: string;
        deviceId: string;
        name?: string;
        remoteWorkspaceId?: string;
        targetRootFolder?: string;
        switchMountToTarget?: boolean;
      },
    ) => {
      const localStorage = await deps.getLocalStorage();
      const { pushWorkspaceToOwnedDevice } = await import('./transfer');
      return pushWorkspaceToOwnedDevice(payload, { localStorage });
    },
  );

  ipcMain.handle(
    'remote-vps:pullDeviceWorkspace',
    async (
      _event,
      payload: {
        deviceId: string;
        remoteWorkspaceId: string;
        name?: string;
      },
    ) => {
      const localStorage = await deps.getLocalStorage();
      if (!localStorage) {
        return { ok: false, error: 'Local SQLite storage is not active.' };
      }
      const { pullWorkspaceFromOwnedDevice } = await import('./transfer');
      return pullWorkspaceFromOwnedDevice(payload, { localStorage });
    },
  );

  ipcMain.handle(
    'remote-vps:createDevicePairing',
    async (_event, payload: { kind: 'local' | 'ssh' | 'direct'; sshHost?: string; deviceId?: string }) => {
      const { createDevicePairing } = await import('./pairing');
      return createDevicePairing(payload);
    },
  );

  ipcMain.handle(
    'remote-vps:getDevicePairingStatus',
    async (
      _event,
      payload: {
        target: { kind: 'local' | 'ssh' | 'direct'; sshHost?: string; deviceId?: string };
        code: string;
      },
    ) => {
      const { getDevicePairingStatus } = await import('./pairing');
      return getDevicePairingStatus(payload.target, payload.code);
    },
  );
}
