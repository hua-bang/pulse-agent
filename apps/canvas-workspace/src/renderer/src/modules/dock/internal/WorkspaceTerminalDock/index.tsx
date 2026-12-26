import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { bindDockPty, createDockGeometryTracker } from './bindDockPty';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  BASE_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZE_STEP,
  TERMINAL_OPTIONS,
  TerminalThemeAddon,
  clampTerminalFontSize,
  readStoredTerminalFontSize,
  storeTerminalFontSize,
} from '../../../../config/terminalTheme';
import type { AgentContextTabRef, CanvasNode } from '../../../../types';
import { formatShortcutId } from '../../../../shortcuts/registry';
import { claimTerminalKey, handleTerminalShortcut } from '../../../../shortcuts/terminalShortcuts';
import { useDragResize } from '../../../../components/ui';
import { useI18n } from '../../../../i18n';
import { TERMINAL_TAB_ID } from '../RightDock/state/dock-store';
import { GLOBAL_CHAT_STORE_ID } from '../../../../../../shared/agent-chat';
import {
  appendTerminalOutputTail,
  detectCodingAgentCommand,
  detectCodingAgentExit,
  hasLikelyReturnedToShellPrompt,
} from '../../../../utils/codingAgentCommand';
import { createTerminalKeyArbiter, fitTerminalIfSane } from '../../../coding-agent/terminal';
import { scheduleBootOverlayDismiss } from './boot-overlay';
import { useFocusOnOpen } from './useFocusOnOpen';
import { useTerminalCwd } from './useTerminalCwd';
import { TerminalMentionPicker } from './TerminalMentionPicker';
import './index.css';

interface WorkspaceTerminalDockProps {
  workspaceId: string;
  terminalId?: string;
  externalPtySessionId?: string;
  subscribeWorker?: import('../../../../shared/workerTerminalEvents').WorkerTerminalTarget['subscribe'];
  terminalTitle?: string;
  workspaceName?: string;
  rootFolder?: string;
  /** Folder saved for a restored tab; its new shell starts there. */
  initialCwd?: string;
  nodes: CanvasNode[];
  /** This workspace's dock tabs, offered by the ⌘2 picker beside the nodes. */
  dockTabs?: AgentContextTabRef[];
  open: boolean;
  onClose: () => void;
  onAgentTypeChange?: (agentType?: string) => void;
  onCwdChange?: (cwd: string) => void;
  placement?: 'bottom' | 'pane';
}

import {
  DEFAULT_TERMINAL_DOCK_HEIGHT,
  MAX_VIEWPORT_RATIO,
  MIN_TERMINAL_DOCK_HEIGHT as MIN_HEIGHT,
  TERMINAL_DOCK_HEIGHT_KEY as HEIGHT_STORAGE_KEY,
  clampTerminalDockHeight as clampHeight,
  compactTerminalPath as compactPath,
  readStoredTerminalDockHeight as readStoredHeight,
} from './layoutHelpers';

const DEFAULT_HEIGHT = DEFAULT_TERMINAL_DOCK_HEIGHT;
const RESIZING_CLASS = 'workspace-terminal-resizing';

export const WorkspaceTerminalDock = ({
  workspaceId,
  terminalId = TERMINAL_TAB_ID,
  externalPtySessionId,
  subscribeWorker,
  terminalTitle,
  workspaceName,
  rootFolder,
  initialCwd,
  nodes,
  dockTabs,
  open,
  onClose,
  onAgentTypeChange,
  onCwdChange,
  placement = 'bottom',
}: WorkspaceTerminalDockProps) => {
  const { t } = useI18n();
  const [height, setHeight] = useState(() => clampHeight(readStoredHeight() ?? DEFAULT_HEIGHT));
  const heightRef = useRef(height);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [mentionHintVisible, setMentionHintVisible] = useState(false);
  // True from the moment the dock opens until the shell prints its first
  // byte — drives the boot overlay so init doesn't read as a blank white panel.
  const [booting, setBooting] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  // Double-Escape is the only keyboard way out of a focused terminal; the
  // arbiter owns that window and the blur sequence.
  const arbitrateTerminalKey = useRef(createTerminalKeyArbiter({
    getTerminal: () => termRef.current,
    getContainer: () => containerRef.current,
  })).current;
  const fitRef = useRef<FitAddon | null>(null);
  const fontSizeRef = useRef<number>(readStoredTerminalFontSize());
  const cleanupRef = useRef<(() => void) | null>(null);
  const bootStartedAtRef = useRef(0);
  const bootDismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const spawnedRef = useRef(false);
  const codingAgentActiveRef = useRef(false);
  const commandInputRef = useRef('');
  const terminalOutputTailRef = useRef('');
  heightRef.current = height;

  const sessionId = useMemo(
    () => externalPtySessionId
      || (terminalId === TERMINAL_TAB_ID
        ? `workspace-terminal:${workspaceId}`
        : `workspace-terminal:${workspaceId}:${terminalId}`),
    [externalPtySessionId, terminalId, workspaceId],
  );
  const { cwd, spawnCwd: resolveSpawnCwd, refreshCwd, noteOutput } = useTerminalCwd({
    sessionId, rootFolder, initialCwd, onCwdChange,
  });

  const fitTerminal = useCallback(() => {
    const term = termRef.current;
    const fitAddon = fitRef.current;
    if (!term || !fitAddon || !open) return;
    fitTerminalIfSane(term, fitAddon);
  }, [open]);

  const scheduleFit = useCallback(() => {
    requestAnimationFrame(fitTerminal);
    setTimeout(fitTerminal, 80);
    setTimeout(fitTerminal, 240);
  }, [fitTerminal]);

  // Apply a new font size (Ctrl +/- zoom), then re-fit so cols/rows track the
  // new glyph metrics, and persist the preference for the next session.
  const applyFontSize = useCallback((next: number) => {
    const term = termRef.current;
    if (!term) return;
    const clamped = clampTerminalFontSize(next);
    if (term.options.fontSize === clamped) return;
    fontSizeRef.current = clamped;
    term.options.fontSize = clamped;
    storeTerminalFontSize(clamped);
    fitTerminal();
  }, [fitTerminal]);

  const dismissMentionHint = useCallback(() => {
    setMentionHintVisible(false);
  }, []);

  const finishCodingAgentHint = useCallback(() => {
    codingAgentActiveRef.current = false;
    terminalOutputTailRef.current = '';
    setMentionHintVisible(false);
    onAgentTypeChange?.(undefined);
  }, [onAgentTypeChange]);

  const startCodingAgentHint = useCallback(() => {
    if (codingAgentActiveRef.current) return;
    codingAgentActiveRef.current = true;
    terminalOutputTailRef.current = '';
    setMentionHintVisible(true);
  }, []);

  const captureTerminalOutput = useCallback((data: string) => {
    if (!codingAgentActiveRef.current) return;
    terminalOutputTailRef.current = appendTerminalOutputTail(terminalOutputTailRef.current, data);
    if (
      hasLikelyReturnedToShellPrompt(terminalOutputTailRef.current) ||
      detectCodingAgentExit(terminalOutputTailRef.current)
    ) {
      finishCodingAgentHint();
    }
  }, [finishCodingAgentHint]);

  const captureTerminalInput = useCallback((data: string) => {
    for (const ch of data) {
      if (ch === '\r' || ch === '\n') {
        const command = commandInputRef.current;
        commandInputRef.current = '';
        const agentType = detectCodingAgentCommand(command);
        if (agentType) {
          onAgentTypeChange?.(agentType);
          startCodingAgentHint();
        }
      } else if (ch === '\x7f' || ch === '\b') {
        commandInputRef.current = commandInputRef.current.slice(0, -1);
      } else if (ch === '\x15') {
        commandInputRef.current = '';
      } else if (ch >= ' ') {
        commandInputRef.current += ch;
      }
    }
  }, [onAgentTypeChange, startCodingAgentHint]);

  const dismissBooting = useCallback((immediate = false) => {
    if (bootDismissTimerRef.current) {
      clearTimeout(bootDismissTimerRef.current);
      bootDismissTimerRef.current = null;
    }
    if (immediate) {
      setBooting(false);
      return;
    }
    bootDismissTimerRef.current = scheduleBootOverlayDismiss(
      bootStartedAtRef.current,
      () => {
        bootDismissTimerRef.current = null;
        setBooting(false);
      },
    ) ?? null;
  }, []);

  const focusTerminal = useCallback(() => { termRef.current?.focus(); return !!termRef.current; }, []);
  const focusOpenedTerminal = useFocusOnOpen(open, focusTerminal);

  const initTerminal = useCallback(async () => {
    if (!containerRef.current || termRef.current || spawnedRef.current) return;
    spawnedRef.current = true;

    const term = new Terminal({ ...TERMINAL_OPTIONS, fontSize: fontSizeRef.current });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    term.loadAddon(new TerminalThemeAddon());
    term.open(containerRef.current);
    termRef.current = term;
    fitRef.current = fitAddon;
    focusOpenedTerminal();
    // Size to the real container before spawning so the shell starts at the
    // correct cols/rows, rather than the 80×24 default that then reflows on the
    // first scheduled fit. Keeps 80×24 when the container is not measurable
    // yet — better than committing the shell to a 4-column ribbon.
    fitTerminalIfSane(term, fitAddon);
    scheduleFit();

    term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      if (event.type !== 'keydown') return true;
      if (handleTerminalShortcut(event, {
        'terminal.mentionPicker': () => setPickerOpen(true),
      })) return false;
      // Ctrl/Cmd +/- to zoom the terminal font, Ctrl/Cmd+0 to reset. These
      // deliberately override canvas.zoomIn/zoomOut/zoomReset while the dock
      // terminal has focus, so they must CLAIM the key — without that the
      // canvas zoomed at the same time as the font.
      const withModifier = (event.ctrlKey || event.metaKey) && !event.altKey;
      if (withModifier) {
        if (event.key === '=' || event.key === '+') {
          applyFontSize(fontSizeRef.current + TERMINAL_FONT_SIZE_STEP);
          return claimTerminalKey(event);
        }
        if (event.key === '-' || event.key === '_') {
          applyFontSize(fontSizeRef.current - TERMINAL_FONT_SIZE_STEP);
          return claimTerminalKey(event);
        }
        if (event.key === '0') {
          applyFontSize(BASE_TERMINAL_FONT_SIZE);
          return claimTerminalKey(event);
        }
      }
      return arbitrateTerminalKey(event);
    });

    const api = window.canvasWorkspace?.pty;
    if (!api) {
      dismissBooting(true);
      term.writeln('\x1b[31mError: pty API not available\x1b[0m');
      return;
    }

    const showOutput = (data: string) => {
      if (!bootDismissTimerRef.current) dismissBooting();
      term.write(data);
      captureTerminalOutput(data);
      noteOutput();
    };
    const showExit = (code: number) => {
      dismissBooting(true);
      term.options.disableStdin = true;
      term.writeln(code < 0 ? '\r\n\x1b[2m[Terminal session is no longer running]\x1b[0m' : `\r\n\x1b[2m[Process exited with code ${code}]\x1b[0m`);
    };
    let detach: () => void;
    let initialStale = false;
    const spawnedCols = term.cols;
    const spawnedRows = term.rows;
    if (subscribeWorker) {
      // The backend owns this PTY. A view must never create or kill it.
      detach = subscribeWorker(sessionId, showOutput, showExit);
      api.resize(sessionId, term.cols, term.rows);
      dismissBooting(true);
    } else {
      const result = await api.spawn(sessionId, spawnedCols, spawnedRows, resolveSpawnCwd(),
        workspaceId === GLOBAL_CHAT_STORE_ID ? undefined : workspaceId);
      if (termRef.current !== term) {
        if (result.ok && result.leaseId) api.kill(sessionId, result.leaseId);
        return;
      }
      if (!result.ok) {
        dismissBooting(true);
        term.writeln(`\x1b[31mFailed to spawn shell: ${result.error}\x1b[0m`);
        return;
      }
      if (externalPtySessionId && result.reused) dismissBooting(true);
      detach = bindDockPty(api, sessionId, Boolean(externalPtySessionId), result, showOutput, showExit, (text) => {
        if (termRef.current === term) term.write(text);
      });
      if (!result.reused && (term.cols !== spawnedCols || term.rows !== spawnedRows)) {
        api.resize(sessionId, term.cols, term.rows);
      } else if (result.reused && (result.cols !== term.cols || result.rows !== term.rows)) {
        initialStale = true;
      }
    }

    const geometry = createDockGeometryTracker(api, sessionId, term, initialStale);
    const inputDisposable = term.onData((data) => {
      geometry.reclaimIfStale();
      api.write(sessionId, data);
      captureTerminalInput(data);
      if (data === '\r' || data === '\n') refreshCwd();
    });
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      geometry.clearStale();
      api.resize(sessionId, cols, rows);
    });

    cleanupRef.current = () => {
      detach();
      geometry.dispose();
      inputDisposable.dispose();
      resizeDisposable.dispose();
    };
  }, [applyFontSize, captureTerminalInput, captureTerminalOutput, dismissBooting, externalPtySessionId, focusOpenedTerminal, noteOutput, refreshCwd, resolveSpawnCwd, scheduleFit, sessionId, subscribeWorker, workspaceId]);

  useEffect(() => {
    if (!open) return;
    // Show the boot overlay right away on the first open (before the async
    // spawn); once the terminal exists this is a no-op.
    if (!termRef.current) {
      bootStartedAtRef.current = Date.now();
      setBooting(true);
    }
    void initTerminal();
    scheduleFit();
  }, [initTerminal, open, scheduleFit]);

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(scheduleFit);
    observer.observe(container);
    return () => observer.disconnect();
  }, [open, scheduleFit]);

  useEffect(() => {
    const handleResize = () => {
      setHeight((current) => clampHeight(current));
      scheduleFit();
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [scheduleFit]);

  useEffect(() => {
    return () => {
      if (bootDismissTimerRef.current) clearTimeout(bootDismissTimerRef.current);
      cleanupRef.current?.();
      termRef.current?.dispose();
      termRef.current = null;
      fitRef.current = null;
      spawnedRef.current = false;
      cleanupRef.current = null;
    };
  }, []);

  // Drag the top edge to resize (shared useDragResize hook). Handle sits on
  // the TOP edge of the bottom-anchored dock, so dragging up grows it (invert).
  // Re-fit xterm on every move and on release; the resizing class disables
  // transitions so the terminal tracks the handle. The hook owns the body
  // cursor + selection lock and the move/up listeners.
  const maxHeight = typeof window === 'undefined'
    ? DEFAULT_HEIGHT * 2
    : Math.max(MIN_HEIGHT, Math.round(window.innerHeight * MAX_VIEWPORT_RATIO));
  const resize = useDragResize({
    axis: 'y',
    value: height,
    min: MIN_HEIGHT,
    max: maxHeight,
    invert: true,
    onChange: (next) => {
      heightRef.current = next;
      setHeight(next);
      scheduleFit();
    },
    onDragStart: () => document.documentElement.classList.add(RESIZING_CLASS),
    onDragEnd: (finalHeight) => {
      document.documentElement.classList.remove(RESIZING_CLASS);
      try {
        window.localStorage.setItem(HEIGHT_STORAGE_KEY, String(finalHeight));
      } catch {
        // Height preference is best-effort.
      }
      scheduleFit();
    },
  });

  const handleMentionClose = useCallback(() => {
    setPickerOpen(false);
    termRef.current?.focus();
  }, []);

  const displayedCwd = compactPath(cwd || '~');
  const title = placement === 'pane'
    ? (terminalTitle || workspaceName || t('workspaceTerminal.title'))
    : t('workspaceTerminal.title');

  return (
    <section
      className={`workspace-terminal-dock workspace-terminal-dock--${placement}`}
      data-open={open}
      style={placement === 'bottom' ? { height: open ? height : 0 } : undefined}
      aria-label={t('workspaceTerminal.ariaLabel')}
      onMouseDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <div
        className="workspace-terminal-dock__resize"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('workspaceTerminal.resize')}
        onMouseDown={resize.onMouseDown}
      />
      {placement === 'bottom' && (
        <div className="workspace-terminal-dock__header">
          <div className="workspace-terminal-dock__title">
            <span className="workspace-terminal-dock__status" />
            <strong>{title}</strong>
            {workspaceName && <span>{workspaceName}</span>}
          </div>
          <code className="workspace-terminal-dock__cwd" title={cwd || '~'}>{displayedCwd}</code>
          <button
            type="button"
            className="workspace-terminal-dock__close"
            aria-label={t('workspaceTerminal.close')}
            title={t('workspaceTerminal.close')}
            onClick={onClose}
          >
            {t('workspaceTerminal.close')}
          </button>
        </div>
      )}
      <div
        className={`workspace-terminal-dock__body${mentionHintVisible ? ' workspace-terminal-dock__body--with-hint' : ''}`}
        onClick={(e) => {
          if ((e.target as Element | null)?.closest('.scrollbar, .workspace-terminal-dock__mention-hint-close')) return;
          termRef.current?.focus();
        }}
      >
        {pickerOpen && (
          <TerminalMentionPicker
            workspaceId={workspaceId}
            sessionId={sessionId}
            terminalId={terminalId}
            nodes={nodes}
            dockTabs={dockTabs}
            onClose={handleMentionClose}
          />
        )}
        <div ref={containerRef} className="workspace-terminal-dock__xterm" />
        {mentionHintVisible && !pickerOpen && (
          <div className="workspace-terminal-dock__mention-hint" role="status">
            <span>{t('terminal.mentionHint.prefix')}</span>
            <kbd>{formatShortcutId('terminal.mentionPicker')}</kbd>
            <span>{t('terminal.mentionHint.suffix')}</span>
            <button
              type="button"
              className="workspace-terminal-dock__mention-hint-close"
              aria-label={t('terminal.mentionHint.dismiss')}
              onClick={dismissMentionHint}
            >
              ×
            </button>
          </div>
        )}
        {booting && (
          <div className="workspace-terminal-dock__booting" aria-hidden="true">
            <span className="workspace-terminal-dock__spinner" />
            <span>{t('workspaceTerminal.starting')}</span>
          </div>
        )}
      </div>
    </section>
  );
};
