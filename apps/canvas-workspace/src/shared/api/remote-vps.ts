import type { ConversationSendInput } from '../conversation-runtime';

export type RemoteVpsShareRole = 'viewer' | 'editor' | 'collaborator';

export interface RemoteVpsWorkspaceConfigDto {
  kind: 'vps';
  endpoint?: string;
  sshHost?: string;
  sshPort?: number;
  remotePort?: number;
  token?: string;
  tokenEnv?: string;
  remoteWorkspaceId?: string;
  cwd?: string;
  storage?: 'vps' | 'local';
  runtime?: 'vps' | 'local';
  chatRuntime?: 'vps' | 'local';
  autoBootstrap?: boolean;
  shareRole?: RemoteVpsShareRole;
  shareLabel?: string;
  allowCapabilityRelay?: boolean;
}

export interface RemoteVpsShareSummary {
  id: string;
  workspaceId: string;
  role: RemoteVpsShareRole;
  label?: string;
  createdAt: number;
  expiresAt?: number;
  lastUsedAt?: number;
  tokenPreview: string;
}

export interface RemoteVpsTestResult {
  ok: boolean;
  version?: string;
  generation?: string;
  bundleHash?: string;
  tailscaleUrl?: string;
  uploaded?: boolean;
  installedDeps?: boolean;
  restarted?: boolean;
  token?: string;
  error?: string;
}

export interface RemoteVpsStatusResult {
  ok: boolean;
  connected: boolean;
  version?: string;
  bundleHash?: string;
  outdatedDaemon?: boolean;
  tailscaleUrl?: string;
  onlineClients?: number;
  role?: string;
  error?: string;
}

export interface RemoteVpsMigrateResult {
  ok: boolean;
  migrated?: boolean;
  remoteWorkspaceId?: string;
  canvasRevision?: number;
  conversationCount?: number;
  uploadedFiles?: number;
  error?: string;
}

export interface RemoteVpsDirEntry {
  name: string;
  path: string;
  hidden: boolean;
}

export interface RemoteVpsListDirsResult {
  ok: boolean;
  path?: string;
  parent?: string | null;
  home?: string;
  entries?: RemoteVpsDirEntry[];
  error?: string;
}

export interface RemoteVpsPresencePeer {
  clientId: string;
  name: string;
  role: string;
  activeNodeId?: string;
  viewport?: { x: number; y: number; scale: number };
  chatStream?: { conversationId: string; text: string };
  updatedAt: number;
  self?: boolean;
}

export interface RemoteVpsChatRoomToolPreview {
  id: number;
  toolCallId?: string;
  name: string;
  status: 'running' | 'succeeded' | 'failed';
  args?: Record<string, unknown>;
  result?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface RemoteVpsChatRoomActiveTurn {
  clientId: string;
  senderName: string;
  conversationId: string;
  desktopRunId?: string;
  /** Set when the daemon runs the turn; surfaces can attach to its live stream. */
  runId?: string;
  prompt?: string;
  text: string;
  toolName?: string;
  tools?: RemoteVpsChatRoomToolPreview[];
  contentBlocks?: import('./agent-chat').AgentChatContentBlock[];
  startedAt: number;
  updatedAt: number;
  self?: boolean;
}

export interface RemoteVpsChatRoomQueuedItem {
  /** Private payload returned only to the claiming desktop. */
  input?: ConversationSendInput;
  /** The daemon dispatches these items itself. */
  runId?: string;
  id: string;
  clientId: string;
  senderName: string;
  message: string;
  createdAt: number;
  self?: boolean;
}

export interface RemoteVpsChatRoomEvent {
  /** Workspace-wide reconnect marker. Fetch the current room even if its stream is idle. */
  reconnected?: true;
  workspaceId: string;
  conversationId: string;
  activeTurn: RemoteVpsChatRoomActiveTurn | null;
  queue: RemoteVpsChatRoomQueuedItem[];
  typingPeers?: string[];
  turnEnded?: boolean;
  endedBySelf?: boolean;
}

export interface LocalHostStatusResult {
  ok: boolean;
  running: boolean;
  port: number;
  lanIp: string;
  endpoint: string;
  localUrl: string;
  publicUrl?: string;
  token?: string;
  webServed?: boolean;
  autoStart?: boolean;
  preventSleepActive?: boolean;
  defaultRemoteVps?: RemoteVpsWorkspaceConfigDto;
  error?: string;
}

export interface OwnedDeviceWorkspaceItem {
  id: string;
  name: string;
  folderId?: string;
  rootFolder?: string;
  mounted: boolean;
  localWorkspaceId?: string;
}

export interface OwnedDeviceWorkspacesResult {
  ok: boolean;
  deviceId?: string;
  workspaces?: OwnedDeviceWorkspaceItem[];
  error?: string;
}

export interface OwnedSshDeviceSummary {
  id: string;
  connectionKind?: 'ssh' | 'direct';
  label?: string;
  sshHost: string;
  sshPort?: number;
  remotePort: number;
  endpoint?: string;
  tailscaleUrl?: string;
  online: boolean;
  version?: string;
  bundleHash?: string;
  outdatedDaemon?: boolean;
  workspaceCount: number;
  lastError?: string;
}

export interface OwnedDevicesSnapshot {
  ok: boolean;
  localHost: LocalHostStatusResult;
  sshServers: OwnedSshDeviceSummary[];
  discoveredSshHosts: string[];
  error?: string;
}

export interface DevicePairingTarget {
  kind: 'local' | 'ssh' | 'direct';
  sshHost?: string;
  deviceId?: string;
}

export interface DevicePairingCreateResult {
  ok: boolean;
  code?: string;
  expiresAt?: number;
  ttlMs?: number;
  qrUrl?: string;
  lanUrl?: string;
  tailscaleUrl?: string;
  endpoint?: string;
  error?: string;
}

export interface DevicePairingStatusResult {
  ok: boolean;
  state?: 'pending' | 'consumed' | 'expired';
  expiresAt?: number;
  consumedAt?: number;
  clientLabel?: string;
  error?: string;
}

export interface PushDeviceWorkspaceResult {
  ok: boolean;
  deviceId?: string;
  remoteWorkspaceId?: string;
  workspaceName?: string;
  uploadedFiles?: number;
  conversationCount?: number;
  canvasRevision?: number;
  switchedMount?: boolean;
  error?: string;
}

export interface PullDeviceWorkspaceResult {
  ok: boolean;
  deviceId?: string;
  localWorkspaceId?: string;
  workspaceName?: string;
  downloadedFiles?: number;
  conversationCount?: number;
  canvasRevision?: number;
  error?: string;
}

export interface RemoteVpsApi {
  listSshHosts: () => Promise<{ ok: boolean; hosts: string[] }>;
  getLocalHostStatus?: () => Promise<LocalHostStatusResult>;
  startLocalHost?: (options?: { port?: number }) => Promise<LocalHostStatusResult>;
  stopLocalHost?: () => Promise<{ ok: boolean; error?: string }>;
  setLocalHostPublicUrl?: (publicUrl: string) => Promise<LocalHostStatusResult>;
  listOwnedDevices?: () => Promise<OwnedDevicesSnapshot>;
  connectSshDevice?: (
    sshHost: string,
  ) => Promise<{ ok: boolean; device?: OwnedSshDeviceSummary; error?: string }>;
  addDirectDevice?: (options: {
    endpoint?: string;
    token?: string;
    pairingUrl?: string;
    label?: string;
  }) => Promise<{ ok: boolean; device?: OwnedSshDeviceSummary; error?: string }>;
  upgradeSshDevice?: (
    sshHost: string,
  ) => Promise<{ ok: boolean; device?: OwnedSshDeviceSummary; error?: string }>;
  removeSshDevice?: (
    deviceId: string,
  ) => Promise<{ ok: boolean; removed?: boolean; error?: string }>;
  listDeviceWorkspaces?: (deviceId: string) => Promise<OwnedDeviceWorkspacesResult>;
  mountDeviceWorkspace?: (options: {
    deviceId: string;
    remoteWorkspaceId: string;
    name?: string;
    rootFolder?: string;
  }) => Promise<{ ok: boolean; localWorkspaceId?: string; error?: string }>;
  unmountDeviceWorkspace?: (localWorkspaceId: string) => Promise<{ ok: boolean; error?: string }>;
  pushWorkspaceToDevice?: (options: {
    localWorkspaceId?: string;
    sourceDeviceId?: string;
    sourceWorkspaceId?: string;
    deviceId: string;
    name?: string;
    remoteWorkspaceId?: string;
    targetRootFolder?: string;
    switchMountToTarget?: boolean;
  }) => Promise<PushDeviceWorkspaceResult>;
  pullDeviceWorkspace?: (options: {
    deviceId: string;
    remoteWorkspaceId: string;
    name?: string;
  }) => Promise<PullDeviceWorkspaceResult>;
  createDevicePairing?: (target: DevicePairingTarget) => Promise<DevicePairingCreateResult>;
  getDevicePairingStatus?: (
    target: DevicePairingTarget,
    code: string,
  ) => Promise<DevicePairingStatusResult>;
  getConfig: (
    workspaceId: string,
  ) => Promise<{ ok: boolean; config: RemoteVpsWorkspaceConfigDto | null }>;
  getStatus: (workspaceId: string) => Promise<RemoteVpsStatusResult>;
  saveConfig: (
    workspaceId: string,
    config: RemoteVpsWorkspaceConfigDto,
  ) => Promise<{ ok: boolean; error?: string }>;
  removeConfig: (
    workspaceId: string,
  ) => Promise<{ ok: boolean; removed?: boolean; error?: string }>;
  testAndBootstrap: (
    workspaceId: string,
    config: RemoteVpsWorkspaceConfigDto,
  ) => Promise<RemoteVpsTestResult>;
  migrateLocal: (
    workspaceId: string,
    config: RemoteVpsWorkspaceConfigDto,
    options?: { onlyIfRemoteEmpty?: boolean },
  ) => Promise<RemoteVpsMigrateResult>;
  readWorkspaceDoc: (
    workspaceId: string,
    cwd?: string,
  ) => Promise<{ ok: boolean; exists?: boolean; content?: string | null; path?: string; error?: string }>;
  writeWorkspaceDoc: (
    workspaceId: string,
    content: string,
    cwd?: string,
  ) => Promise<{ ok: boolean; path?: string; error?: string }>;
  listDirs: (
    workspaceId: string,
    dirPath?: string,
    options?: { showHidden?: boolean; config?: RemoteVpsWorkspaceConfigDto },
  ) => Promise<RemoteVpsListDirsResult>;
  listShares: (
    workspaceId: string,
  ) => Promise<{ ok: boolean; shares?: RemoteVpsShareSummary[]; error?: string }>;
  createShare: (
    workspaceId: string,
    options: {
      role: RemoteVpsShareRole;
      label?: string;
      expiresInHours?: number;
      publicEndpoint?: string;
      workspaceName?: string;
    },
  ) => Promise<{
    ok: boolean;
    inviteCode?: string;
    share?: RemoteVpsShareSummary & { token: string };
    error?: string;
  }>;
  revokeShare: (
    workspaceId: string,
    shareId: string,
  ) => Promise<{ ok: boolean; revoked?: boolean; error?: string }>;
  joinShare: (
    workspaceId: string,
    inviteCode: string,
  ) => Promise<{
    ok: boolean;
    config?: RemoteVpsWorkspaceConfigDto;
    role?: RemoteVpsShareRole;
    workspaceName?: string;
    error?: string;
  }>;
  getPresence?: (
    workspaceId: string,
  ) => Promise<{ ok: boolean; peers: RemoteVpsPresencePeer[] }>;
  updatePresence?: (
    workspaceId: string,
    state: {
      activeNodeId?: string | null;
      viewport?: { x: number; y: number; scale: number } | null;
      chatStream?: { conversationId: string; text: string } | null;
    },
  ) => Promise<{ ok: boolean; peers: RemoteVpsPresencePeer[] }>;
  leavePresence?: (workspaceId: string) => Promise<{ ok: boolean }>;
  onJoinDeepLink?: (callback: (inviteCode: string) => void) => () => void;
  consumePendingJoinLinks?: () => Promise<string[]>;
  getChatRoomState?: (
    workspaceId: string,
    conversationId: string,
  ) => Promise<{
    ok: boolean;
    fallback?: boolean;
    selfName?: string;
    activeTurn: RemoteVpsChatRoomActiveTurn | null;
    queue: RemoteVpsChatRoomQueuedItem[];
  }>;
  enqueueChatRoom?: (
    workspaceId: string,
    conversationId: string,
    message: string,
    input?: ConversationSendInput,
  ) => Promise<{
    ok: boolean;
    fallback?: boolean;
    forbidden?: boolean;
    claimed?: boolean;
    queuedItem?: RemoteVpsChatRoomQueuedItem;
    activeTurn?: RemoteVpsChatRoomActiveTurn | null;
    queue?: RemoteVpsChatRoomQueuedItem[];
  }>;
  claimChatRoom?: (
    workspaceId: string,
    conversationId: string,
    options?: { popNext?: boolean },
  ) => Promise<{
    ok: boolean;
    claimed?: boolean;
    nextItem?: RemoteVpsChatRoomQueuedItem;
    activeTurn?: RemoteVpsChatRoomActiveTurn | null;
    queue?: RemoteVpsChatRoomQueuedItem[];
  }>;
  streamChatRoom?: (
    workspaceId: string,
    conversationId: string,
    text: string,
    toolName?: string,
    tools?: RemoteVpsChatRoomToolPreview[],
    contentBlocks?: import('./agent-chat').AgentChatContentBlock[],
  ) => Promise<{ ok: boolean }>;
  releaseChatRoom?: (workspaceId: string, conversationId: string) => Promise<{ ok: boolean }>;
  cancelChatRoomQueued?: (
    workspaceId: string,
    conversationId: string,
    itemId: string,
  ) => Promise<{ ok: boolean; removed?: boolean }>;
  setChatRoomTyping?: (
    workspaceId: string,
    conversationId: string,
    active: boolean,
  ) => Promise<{ ok: boolean }>;
  sendChatRoomNote?: (
    workspaceId: string,
    conversationId: string,
    message: string,
  ) => Promise<{ ok: boolean; forbidden?: boolean; error?: string }>;
  subscribeChatRoom?: (workspaceId: string) => Promise<{ ok: boolean }>;
  unsubscribeChatRoom?: (workspaceId: string) => Promise<{ ok: boolean }>;
  onChatRoomEvent?: (callback: (event: RemoteVpsChatRoomEvent) => void) => () => void;
}
