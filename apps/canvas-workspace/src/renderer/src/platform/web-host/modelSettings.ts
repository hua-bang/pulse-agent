import type { CanvasModelStatus } from '../../../../shared/model-config';
import type { WebHostAuthSession } from './types';

export interface WebLlmConfig {
  provider: 'openai' | 'anthropic';
  apiKey: string;
  baseUrl: string;
  model: string;
}

const WEB_LLM_STORAGE_KEY = 'pulse-web-host:llm-v1';

export function readStoredWebLlmConfig(): WebLlmConfig | null {
  try {
    const raw = window.localStorage.getItem(WEB_LLM_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WebLlmConfig>;
    const provider = parsed.provider === 'anthropic' ? 'anthropic' : 'openai';
    const apiKey = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
    const baseUrl = typeof parsed.baseUrl === 'string' ? parsed.baseUrl.trim() : '';
    const model = typeof parsed.model === 'string' ? parsed.model.trim() : '';
    if (!apiKey && !baseUrl && !model) return null;
    return { provider, apiKey, baseUrl, model };
  } catch {
    return null;
  }
}

function saveStoredWebLlmConfig(config: WebLlmConfig): void {
  try {
    window.localStorage.setItem(WEB_LLM_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage errors in private browsing.
  }
  window.dispatchEvent(new CustomEvent('pulse-web-model-changed'));
}

/**
 * Model status for the shared renderer. The VPS may hold the key itself, so
 * Web reports a key as present and lets the daemon reject a run without one.
 */
export function webModelStatus(): { ok: true; status: CanvasModelStatus } {
  const stored = readStoredWebLlmConfig();
  return {
    ok: true,
    status: {
      path: '',
      providerType: stored?.provider === 'anthropic' ? 'claude' : 'openai',
      resolvedModel: stored?.model ?? '',
      apiKeyPresent: true,
      options: [],
      providers: [],
    },
  };
}

export function openWebModelSettingsModal(session: WebHostAuthSession): void {
  void Promise.all([
    import('./modelSettings.css'),
    import('./mobile/views/WebModelSettingsModal'),
  ]).then(([, { mountWebModelSettingsModal }]) => {
    mountWebModelSettingsModal(session, readStoredWebLlmConfig(), saveStoredWebLlmConfig);
  });
}

let modelTriggerBound = false;
let activeModelSession: WebHostAuthSession | null = null;

export function mountWebModelSettingsTrigger(session: WebHostAuthSession): void {
  if (typeof document === 'undefined' || session.role === 'viewer') return;
  activeModelSession = session;
  document.documentElement.dataset.pulseWebModelConfigurable = 'true';
  if (modelTriggerBound) return;
  modelTriggerBound = true;
  window.addEventListener('pulse-web-open-model-settings', () => {
    if (activeModelSession) openWebModelSettingsModal(activeModelSession);
  });
}
