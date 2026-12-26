import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { exchangePairingCode, extractPairingInput } from '../../pairing';
import {
  normalizeEndpoint,
  type WebHostAuthSession,
  type WebHostStoredCredentials,
} from '../../types';
import { canUseInAppQrScanner, startInAppQrScan } from '../qrScanner';
import { acquireH5ModalLock, registerH5EscapeHandler } from './modalLock';
import { useH5EnglishUi } from './useH5ViewHooks';

interface BindPrimarySheetProps {
  verify: (
    creds: WebHostStoredCredentials,
  ) => Promise<{ ok: true; session: WebHostAuthSession } | { ok: false; error: string }>;
  parseInput: (raw: string) => { endpoint?: string; token: string };
  savePrimaryHost: (creds: WebHostStoredCredentials) => void;
  saveActiveCreds: (creds: WebHostStoredCredentials) => void;
  syncPrimaryHostMounts: (creds: WebHostStoredCredentials) => Promise<unknown>;
  onToast: (msg: string) => void;
  onClose: () => void;
}

function H5BindPrimarySheetView(props: BindPrimarySheetProps) {
  const en = useH5EnglishUi();
  const canScanQr = canUseInAppQrScanner();
  const formRef = useRef<HTMLFormElement>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  const endpointRef = useRef<HTMLInputElement>(null);
  const scannerSlotRef = useRef<HTMLDivElement>(null);
  const stopScanRef = useRef<(() => void) | null>(null);

  const [scanning, setScanning] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const stopScanner = () => {
    stopScanRef.current?.();
    stopScanRef.current = null;
    setScanning(false);
  };

  useEffect(() => () => stopScanner(), []);

  const handleToggleScan = () => {
    const slot = scannerSlotRef.current;
    if (!slot) return;
    setError('');
    if (stopScanRef.current) {
      stopScanner();
      return;
    }
    setScanning(true);
    stopScanRef.current = startInAppQrScan(
      slot,
      (rawValue) => {
        stopScanRef.current = null;
        setScanning(false);
        if (tokenRef.current) tokenRef.current.value = rawValue;
        formRef.current?.requestSubmit();
      },
      (message) => {
        stopScanRef.current = null;
        setScanning(false);
        setError(message);
      },
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    stopScanner();
    const rawEndpoint = endpointRef.current?.value.trim() ?? '';
    const rawToken = tokenRef.current?.value.trim() ?? '';
    if (!rawToken) return;

    setError('');
    setSubmitting(true);
    try {
      let endpoint = '';
      let token = '';
      const pairing = extractPairingInput(rawToken);
      if (pairing) {
        const exchanged = await exchangePairingCode({
          code: pairing.code,
          endpoint: rawEndpoint || pairing.endpoint,
        });
        if (!exchanged.ok) {
          setError(exchanged.error);
          return;
        }
        endpoint = exchanged.creds.endpoint;
        token = exchanged.creds.token;
      } else {
        const parsed = props.parseInput(rawToken);
        endpoint = normalizeEndpoint(rawEndpoint || parsed.endpoint || '');
        token = parsed.token.trim();
      }
      if (!token) {
        setError(en ? 'Enter a valid pairing link or Admin Token.' : '请输入有效的配对链接或 Admin Token。');
        return;
      }

      const result = await props.verify({ endpoint, token });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (result.session.role !== 'admin' || result.session.workspaceId) {
        setError(
          en
            ? 'Paste a device pairing link or Admin Token (not a single-workspace share link).'
            : '请粘贴设备的配对链接或 Admin Token（当前输入的是单个工作区分享链接）。',
        );
        return;
      }
      const creds: WebHostStoredCredentials = {
        endpoint,
        token,
        senderName: result.session.senderName,
      };
      props.savePrimaryHost(creds);
      props.saveActiveCreds(creds);
      await props.syncPrimaryHostMounts(creds);
      props.onClose();
      props.onToast(en ? 'Device connected and workspaces synced' : '已连接设备并同步工作区');
      window.location.reload();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="pulse-h5-sheet is-open"
      role="dialog"
      aria-modal="true"
      aria-label={en ? 'Add device' : '添加设备'}
    >
      <div className="pulse-h5-sheet-handle" />
      <div className="pulse-h5-sheet-head">
        <span className="pulse-h5-sheet-title">
          {en ? 'Add My Device (Mac / VPS)' : '添加我的设备（Mac / VPS）'}
        </span>
        <button
          type="button"
          className="pulse-h5-sheet-close"
          data-bind-close
          aria-label={en ? 'Close' : '关闭'}
          onClick={props.onClose}
        >
          ✕
        </button>
      </div>
      <form
        ref={formRef}
        className="pulse-h5-bind-form"
        data-bind-form
        onSubmit={(e) => void handleSubmit(e)}
      >
        <p className="pulse-h5-primary-desc">
          {canScanQr
            ? en
              ? 'Scan a desktop pairing QR code, paste a pairing link, or enter an endpoint & Admin Token.'
              : '可直接扫码或粘贴电脑端「复制配对链接」生成的地址，也支持手动输入地址与 Admin Token。'
            : en
              ? 'Paste the desktop pairing link or scan the QR code with your phone camera.'
              : '直接粘贴电脑端「复制配对链接」生成的地址，或用手机系统相机直接扫电脑端二维码打开。'}
        </p>
        {canScanQr ? (
          <>
            <div className="pulse-h5-bind-scan-row">
              <button
                type="button"
                className="pulse-h5-primary-btn is-accent"
                data-bind-scan
                onClick={handleToggleScan}
              >
                {scanning ? (en ? 'Stop Camera' : '关闭相机') : en ? 'Scan QR Code' : '扫码添加设备'}
              </button>
            </div>
            <div ref={scannerSlotRef} data-bind-scanner-slot hidden />
          </>
        ) : null}
        <input
          ref={tokenRef}
          type="text"
          name="token"
          className="pulse-h5-bind-input"
          placeholder={
            en ? 'Paste pairing link (?pair=...) or Admin Token' : '粘贴配对链接（?pair=...）或 Admin Token'
          }
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          required
        />
        <input
          ref={endpointRef}
          type="url"
          name="endpoint"
          className="pulse-h5-bind-input"
          placeholder={
            en ? 'Host URL (optional when pasting a pairing link)' : '设备地址（粘贴配对链接时可留空）'
          }
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
        <div className="pulse-h5-primary-err" data-bind-err hidden={!error}>
          {error}
        </div>
        <button
          type="submit"
          className="pulse-h5-bind-submit"
          data-bind-submit
          disabled={submitting}
        >
          {submitting ? (en ? 'Verifying…' : '验证中…') : en ? 'Verify & Connect' : '验证并连接'}
        </button>
      </form>
    </div>
  );
}

let activeBindSheetClose: (() => void) | null = null;

export function mountBindPrimaryHostSheet(opts: Omit<BindPrimarySheetProps, 'onClose'>): void {
  const SHEET_ID = 'pulse-h5-bind-primary-sheet';
  activeBindSheetClose?.();
  document.getElementById(SHEET_ID)?.remove();

  const backdrop = document.createElement('div');
  backdrop.id = SHEET_ID;
  backdrop.className = 'pulse-h5-sheet-backdrop is-open';
  document.body.appendChild(backdrop);

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const releaseLock = acquireH5ModalLock();
  let root: Root | null = createRoot(backdrop);
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    if (activeBindSheetClose === close) activeBindSheetClose = null;
    unregisterEscape();
    releaseLock();
    const r = root;
    root = null;
    r?.unmount();
    backdrop.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  };

  activeBindSheetClose = close;
  const unregisterEscape = registerH5EscapeHandler(close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  flushSync(() => {
    root?.render(<H5BindPrimarySheetView {...opts} onClose={close} />);
  });
}
