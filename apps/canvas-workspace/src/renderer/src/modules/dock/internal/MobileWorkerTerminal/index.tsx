import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { Button, Portal } from '../../../../components/ui';
import { TERMINAL_OPTIONS, TerminalThemeAddon } from '../../../../config/terminalTheme';
import {
  createDebouncedTerminalRefit,
  fitTerminalIfSane,
  scheduleTerminalFit,
} from '../../../coding-agent/terminal';
import { AgentIcon } from '../../../coding-agent/icon';
import { useI18n } from '../../../../i18n';
import type { WorkerTerminalTarget } from '../../../../shared/workerTerminalEvents';
import './index.css';

interface MobileWorkerTerminalProps {
  target: WorkerTerminalTarget;
  onClose: () => void;
}

const MOBILE_KEYS: ReadonlyArray<{ label: string; data: string }> = [
  { label: 'y', data: 'y\r' },
  { label: 'n', data: 'n\r' },
  { label: 'Esc', data: '\x1b' },
  { label: 'Tab', data: '\t' },
  { label: 'Ctrl+C', data: '\x03' },
  { label: '↑', data: '\x1b[A' },
  { label: '↓', data: '\x1b[B' },
  { label: 'Enter', data: '\r' },
];

export const MobileWorkerTerminal = ({ target, onClose }: MobileWorkerTerminalProps) => {
  const { language } = useI18n();
  const zh = language === 'zh';
  const containerRef = useRef<HTMLDivElement | null>(null);
  const leaseIdRef = useRef<string | undefined>(undefined);
  const [exited, setExited] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    const api = window.canvasWorkspace?.pty;
    if (!container || !api) return;

    let disposed = false;
    const term = new Terminal({ ...TERMINAL_OPTIONS, fontSize: 12 });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(new TerminalThemeAddon());
    term.open(container);

    const applyFit = () => {
      if (disposed) return;
      if (!fitTerminalIfSane(term, fitAddon)) return;
      try {
        api.resize(target.ptySessionId, term.cols, term.rows);
      } catch {
        // Resize is best-effort while viewport transitions.
      }
    };

    scheduleTerminalFit(fitAddon, term);
    const debouncedRefit = createDebouncedTerminalRefit(applyFit);
    const observer = new ResizeObserver(() => debouncedRefit.schedule());
    observer.observe(container);

    let removeData: (() => void) | undefined;
    let removeExit: (() => void) | undefined;
    let inputDisp: { dispose(): void } | undefined;
    let resizeDisp: { dispose(): void } | undefined;

    void (async () => {
      const res = await api.spawn(
        target.ptySessionId,
        term.cols,
        term.rows,
        target.cwd,
        target.workspaceId,
      );
      if (disposed) return;
      if (!res.ok) {
        term.writeln(`\x1b[31mFailed to attach terminal: ${res.error ?? 'unknown error'}\x1b[0m`);
        setExited(true);
        return;
      }
      leaseIdRef.current = res.leaseId;
      removeData = api.onData(target.ptySessionId, (data) => {
        if (!disposed) term.write(data);
      });
      removeExit = api.onExit(target.ptySessionId, (code) => {
        if (disposed) return;
        setExited(true);
        term.writeln(`\r\n\x1b[2m[Process exited with code ${code}]\x1b[0m`);
      });
      inputDisp = term.onData((data) => {
        api.write(target.ptySessionId, data);
      });
      resizeDisp = term.onResize(({ cols, rows }) => {
        api.resize(target.ptySessionId, cols, rows);
      });
      applyFit();
      term.focus();
    })();

    return () => {
      disposed = true;
      debouncedRefit.cancel();
      observer.disconnect();
      removeData?.();
      removeExit?.();
      inputDisp?.dispose();
      resizeDisp?.dispose();
      // Pass leaseId so closing the H5 overlay only detaches and keeps the daemon PTY alive.
      api.kill(target.ptySessionId, leaseIdRef.current ?? 'h5-detach');
      term.dispose();
    };
  }, [target.cwd, target.ptySessionId, target.workspaceId]);

  const sendKey = (data: string) => {
    window.canvasWorkspace?.pty?.write(target.ptySessionId, data);
  };

  const stopProcess = () => {
    window.canvasWorkspace?.pty?.kill(target.ptySessionId);
    setExited(true);
  };

  return (
    <Portal>
      <div
        className="pulse-h5-worker-term"
        role="region"
        aria-label={`Terminal ${target.title}`}
        data-h5-worker-terminal={target.ptySessionId}
      >
        <div className="pulse-h5-worker-term__topbar">
          <Button variant="secondary" size="xs" className="pulse-h5-worker-term__back" onClick={onClose}>
            <span>‹</span>
            <span>{zh ? '返回' : 'Back'}</span>
          </Button>
          <div className="pulse-h5-worker-term__title" title={`${target.dispatchId} · ${target.title}`}>
            <AgentIcon id={target.agentType} size={14} />
            <span>{target.title}</span>
          </div>
          {!exited && (
            <Button variant="danger" size="xs" className="pulse-h5-worker-term__stop" onClick={stopProcess}>
              {zh ? '停止' : 'Stop'}
            </Button>
          )}
        </div>
        <div ref={containerRef} className="pulse-h5-worker-term__xterm" />
        <div className="pulse-h5-worker-term__keys" aria-label="Terminal quick keys">
          {MOBILE_KEYS.map((item) => (
            <Button
              key={item.label}
              variant="secondary"
              size="xs"
              className="pulse-h5-worker-term__key"
              onClick={() => sendKey(item.data)}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </div>
    </Portal>
  );
};
