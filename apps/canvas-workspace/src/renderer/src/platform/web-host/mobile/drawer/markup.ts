import { escapeHtml, H5_ICONS, renderDrawerWorkspaceRows } from '../../mobileCardsRender';
import type { MobileDrawerOptions } from '../../mobileDrawer';
import { h5Copy, isEnglishUi } from '../h5Copy';

export function renderDrawer(opts: MobileDrawerOptions): string {
  const en = isEnglishUi();
  const agent = document.documentElement.dataset.pulseH5Tab === 'chat';
  const wsRows = renderDrawerWorkspaceRows({
    agentLanguage: agent ? (en ? 'en' : 'zh') : undefined,
    workspaces: opts.workspaces,
    folders: opts.folders,
    activeWorkspaceId: opts.activeWorkspaceId,
    isGlobalActive: Boolean(opts.isGlobalActive),
    canRemove: Boolean(opts.onRemoveWorkspace),
    deviceLabels: opts.deviceLabels,
    currentEndpoint: opts.currentEndpoint,
    savedWorkspaces: opts.savedWorkspaces,
  });
  const retryProjects = agent && opts.retryManifest
    ? `<button type="button" class="pulse-h5-drawer-item" data-retry-projects>${h5Copy().manifestRetry}</button>`
    : '';
  const project = opts.isGlobalActive
    ? (opts.globalLabel ?? 'Pulse Agent')
    : opts.workspaces.find((item) => item.id === opts.activeWorkspaceId)?.name;
  const switchLabel = en
    ? agent
      ? 'Switch workspace'
      : 'Switch project'
    : agent
      ? '切换工作区'
      : '切换项目';
  const searchLabel = en ? 'Search chats' : '搜索会话';
  const search = `<input type="search" class="pulse-h5-drawer-search" aria-label="${searchLabel}" placeholder="${searchLabel}" autocomplete="off" />`;
  const today = opts.onToday
    ? `<button type="button" class="pulse-h5-drawer-item" data-drawer-action="today">${en ? 'Today and tasks' : '今日与任务动态'}</button>`
    : '';
  const workspaceActions = `<div class="pulse-h5-drawer-actions">
          ${opts.canCreateWorkspace ? `<button type="button" class="pulse-h5-menu-btn" data-drawer-action="new-ws">${en ? '+ New workspace' : '+ 新建工作区'}</button>` : ''}
          <button type="button" class="pulse-h5-menu-btn" data-drawer-action="join-ws">${en ? 'Join shared' : '加入分享'}</button>
        </div>`;
  const online = en ? `${opts.peerCount} online` : `${opts.peerCount} 人在线`;
  const settings = en ? 'Connection and settings' : '连接与设置';
  const footer = agent
    ? `
    <details class="pulse-h5-connections">
      <summary>
        ${en ? 'Devices and settings' : '设备与设置'}
        <small>${online}</small>${H5_ICONS.chevronDown}
      </summary>
      ${opts.primaryHostHtml ?? ''}
      <button type="button" class="pulse-h5-drawer-item" data-drawer-action="more">${settings}</button>
    </details>`
    : `
    ${opts.primaryHostHtml ?? ''}
    ${workspaceActions}
    <div class="pulse-h5-drawer-meta">
      <span>${online}</span>
      <button type="button" class="pulse-h5-ws-action" data-drawer-action="more">${settings}</button>
    </div>`;
  const globalShortcut = opts.usesGlobalChat
    ? `<button type="button" class="pulse-h5-drawer-item pulse-h5-drawer-item--global${opts.isGlobalActive ? ' is-active' : ''}" data-drawer-action="global"${opts.isGlobalActive ? ' aria-current="true"' : ''}><span class="pulse-h5-drawer-item-inner"><img src="/icon.png" class="pulse-h5-drawer-item-logo" alt="" draggable="false" /><span>${escapeHtml(opts.globalLabel ?? 'Pulse Agent')}</span></span></button>`
    : '';
  return `
    <div class="pulse-h5-drawer" role="dialog" aria-label="${en ? 'Chats and workspaces' : '会话与工作区'}">
      <div class="pulse-h5-drawer-head">
        <button type="button" class="pulse-h5-project-picker" data-drawer-projects aria-expanded="false"
          aria-controls="pulse-h5-projects" aria-label="${switchLabel} · ${escapeHtml(project || switchLabel)}">
          <span>${escapeHtml(project || switchLabel)}</span><span aria-hidden="true">${agent ? H5_ICONS.chevronDown : '⌄'}</span>
        </button>
        ${agent && opts.onRemoveWorkspace && opts.workspaces.length && !retryProjects
          ? `<button type="button" data-edit-workspaces aria-pressed="false" hidden>${en ? 'Edit' : '编辑'}</button>`
          : ''}
        <button type="button" class="pulse-h5-sheet-close" data-drawer-close aria-label="${en ? 'Close' : '关闭'}">${H5_ICONS.close}</button>
      </div>
      ${
        opts.onNewChat
          ? `
        <div class="pulse-h5-drawer-tools">${search}
          <button type="button" data-drawer-new aria-label="${h5Copy().newChat}">${H5_ICONS.plus}</button>
        </div>`
          : search
      }
      <div class="pulse-h5-drawer-section">
        ${agent ? globalShortcut : ''}
        <div class="pulse-h5-recent"></div>
      </div>
      <div class="pulse-h5-drawer-section" id="pulse-h5-projects" hidden>
        ${globalShortcut}
        ${agent ? '' : today}
        ${agent ? '' : `<div class="pulse-h5-drawer-label">${en ? 'Workspaces' : '工作区'}</div>`}
        <div class="pulse-h5-drawer-list">${retryProjects || wsRows}</div>
        ${agent ? `<div class="pulse-h5-drawer-empty" data-no-workspaces role="status" hidden>${h5Copy().noMatch}</div>` : ''}
        ${agent ? workspaceActions : ''}
      </div>
      <div class="pulse-h5-drawer-foot">${footer}</div>
    </div>
  `;
}
