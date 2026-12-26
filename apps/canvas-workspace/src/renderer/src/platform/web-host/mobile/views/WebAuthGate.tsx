import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { exchangePairingCode, extractPairingInput } from '../../pairing';
import type { WebHostAuthSession, WebHostStoredCredentials } from '../../types';

interface WebAuthGateFormProps {
  initial: Partial<WebHostStoredCredentials>;
  initialError?: string;
  parseInviteInput: (raw: string) => { endpoint?: string; token: string; workspaceName?: string };
  verify: (
    creds: WebHostStoredCredentials,
  ) => Promise<{ ok: true; session: WebHostAuthSession } | { ok: false; error: string }>;
  onSuccess: (creds: WebHostStoredCredentials, session: WebHostAuthSession) => void;
}

function WebAuthGateForm({
  initial,
  initialError,
  parseInviteInput,
  verify,
  onSuccess,
}: WebAuthGateFormProps) {
  const savedLang = (() => {
    try {
      return typeof localStorage !== 'undefined' ? localStorage.getItem('pulse-canvas.language') : null;
    } catch {
      return null;
    }
  })();
  const isZh = savedLang
    ? savedLang.toLowerCase().startsWith('zh')
    : typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh');

  const copy = isZh
    ? {
        eyebrow: 'PULSE CANVAS · WEB',
        title: '连接到远程工作区',
        subtitle: '支持直接粘贴桌面端「Share」生成的 pulse-share://v1/... 邀请码，或 VPS 管理员 Token。',
        tokenLabel: '共享邀请码 / VPS Token',
        tokenPlaceholder: '粘贴 pulse-share://v1/... 或 PULSE_VPS_TOKEN',
        nameLabel: '协作昵称（可选）',
        namePlaceholder: '例如：Jasper（手机）',
        advanced: '自定义 VPS 地址（使用邀请码时无需填写）',
        endpointLabel: 'VPS 地址（留空默认当前域名）',
        submit: '进入工作区',
        connecting: '连接中...',
      }
    : {
        eyebrow: 'PULSE CANVAS · WEB',
        title: 'Connect to Workspace',
        subtitle: 'Paste a pulse-share://v1/... invite code from desktop Share, or your VPS admin token.',
        tokenLabel: 'Invite Code or VPS Token',
        tokenPlaceholder: 'Paste pulse-share://v1/... or PULSE_VPS_TOKEN',
        nameLabel: 'Display Name (optional)',
        namePlaceholder: 'e.g. Jasper (Mobile)',
        advanced: 'Custom VPS Endpoint (optional for invite codes)',
        endpointLabel: 'VPS Endpoint URL (blank = current origin)',
        submit: 'Open Workspace',
        connecting: 'Connecting...',
      };

  const defaultEndpoint = initial.endpoint?.trim() || '';
  const tokenRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const endpointRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState(initialError ?? '');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const rawToken = tokenRef.current?.value ?? '';
      const rawName = nameRef.current?.value.trim() ?? '';
      const rawEndpoint = endpointRef.current?.value.trim() ?? '';
      const pairingInput = extractPairingInput(rawToken);
      let creds: WebHostStoredCredentials;
      if (pairingInput) {
        const exchanged = await exchangePairingCode({
          code: pairingInput.code,
          endpoint: pairingInput.endpoint || rawEndpoint,
        });
        if (!exchanged.ok) {
          setError(exchanged.error);
          return;
        }
        creds = {
          ...exchanged.creds,
          ...(rawName ? { senderName: rawName } : {}),
        };
      } else {
        const parsed = parseInviteInput(rawToken);
        creds = {
          endpoint: parsed.endpoint ?? rawEndpoint,
          token: parsed.token,
          ...(rawName ? { senderName: rawName } : {}),
          ...(parsed.workspaceName ? { workspaceName: parsed.workspaceName } : {}),
        };
      }
      const result = await verify(creds);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onSuccess(creds, result.session);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="pulse-web-auth-backdrop">
      <form className="pulse-web-auth-card" id="pulse-web-auth-form" onSubmit={(e) => void handleSubmit(e)}>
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
            <span>{copy.tokenLabel}</span>
            <input
              ref={tokenRef}
              id="pulse-web-token"
              type="password"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
              placeholder={copy.tokenPlaceholder}
              defaultValue={initial.token ?? ''}
            />
          </label>
          <label className="pulse-web-auth-row">
            <span>{copy.nameLabel}</span>
            <input
              ref={nameRef}
              id="pulse-web-name"
              type="text"
              autoComplete="name"
              placeholder={copy.namePlaceholder}
              defaultValue={initial.senderName ?? ''}
            />
          </label>
          <details className="pulse-web-auth-advanced" open={Boolean(defaultEndpoint)}>
            <summary>{copy.advanced}</summary>
            <label className="pulse-web-auth-row">
              <span>{copy.endpointLabel}</span>
              <input
                ref={endpointRef}
                id="pulse-web-endpoint"
                type="url"
                inputMode="url"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder={window.location.origin}
                defaultValue={defaultEndpoint}
              />
            </label>
          </details>
          <div id="pulse-web-auth-error" className="pulse-web-auth-error" role="alert">
            {error}
          </div>
          <button
            id="pulse-web-auth-submit"
            type="submit"
            className="pulse-web-auth-submit"
            disabled={submitting}
          >
            {submitting ? copy.connecting : copy.submit}
          </button>
        </div>
      </form>
    </div>
  );
}

export function mountReactAuthGate(
  root: HTMLElement,
  opts: {
    initial: Partial<WebHostStoredCredentials>;
    initialError?: string;
    parseInviteInput: (raw: string) => { endpoint?: string; token: string; workspaceName?: string };
    verify: (
      creds: WebHostStoredCredentials,
    ) => Promise<{ ok: true; session: WebHostAuthSession } | { ok: false; error: string }>;
    saveCredentials: (creds: WebHostStoredCredentials) => void;
  },
): Promise<WebHostAuthSession> {
  return new Promise((resolveSession) => {
    let reactRoot: Root | null = createRoot(root);
    const finish = (creds: WebHostStoredCredentials, session: WebHostAuthSession) => {
      opts.saveCredentials(creds);
      const r = reactRoot;
      reactRoot = null;
      r?.unmount();
      root.replaceChildren();
      resolveSession(session);
    };
    flushSync(() => {
      reactRoot?.render(
        <WebAuthGateForm
          initial={opts.initial}
          initialError={opts.initialError}
          parseInviteInput={opts.parseInviteInput}
          verify={opts.verify}
          onSuccess={finish}
        />,
      );
    });
  });
}
