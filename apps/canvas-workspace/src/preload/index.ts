import { contextBridge, ipcRenderer } from "electron";
import type { CanvasWorkspaceApi } from "../shared/api/workspace-api";
import { createAgentApi } from "./bridge/agent";
import { createAgentRolesApi } from "./bridge/agent-roles";
import { createAgentTeamsApi } from "./bridge/agent-teams";
import { createAppInfoApi } from "./bridge/app-info";
import { createArtifactsApi } from "./bridge/artifacts";
import { createReferencesApi } from "./bridge/references";
import { createAgySessionsApi, createCodexSessionsApi } from "./bridge/codex-sessions";
import { createDefaultBrowserApi } from "./bridge/default-browser";
import { createMemoryReportApi } from "./bridge/memory-report";
import { createScheduledApi } from "./bridge/scheduled";
import { createProactiveApi } from "./bridge/proactive";
import { createArtifactCapabilitiesApi } from "./bridge/artifact-capabilities";
import { createDockApi } from "./bridge/dock";
import { createFileApi } from "./bridge/file";
import { readPluginFlags } from "./bridge/flags";
import { createHistoryApi } from "./bridge/history";
import { createLogSender, installRendererErrorLogging } from "./bridge/logging";
import { createPluginBridge } from "./bridge/plugin";
import { createPluginMarketApi } from "./bridge/plugin-market";
import { createPtyApi } from "./bridge/pty";
import {
  createCanvasMcpApi,
  createCanvasPluginsApi,
  createCanvasSkillsApi,
  createBuiltInToolsConfigApi,
  createChannelConfigApi,
  createDialogApi,
  createExperimentalApi,
  createModelApi,
  createPromptProfileApi,
  createRemoteVpsApi,
  createSkillsApi,
  createTelemetryApi
} from "./bridge/settings";
import { createStoreApi } from "./bridge/store";
import {
  createIframeApi,
  createLinkApi,
  createLlmApi,
  createShellApi,
  createWebApi
} from "./bridge/webview";
import { createWorkspaceNodesApi } from "./bridge/workspace-nodes";

declare const __APP_VERSION__: string;

const configuredWebviewConcurrency = Number.parseInt(
  process.env.PULSE_CANVAS_WEBVIEW_CONCURRENCY ?? '',
  10,
);

const sendLog = createLogSender(ipcRenderer);
installRendererErrorLogging(sendLog);

const canvasWorkspace: CanvasWorkspaceApi = {
  version: __APP_VERSION__,
  runtimeConfig: {
    perfMode: process.env.PULSE_CANVAS_PERF === '1',
    webviewInitialLoadConcurrency:
      process.env.PULSE_CANVAS_PERF === '1'
      && Number.isFinite(configuredWebviewConcurrency)
      && configuredWebviewConcurrency >= 0
        ? configuredWebviewConcurrency
        : 2,
  },
  appInfo: createAppInfoApi(ipcRenderer),
  pluginFlags: readPluginFlags(ipcRenderer, sendLog),
  pty: createPtyApi(ipcRenderer),
  store: createStoreApi(ipcRenderer),
  workspaceNodes: createWorkspaceNodesApi(ipcRenderer),
  file: createFileApi(ipcRenderer),
  dialog: createDialogApi(ipcRenderer),
  skills: createSkillsApi(ipcRenderer),
  canvasSkills: createCanvasSkillsApi(ipcRenderer),
  canvasMcp: createCanvasMcpApi(ipcRenderer),
  canvasPlugins: createCanvasPluginsApi(ipcRenderer),
  experimental: createExperimentalApi(ipcRenderer),
  channelConfig: createChannelConfigApi(ipcRenderer),
  builtInTools: createBuiltInToolsConfigApi(ipcRenderer),
  iframe: createIframeApi(ipcRenderer),
  shell: createShellApi(ipcRenderer),
  link: createLinkApi(ipcRenderer),
  defaultBrowser: createDefaultBrowserApi(ipcRenderer),
  llm: createLlmApi(ipcRenderer),
  promptProfile: createPromptProfileApi(ipcRenderer),
  model: createModelApi(ipcRenderer),
  memoryReport: createMemoryReportApi(ipcRenderer),
  scheduled: createScheduledApi(ipcRenderer),
  proactive: createProactiveApi(ipcRenderer),
  artifactCapabilities: createArtifactCapabilitiesApi(ipcRenderer),
  agent: createAgentApi(ipcRenderer),
  agentRoles: createAgentRolesApi(ipcRenderer),
  codexSessions: createCodexSessionsApi(ipcRenderer),
  agySessions: createAgySessionsApi(ipcRenderer),
  agentTeams: createAgentTeamsApi(ipcRenderer),
  artifacts: createArtifactsApi(ipcRenderer),
  references: createReferencesApi(ipcRenderer),
  plugin: createPluginBridge(ipcRenderer),
  pluginMarket: createPluginMarketApi(ipcRenderer),
  dock: createDockApi(ipcRenderer),
  history: createHistoryApi(ipcRenderer),
  web: createWebApi(ipcRenderer),
  telemetry: createTelemetryApi(ipcRenderer),
  remoteVps: createRemoteVpsApi(ipcRenderer)
};

contextBridge.exposeInMainWorld("canvasWorkspace", canvasWorkspace);
