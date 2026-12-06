import { WEB_HOST_STORAGE_KEY, type WebHostAuthSession, type WebHostOwnedDevice, type WebHostStoredCredentials } from '../types';

export interface DeviceSwitcherSheetDeps {
  session: Pick<WebHostAuthSession, 'endpoint' | 'token' | 'role' | 'workspaceId'>;
  readOwnedHosts: () => WebHostOwnedDevice[];
  readPrimaryHost: () => WebHostStoredCredentials | null;
  savePrimaryHost: (creds: WebHostStoredCredentials & { label?: string }) => void;
  clearPrimaryHost: () => void;
  removeOwnedHost: (endpoint: string) => WebHostOwnedDevice[];
  saveActiveCreds: (creds: WebHostStoredCredentials) => void;
  formatLabel: (endpoint: string) => string;
  isSameCred: (
    a: Pick<WebHostStoredCredentials, 'endpoint' | 'token'>,
    b: Pick<WebHostStoredCredentials, 'endpoint' | 'token'>,
  ) => boolean;
  onAddDevice: () => void;
  onToast: (msg: string) => void;
}

/** Open a minimalist bottom sheet to switch between saved owned devices (Mac / VPS). */
export function openDeviceSwitcherSheet(deps: DeviceSwitcherSheetDeps): void {
  const SHEET_ID = 'pulse-h5-device-switcher-sheet';
  document.getElementById(SHEET_ID)?.remove();

  const backdrop = document.createElement('div');
  backdrop.id = SHEET_ID;
  backdrop.className = 'pulse-h5-sheet-backdrop is-open';

  const sheet = document.createElement('div');
  sheet.className = 'pulse-h5-sheet is-open';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', '主主机管理');

  const handle = document.createElement('div');
  handle.className = 'pulse-h5-sheet-handle';

  const head = document.createElement('div');
  head.className = 'pulse-h5-sheet-head';
  const title = document.createElement('span');
  title.className = 'pulse-h5-sheet-title';
  title.textContent = '主主机管理';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'pulse-h5-sheet-close';
  closeBtn.setAttribute('aria-label', '关闭');
  closeBtn.textContent = '✕';
  head.append(title, closeBtn);

  const listEl = document.createElement('div');
  listEl.className = 'pulse-h5-device-list';

  const actionsEl = document.createElement('div');
  actionsEl.className = 'pulse-h5-device-sheet-actions';

  const close = () => backdrop.remove();
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  closeBtn.addEventListener('click', close);

  const renderList = () => {
    listEl.replaceChildren();
    const hosts = deps.readOwnedHosts();
    for (const host of hosts) {
      const isActive =
        deps.session.role === 'admin' && !deps.session.workspaceId && deps.isSameCred(deps.session, host);
      const row = document.createElement('div');
      row.className = `pulse-h5-device-item${isActive ? ' is-active' : ''}`;

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'pulse-h5-device-item__select';

      const nameEl = document.createElement('span');
      nameEl.className = 'pulse-h5-device-item__name';
      const dot = document.createElement('span');
      dot.className = 'pulse-h5-dot';
      const labelSpan = document.createElement('span');
      labelSpan.textContent = host.label || deps.formatLabel(host.endpoint);
      nameEl.append(dot, labelSpan);
      if (isActive) {
        const badge = document.createElement('span');
        badge.className = 'pulse-h5-primary-sync';
        badge.textContent = '主主机';
        nameEl.append(badge);
      }

      const hostEl = document.createElement('span');
      hostEl.className = 'pulse-h5-device-item__host';
      hostEl.textContent = isActive ? deps.formatLabel(host.endpoint) : `${deps.formatLabel(host.endpoint)} · 点击设为主机`;

      selectBtn.append(nameEl, hostEl);
      selectBtn.addEventListener('click', () => {
        deps.savePrimaryHost(host);
        deps.saveActiveCreds(host);
        close();
        window.location.reload();
      });

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'pulse-h5-device-item__remove';
      removeBtn.textContent = '移除';
      removeBtn.addEventListener('click', () => {
        const remaining = deps.removeOwnedHost(host.endpoint);
        deps.onToast('已移除设备');
        if (isActive) {
          try {
            window.localStorage.removeItem(WEB_HOST_STORAGE_KEY);
          } catch {
            // Ignore storage errors.
          }
          if (remaining.length > 0) {
            deps.savePrimaryHost(remaining[0]);
            deps.saveActiveCreds(remaining[0]);
          }
          close();
          window.location.reload();
          return;
        }
        if (remaining.length === 0) {
          close();
          return;
        }
        renderList();
      });

      row.append(selectBtn, removeBtn);
      listEl.append(row);
    }
  };
  renderList();

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'pulse-h5-bind-submit';
  addBtn.textContent = '更换主机器（扫码 / 粘贴配对链接）';
  addBtn.addEventListener('click', () => {
    close();
    deps.onAddDevice();
  });
  actionsEl.append(addBtn);

  if (deps.readPrimaryHost()) {
    const unbindBtn = document.createElement('button');
    unbindBtn.type = 'button';
    unbindBtn.className = 'pulse-h5-primary-btn';
    unbindBtn.setAttribute('data-drawer-unbind-primary', '');
    unbindBtn.textContent = '解绑主机器';
    unbindBtn.addEventListener('click', () => {
      close();
      deps.clearPrimaryHost();
      try {
        window.localStorage.removeItem(WEB_HOST_STORAGE_KEY);
      } catch {
        // Ignore storage errors.
      }
      deps.onToast('已解绑主机器，已挂载的共享工作区仍保留在本机');
      window.location.reload();
    });
    actionsEl.append(unbindBtn);
  }

  sheet.append(handle, head, listEl, actionsEl);
  backdrop.append(sheet);
  document.body.appendChild(backdrop);
}
