import { useEffect, useRef, useState } from 'react';
import { AGENT_REGISTRY } from '../../../../../../config/agentRegistry';
import {
  nodeTerminalTarget,
  requestOpenWorkerTerminal,
} from '../../../../../../shared/workerTerminalEvents';
import type { CanvasNode } from '../../../../../../types';

export type MobilePtyStatusKey =
  | 'working'
  | 'online'
  | 'unknown'
  | 'idle'
  | 'waiting'
  | 'done'
  | 'error'
  | 'setup';

export interface MobilePtyMeta {
  kindLabel: string;
  baseStatusKey: MobilePtyStatusKey;
  cwdLabel: string;
  promptLabel: string;
  sessionId: string;
  savedScrollback: string;
  agentTeamId: string;
  agentTeamAgentId: string;
  shouldFetchLive: boolean;
}

const FALLBACK_AGENT_LABELS: Record<string, string> = {
  'gemini-cli': 'Gemini CLI',
  cursor: 'Cursor',
  opencode: 'OpenCode',
};

function resolveAgentKindLabel(rawAgentType: string): string {
  if (!rawAgentType) return 'Agent';
  return (
    AGENT_REGISTRY.find((agent) => agent.id === rawAgentType)?.label ??
    FALLBACK_AGENT_LABELS[rawAgentType] ??
    rawAgentType
  );
}

const STATUS_LABELS_ZH: Record<MobilePtyStatusKey, string> = {
  working: '执行中',
  online: '会话在线',
  unknown: '状态未知',
  idle: '空闲',
  waiting: '等待中',
  done: '已结束',
  error: '出错',
  setup: '待启动',
};

const STATUS_LABELS_EN: Record<MobilePtyStatusKey, string> = {
  working: 'Working',
  online: 'Session online',
  unknown: 'Status unknown',
  idle: 'Idle',
  waiting: 'Waiting',
  done: 'Finished',
  error: 'Error',
  setup: 'Not started',
};

function isEnglishDocLang(): boolean {
  return typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en');
}

const BASE_POLL_INTERVAL_MS = 4000;
const MAX_BACKOFF_INTERVAL_MS = 30_000;
const MAX_LINE_CHARS = 140;
const SCROLLBACK_FETCH_CHARS = 4800;
const LONE_BRAILLE_SPINNER_RE = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]$/u;

export const getMobilePtyStatusLabel = (key: MobilePtyStatusKey, en = isEnglishDocLang()): string =>
  (en ? STATUS_LABELS_EN : STATUS_LABELS_ZH)[key];

export function resolvePreviewLineCount(
  nodeHeight: number | undefined,
  explicitMaxLines?: number,
): number {
  if (typeof explicitMaxLines === 'number') return explicitMaxLines;
  const h = typeof nodeHeight === 'number' && Number.isFinite(nodeHeight) ? nodeHeight : 440;
  return Math.max(8, Math.min(36, Math.floor((h - 84) / 18)));
}

/** Strip ANSI/VT escape sequences and apply terminal carriage-return overwrites. */
export function stripTerminalAnsi(raw: string): string {
  const withoutOsc = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  const withoutCsi = withoutOsc.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const withoutEsc = withoutCsi.replace(/\x1b[@-Z\\-_]/g, '');
  const normalized = withoutEsc.replace(/\r\n/g, '\n');
  return normalized
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const parts = line.split('\r');
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (parts[i].trim().length > 0) return parts[i];
      }
      return '';
    })
    .join('\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

/** Extract the latest non-empty plain-text lines from real terminal/agent output. */
export function extractRecentOutputLines(raw: string | undefined, maxLines: number): string[] {
  if (!raw || maxLines <= 0) return [];
  const cleaned = stripTerminalAnsi(raw);
  const nonEmpty = cleaned
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !LONE_BRAILLE_SPINNER_RE.test(trimmed);
    });
  return nonEmpty
    .slice(-maxLines)
    .map((line) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line));
}

function formatCwdBasename(cwd: unknown): string {
  if (typeof cwd !== 'string') return '';
  const trimmed = cwd.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function mapTeamActivityStatus(raw: string | undefined): MobilePtyStatusKey | null {
  switch (raw?.toLowerCase()) {
    case 'working':
    case 'busy':
    case 'running':
      return 'working';
    case 'idle':
      return 'idle';
    case 'waiting':
    case 'blocked':
      return 'waiting';
    case 'done':
    case 'completed':
      return 'done';
    case 'error':
    case 'failed':
      return 'error';
    default:
      return null;
  }
}

export function resolveMobilePtyMeta(node: CanvasNode, en = isEnglishDocLang()): MobilePtyMeta {
  const data = (node.data ?? {}) as Record<string, unknown>;
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  const savedScrollback = typeof data.scrollback === 'string' ? data.scrollback : '';
  const cwdLabel = formatCwdBasename(data.cwd);

  if (node.type === 'terminal') {
    return {
      kindLabel: en ? 'Terminal' : '终端',
      baseStatusKey: sessionId ? 'unknown' : 'idle',
      cwdLabel,
      promptLabel: '',
      sessionId,
      savedScrollback,
      agentTeamId: '',
      agentTeamAgentId: '',
      shouldFetchLive: Boolean(sessionId),
    };
  }

  const rawAgentType = typeof data.agentType === 'string' ? data.agentType.trim() : '';
  const kindLabel = resolveAgentKindLabel(rawAgentType);
  const rawStatus = typeof data.status === 'string' ? data.status : '';
  const viewMode = typeof data.viewMode === 'string' ? data.viewMode : '';
  const agentTeamId = typeof data.agentTeamId === 'string' ? data.agentTeamId.trim() : '';
  const agentTeamAgentId =
    typeof data.agentTeamAgentId === 'string' ? data.agentTeamAgentId.trim() : '';

  // Never treat `data.status === 'running'` (PTY lifecycle) or a bare `sessionId` as
  // confirmed task execution; without a real activity signal it stays `unknown` until
  // live probe confirms the session is online (`online`).
  let baseStatusKey: MobilePtyStatusKey = 'unknown';
  if (rawStatus === 'done') baseStatusKey = 'done';
  else if (rawStatus === 'error') baseStatusKey = 'error';
  else if (viewMode === 'setup' && !savedScrollback && rawStatus !== 'running')
    baseStatusKey = 'setup';
  else if (rawStatus === 'idle') baseStatusKey = 'idle';

  const rawPrompt =
    typeof data.lastInitPrompt === 'string' && data.lastInitPrompt.trim()
      ? data.lastInitPrompt
      : typeof data.inlinePrompt === 'string' && data.inlinePrompt.trim()
        ? data.inlinePrompt
        : '';
  const promptLabel = rawPrompt.replace(/\s+/g, ' ').trim().slice(0, 96);

  return {
    kindLabel,
    baseStatusKey,
    cwdLabel,
    promptLabel,
    sessionId,
    savedScrollback,
    agentTeamId,
    agentTeamAgentId,
    shouldFetchLive: Boolean(sessionId) && (rawStatus === 'running' || viewMode === 'running'),
  };
}

/**
 * Resolves the honest user-facing status badge:
 * 1. Confirmed team worker activity status (working / idle / waiting / done / error)
 * 2. Unambiguous node lifecycle state (done / error / setup / idle)
 * 3. Live PTY confirmed -> `会话在线` (never falsely labeled as actively working)
 * 4. Unverified session -> `状态未知`
 */
export function resolveMobilePtyDisplayStatus(
  meta: MobilePtyMeta,
  opts: { liveReachable?: boolean; teamAgentStatus?: string; en?: boolean } = {},
): { key: MobilePtyStatusKey; label: string } {
  const en = opts.en ?? isEnglishDocLang();
  const fromTeam = mapTeamActivityStatus(opts.teamAgentStatus);
  if (fromTeam) return { key: fromTeam, label: getMobilePtyStatusLabel(fromTeam, en) };
  if (meta.baseStatusKey === 'unknown' && opts.liveReachable) {
    return { key: 'online', label: getMobilePtyStatusLabel('online', en) };
  }
  return { key: meta.baseStatusKey, label: getMobilePtyStatusLabel(meta.baseStatusKey, en) };
}

interface MobilePtyPreviewProps {
  node: CanvasNode;
  workspaceId?: string;
  maxLines?: number;
  compact?: boolean;
  showTitle?: boolean;
  readOnly?: boolean;
}

/**
 * Lightweight read-only live preview for Coding Agent and Terminal nodes on mobile H5.
 * Reads real activity status (when available) and recent scrollback lines via HTTP
 * `pty.getScrollback` with backoff retry — no xterm.js and no interactive PTY stream.
 */
export const MobilePtyPreview = ({
  node,
  workspaceId,
  maxLines,
  compact = false,
  showTitle = false,
  readOnly = false,
}: MobilePtyPreviewProps) => {
  const meta = resolveMobilePtyMeta(node);
  const resolvedMaxLines = resolvePreviewLineCount(
    node.height,
    maxLines ?? (compact ? 4 : undefined),
  );
  const [liveText, setLiveText] = useState<string | undefined>(undefined);
  const [liveReachable, setLiveReachable] = useState(false);
  const [teamAgentStatus, setTeamAgentStatus] = useState<string | undefined>(undefined);
  const failuresRef = useRef(0);

  useEffect(() => {
    failuresRef.current = 0;
    setLiveText(undefined);
    setLiveReachable(false);
    setTeamAgentStatus(undefined);

    const readScrollback =
      meta.shouldFetchLive && meta.sessionId
        ? window.canvasWorkspace?.pty?.getScrollback
        : undefined;
    const readTeamSnapshot =
      workspaceId && meta.agentTeamId && meta.agentTeamAgentId
        ? window.canvasWorkspace?.agentTeams?.snapshot
        : undefined;

    if (!readScrollback && !readTeamSnapshot) return;

    let cancelled = false;
    let timer: number | null = null;

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void pollOnce();
      }, delayMs);
    };

    const pollOnce = async () => {
      if (cancelled) return;
      if (
        typeof document !== 'undefined' &&
        (document.visibilityState === 'hidden' ||
          document.documentElement.dataset.pulsePinching === 'true')
      ) {
        scheduleNext(BASE_POLL_INTERVAL_MS);
        return;
      }

      let hadFailure = false;

      if (readTeamSnapshot && workspaceId && meta.agentTeamId && meta.agentTeamAgentId) {
        try {
          const snapRes = await readTeamSnapshot(workspaceId, meta.agentTeamId);
          if (!cancelled && snapRes?.ok && snapRes.snapshot?.runtime?.agents) {
            const matched = snapRes.snapshot.runtime.agents.find(
              (a) => a.id === meta.agentTeamAgentId,
            );
            if (matched?.status) setTeamAgentStatus(matched.status);
          }
        } catch {
          // Optional real activity source; ignore when unavailable on web host.
        }
      }

      if (readScrollback && meta.sessionId) {
        try {
          const res = await readScrollback(meta.sessionId, SCROLLBACK_FETCH_CHARS);
          if (cancelled) return;
          if (res?.ok && typeof res.text === 'string') {
            failuresRef.current = 0;
            setLiveReachable(true);
            setLiveText(res.text);
          } else {
            hadFailure = true;
            setLiveReachable(false);
          }
        } catch {
          if (cancelled) return;
          hadFailure = true;
          setLiveReachable(false);
        }
      }

      if (hadFailure) {
        failuresRef.current = Math.min(failuresRef.current + 1, 4);
        const backoff = Math.min(
          MAX_BACKOFF_INTERVAL_MS,
          BASE_POLL_INTERVAL_MS * 2 ** (failuresRef.current - 1),
        );
        scheduleNext(backoff);
      } else {
        scheduleNext(BASE_POLL_INTERVAL_MS);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && !cancelled) {
        failuresRef.current = 0;
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
        void pollOnce();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    void pollOnce();

    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [meta.agentTeamAgentId, meta.agentTeamId, meta.sessionId, meta.shouldFetchLive, workspaceId]);

  const displayStatus = resolveMobilePtyDisplayStatus(meta, { liveReachable, teamAgentStatus });
  const effectiveOutput =
    liveText !== undefined && liveText.trim().length > 0 ? liveText : meta.savedScrollback;
  const lines = extractRecentOutputLines(effectiveOutput, resolvedMaxLines);
  const terminalTarget = !compact && !readOnly ? nodeTerminalTarget(node, workspaceId) : null;

  const en = isEnglishDocLang();

  return (
    <div
      className={`canvas-node-mobile-pty${compact ? ' canvas-node-mobile-pty--compact' : ''}`}
      data-mobile-pty-status={displayStatus.key}
    >
      <div className="canvas-node-mobile-pty__meta">
        <span className="canvas-node-mobile-pty__kind">{meta.kindLabel}</span>
        <span
          className={`canvas-node-mobile-pty__status canvas-node-mobile-pty__status--${displayStatus.key}`}
        >
          {displayStatus.label}
        </span>
        {meta.cwdLabel && <span className="canvas-node-mobile-pty__cwd">{meta.cwdLabel}</span>}
        {!compact && terminalTarget && (
          <button
            type="button"
            className="canvas-node-mobile-pty__open-btn"
            aria-label={en ? 'Open fullscreen terminal' : '打开全屏终端'}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              requestOpenWorkerTerminal(terminalTarget);
            }}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M6 3.5h6.5V10M12 4L4 12"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
      </div>
      {showTitle && (
        <div className="canvas-node-mobile-lite__title">{node.title || meta.kindLabel}</div>
      )}
      {lines.length > 0 ? (
        <pre className="canvas-node-mobile-pty__output">{lines.join('\n')}</pre>
      ) : (
        <div className="canvas-node-mobile-pty__empty-wrap">
          {meta.promptLabel && (
            <div className="canvas-node-mobile-pty__prompt">
              {en ? 'Task' : '任务'}: {meta.promptLabel}
            </div>
          )}
          <div className="canvas-node-mobile-pty__empty">
            {en ? 'No output yet' : '暂无可用输出'}
          </div>
        </div>
      )}
    </div>
  );
};
