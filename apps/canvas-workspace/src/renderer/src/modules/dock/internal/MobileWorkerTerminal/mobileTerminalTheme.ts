import type { Terminal } from '@xterm/xterm';

export const ORCA_DARK_THEME = {
  background: '#191c22',
  foreground: '#e6e9ef',
  cursor: '#ffffff',
  cursorAccent: '#191c22',
  selectionBackground: 'rgba(91, 147, 255, 0.34)',
  black: '#1f232b',
  red: '#f7768e',
  green: '#9ece6a',
  yellow: '#e0af68',
  blue: '#7aa2f7',
  magenta: '#bb9af7',
  cyan: '#7dcfff',
  white: '#c0caf5',
  brightBlack: '#666e80',
  brightRed: '#ff8ea3',
  brightGreen: '#b3e084',
  brightYellow: '#f0c47e',
  brightBlue: '#93b6ff',
  brightMagenta: '#ccaef9',
  brightCyan: '#99dcff',
  brightWhite: '#f4f6fa',
};

export function toControlChar(data: string): string | null {
  if (data.length !== 1) return null;
  const code = data.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  return null;
}

export function focusTerminalWithoutScroll(term: Terminal | null): void {
  if (!term) return;
  const textarea = term.textarea;
  if (textarea && typeof textarea.focus === 'function') {
    try {
      textarea.focus({ preventScroll: true });
      return;
    } catch {
      // Fall back to standard xterm focus.
    }
  }
  term.focus();
}

export function getXtermCellMetrics(
  term: Terminal,
  fallbackFontSize: number,
): { width: number; height: number } {
  const cell = (
    term as {
      _core?: {
        _renderService?: {
          dimensions?: { css?: { cell?: { width?: number; height?: number } } };
        };
      };
    }
  )._core?._renderService?.dimensions?.css?.cell;
  const height =
    typeof cell?.height === 'number' && Number.isFinite(cell.height) && cell.height >= 8 && cell.height <= 64
      ? cell.height
      : Math.max(12, fallbackFontSize * 1.32);
  const width =
    typeof cell?.width === 'number' && Number.isFinite(cell.width) && cell.width >= 4 && cell.width <= 40
      ? cell.width
      : Math.max(6, fallbackFontSize * 0.6);
  return { width, height };
}

/**
 * Work around two @xterm/xterm@6.0.0 internal scroll-state bugs:
 * 1. `InputHandler.eraseInDisplay(3)` (`\x1b[3J`) resets `ybase = 0; ydisp = 0`
 *    without clearing `BufferService.isUserScrolling`, freezing subsequent auto-scroll.
 * 2. `Viewport._sync` skips updating `_latestYDisp` when streaming output advances
 *    `ydisp`, leaving `_latestYDisp` stale so a later `scrollLines` jumps wildly.
 */
export function healXterm6ScrollState(term: Terminal): void {
  const buf = term.buffer?.active;
  if (!buf) return;
  const core = (
    term as {
      _core?: {
        _bufferService?: { isUserScrolling?: boolean };
        viewport?: { _latestYDisp?: number };
      };
    }
  )._core;
  if (!core) return;
  if (buf.baseY === 0 && buf.viewportY === 0 && core._bufferService?.isUserScrolling) {
    core._bufferService.isUserScrolling = false;
  }
  if (core.viewport && typeof core.viewport._latestYDisp === 'number' && buf.viewportY === buf.baseY) {
    core.viewport._latestYDisp = buf.viewportY;
  }
}

export function isBlankBelowRow(term: Terminal, maxRowInclusive: number): boolean {
  const buf = term.buffer?.active;
  if (!buf || buf.baseY > 0) return false;
  for (let r = maxRowInclusive + 1; r < term.rows; r += 1) {
    const line = buf.getLine(r);
    if (line && line.translateToString(true).length > 0) return false;
  }
  return true;
}

/** Extract readable plain text from the active xterm buffer for mobile Copy Mode. */
export function extractTerminalText(
  term: Terminal,
  scope: 'screen' | 'recent',
  maxLines = 250,
): string {
  const buf = term.buffer?.active;
  if (!buf) return '';
  const start =
    scope === 'screen' ? Math.max(0, buf.viewportY) : Math.max(0, buf.length - maxLines);
  const end =
    scope === 'screen'
      ? Math.min(buf.length, buf.viewportY + Math.max(1, term.rows))
      : buf.length;
  const lines: string[] = [];
  for (let i = start; i < end; i += 1) {
    const line = buf.getLine(i);
    if (!line) continue;
    const nextWrapped = i + 1 < end && Boolean(buf.getLine(i + 1)?.isWrapped);
    const text = line.translateToString(!nextWrapped);
    if (line.isWrapped && lines.length > 0) {
      lines[lines.length - 1] += text;
    } else {
      lines.push(text);
    }
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

