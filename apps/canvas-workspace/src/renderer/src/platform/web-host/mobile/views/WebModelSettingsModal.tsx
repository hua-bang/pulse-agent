import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import type { WebLlmConfig } from '../../modelSettings';
import { showH5Toast } from '../../mobileDrawer';
import type { WebHostAuthSession } from '../../types';
import { acquireH5ModalLock, registerH5EscapeHandler } from './modalLock';
import { useH5EnglishUi } from './useH5ViewHooks';

interface WebModelSettingsProps {
  session: WebHostAuthSession;
  initial: WebLlmConfig | null;
  onSaveLocal: (config: WebLlmConfig) => void;
  onClose: () => void;
}

function WebModelSettingsForm({
  session,
  initial,
  onSaveLocal,
  onClose,
}: WebModelSettingsProps) {
  const en = useH5EnglishUi();
  const isAdmin = session.role === 'admin';
  const copy = en
    ? {
        eyebrow: 'PULSE AGENT · MODEL',
        title: 'Configure Agent Model',
        subtitle: 'Run VPS environment tools, canvas tools, and skills directly from Web/Mobile.',
        provider: 'Provider Protocol',
        apiKey: 'API Key',
        apiKeyPlaceholder: 'sk-... (leave blank to reuse VPS saved key)',
        baseUrl: 'Base URL (optional)',
        baseUrlPlaceholder: 'https://api.openai.com/v1',
        model: 'Model ID',
        modelPlaceholder: 'Type or click Fetch Models',
        fetchModels: 'Fetch Models',
        fetchingModels: 'Fetching...',
        pickModel: 'Select a fetched model…',
        syncVps: 'Also save to VPS (shared across all devices)',
        save: 'Save Model',
        saving: 'Saving...',
        cancel: 'Cancel',
        savedLocal: 'Saved in this browser',
        savedVps: 'Saved in browser and VPS',
      }
    : {
        eyebrow: 'PULSE AGENT · 模型设置',
        title: '配置 Agent 模型',
        subtitle: '保存后即可在 Web/手机端直接驱动 VPS 环境工具、画布工具与 Skills。',
        provider: '接口协议',
        apiKey: 'API Key',
        apiKeyPlaceholder: 'sk-... 或留空使用 VPS 已保存的 Key',
        baseUrl: 'Base URL（可选）',
        baseUrlPlaceholder: 'https://api.openai.com/v1',
        model: '模型名称',
        modelPlaceholder: '输入或点击右侧「拉取模型」选择',
        fetchModels: '拉取模型',
        fetchingModels: '拉取中...',
        pickModel: '选择已拉取的模型…',
        syncVps: '同步保存到 VPS（所有设备免重复配置）',
        save: '保存配置',
        saving: '保存中...',
        cancel: '取消',
        savedLocal: '已保存到当前浏览器',
        savedVps: '已保存到当前浏览器与 VPS',
      };

  const providerRef = useRef<HTMLSelectElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  const baseRef = useRef<HTMLInputElement>(null);
  const modelRef = useRef<HTMLInputElement>(null);
  const pickerRef = useRef<HTMLSelectElement>(null);
  const syncRef = useRef<HTMLInputElement>(null);

  const [fetchedModels, setFetchedModels] = useState<string[] | null>(null);
  const [fetching, setFetching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Pre-fill non-secret VPS status if local values are empty.
  useEffect(() => {
    let active = true;
    void fetch(`${session.endpoint}/v1/agent/status`, {
      headers: { Authorization: `Bearer ${session.token}` },
      signal: AbortSignal.timeout(15_000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((status: { provider?: string; baseUrl?: string; model?: string } | null) => {
        if (!active || !status) return;
        if (
          !initial?.provider &&
          providerRef.current &&
          (status.provider === 'openai' || status.provider === 'anthropic')
        ) {
          providerRef.current.value = status.provider;
        }
        if (baseRef.current && !baseRef.current.value && status.baseUrl) {
          baseRef.current.value = status.baseUrl;
        }
        if (modelRef.current && !modelRef.current.value && status.model) {
          modelRef.current.value = status.model;
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [initial?.provider, session.endpoint, session.token]);

  const handleFetchModels = async () => {
    setError('');
    setFetching(true);
    try {
      const res = await fetch(`${session.endpoint}/v1/agent/models`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          provider: providerRef.current?.value === 'anthropic' ? 'anthropic' : 'openai',
          apiKey: keyRef.current?.value.trim() ?? '',
          baseUrl: baseRef.current?.value.trim() ?? '',
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        models?: string[];
        error?: string;
      };
      if (!res.ok || !body.ok || !Array.isArray(body.models)) {
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      const models = body.models;
      flushSync(() => setFetchedModels(models));
      const currentModel = modelRef.current?.value ?? '';
      if (pickerRef.current) {
        if (currentModel && models.includes(currentModel)) {
          pickerRef.current.value = currentModel;
        } else if (!currentModel && models.length > 0) {
          if (modelRef.current) modelRef.current.value = models[0];
          pickerRef.current.value = models[0];
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetching(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSaving(true);

    const config: WebLlmConfig = {
      provider: providerRef.current?.value === 'anthropic' ? 'anthropic' : 'openai',
      apiKey: keyRef.current?.value.trim() ?? '',
      baseUrl: baseRef.current?.value.trim() ?? '',
      model: modelRef.current?.value.trim() ?? '',
    };
    onSaveLocal(config);

    let syncedToVps = false;
    if (isAdmin && syncRef.current?.checked) {
      try {
        const res = await fetch(`${session.endpoint}/v1/agent/config`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${session.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(config),
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error || `HTTP ${res.status}`);
        }
        syncedToVps = true;
      } catch (err) {
        setError(`${copy.savedLocal} (${err instanceof Error ? err.message : String(err)})`);
        setSaving(false);
        return;
      }
    }

    onClose();
    showH5Toast(syncedToVps ? copy.savedVps : copy.savedLocal);
  };

  return (
    <form className="pulse-web-auth-card" id="pulse-web-model-form" onSubmit={(e) => void handleSubmit(e)}>
      <div className="pulse-web-auth-header">
        <img className="pulse-web-auth-logo" src="/icon.png" alt="Pulse Canvas" />
        <div className="pulse-web-auth-heading">
          <span className="pulse-web-auth-eyebrow">{copy.eyebrow}</span>
          <h1 className="pulse-web-auth-title">{copy.title}</h1>
        </div>
      </div>
      <div className="pulse-web-auth-body">
        <p className="pulse-web-auth-subtitle">{copy.subtitle}</p>
        <label className="pulse-web-auth-row">
          <span>{copy.provider}</span>
          <select
            ref={providerRef}
            id="pulse-web-model-provider"
            className="pulse-web-model-select"
            defaultValue={initial?.provider ?? 'openai'}
          >
            <option value="openai">OpenAI Compatible</option>
            <option value="anthropic">Anthropic (Claude)</option>
          </select>
        </label>
        <label className="pulse-web-auth-row">
          <span>{copy.apiKey}</span>
          <input
            ref={keyRef}
            id="pulse-web-model-key"
            type="password"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={copy.apiKeyPlaceholder}
            defaultValue={initial?.apiKey ?? ''}
          />
        </label>
        <label className="pulse-web-auth-row">
          <span>{copy.baseUrl}</span>
          <input
            ref={baseRef}
            id="pulse-web-model-base"
            type="url"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder={copy.baseUrlPlaceholder}
            defaultValue={initial?.baseUrl ?? ''}
          />
        </label>
        <label className="pulse-web-auth-row">
          <span>{copy.model}</span>
          <div className="pulse-web-model-input-row">
            <input
              ref={modelRef}
              id="pulse-web-model-id"
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              placeholder={copy.modelPlaceholder}
              defaultValue={initial?.model ?? ''}
            />
            <button
              id="pulse-web-model-fetch"
              type="button"
              className="pulse-web-model-fetch"
              disabled={fetching}
              onClick={() => void handleFetchModels()}
            >
              {fetching ? copy.fetchingModels : copy.fetchModels}
            </button>
          </div>
          <select
            ref={pickerRef}
            id="pulse-web-model-picker"
            className="pulse-web-model-select"
            hidden={fetchedModels === null}
            onChange={(e) => {
              if (e.target.value && modelRef.current) modelRef.current.value = e.target.value;
            }}
          >
            {fetchedModels !== null ? (
              <>
                <option value="">
                  {copy.pickModel} ({fetchedModels.length})
                </option>
                {fetchedModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </>
            ) : null}
          </select>
        </label>
        {isAdmin ? (
          <label className="pulse-web-model-check">
            <input ref={syncRef} id="pulse-web-model-sync" type="checkbox" defaultChecked />
            <span>{copy.syncVps}</span>
          </label>
        ) : null}
        <p id="pulse-web-model-error" className="pulse-web-auth-error" hidden={!error}>
          {error}
        </p>
        <div className="pulse-web-model-actions">
          <button
            id="pulse-web-model-cancel"
            type="button"
            className="pulse-web-model-cancel"
            onClick={onClose}
          >
            {copy.cancel}
          </button>
          <button
            id="pulse-web-model-submit"
            type="submit"
            className="pulse-web-auth-submit"
            disabled={saving}
          >
            {saving ? copy.saving : copy.save}
          </button>
        </div>
      </div>
    </form>
  );
}

let activeModalClose: (() => void) | null = null;

export function mountWebModelSettingsModal(
  session: WebHostAuthSession,
  initial: WebLlmConfig | null,
  onSaveLocal: (config: WebLlmConfig) => void,
): void {
  if (typeof document === 'undefined') return;
  activeModalClose?.();
  document.getElementById('pulse-web-model-modal')?.remove();

  const backdrop = document.createElement('div');
  backdrop.id = 'pulse-web-model-modal';
  backdrop.className = 'pulse-web-auth-backdrop pulse-web-model-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  document.body.appendChild(backdrop);

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const releaseLock = acquireH5ModalLock();

  let root: Root | null = createRoot(backdrop);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (activeModalClose === close) activeModalClose = null;
    unregisterEscape();
    releaseLock();
    const r = root;
    root = null;
    r?.unmount();
    backdrop.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  };
  activeModalClose = close;
  const unregisterEscape = registerH5EscapeHandler(close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  flushSync(() => {
    root?.render(
      <WebModelSettingsForm
        session={session}
        initial={initial}
        onSaveLocal={onSaveLocal}
        onClose={close}
      />,
    );
  });
}
