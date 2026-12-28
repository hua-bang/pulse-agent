import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { shouldSendMobilePtyResize } from './mobileTerminalInput';
import { getXtermCellMetrics, healXterm6ScrollState, isBlankBelowRow } from './mobileTerminalTheme';

export const DESKTOP_WIDTH_THRESHOLD_COLS = 10;
export const MIN_TUI_SAFE_ROWS = 28;
export const LEGACY_WORKER_COLS = 120;
export const LEGACY_WORKER_ROWS = 32;
export const XTERM_VERTICAL_PADDING_PX = 14;
export const XTERM_HORIZONTAL_PADDING_PX = 20;

export interface MobileStageControllerOptions {
  viewport: HTMLDivElement;
  container: HTMLDivElement;
  term: Terminal;
  fitAddon: FitAddon;
  minSafeRows: number;
  useAttachMode: boolean;
  getFontSize: () => number;
  isDisposed: () => boolean;
  isKeyboardOpen: () => boolean;
  isUserPannedUp: () => boolean;
  getWidthMode: () => 'fit' | 'desktop';
  setWidthMode: (mode: 'fit' | 'desktop') => void;
  getUserWidthOverride: () => 'fit' | 'desktop' | null;
  setUserWidthOverride: (mode: 'fit' | 'desktop' | null) => void;
  getRemoteSize: () => { cols: number; rows: number } | null;
  setRemoteSize: (size: { cols: number; rows: number }) => void;
  getFullFitRows: () => number;
  setFullFitRows: (rows: number) => void;
  getLastSentPtySize: () => { cols: number; rows: number } | null;
  setLastSentPtySize: (size: { cols: number; rows: number }) => void;
  onScrolledUpChange: (scrolledUp: boolean) => void;
  onResizePty: (cols: number, rows: number) => void;
}

export function createMobileTerminalStageController(opts: MobileStageControllerOptions) {
  let lastViewportWidth = 0;

  const syncScrollIndicators = () => {
    if (opts.isDisposed()) return;
    healXterm6ScrollState(opts.term);
    const buf = opts.term.buffer?.active;
    const stageMax = Math.max(0, opts.viewport.scrollHeight - opts.viewport.clientHeight);
    const stageScrolledUp = stageMax - opts.viewport.scrollTop > 4;
    const xtermScrolledUp = Boolean(buf && buf.type !== 'alternate' && buf.viewportY < buf.baseY);
    const hasScrollback = Boolean(
      (buf && buf.type !== 'alternate' && buf.baseY > 0) || stageMax > 4,
    );
    if (hasScrollback) {
      if (opts.viewport.dataset.hasScrollback !== 'true') {
        opts.viewport.dataset.hasScrollback = 'true';
      }
    } else if ('hasScrollback' in opts.viewport.dataset) {
      delete opts.viewport.dataset.hasScrollback;
    }
    opts.onScrolledUpChange(xtermScrolledUp || (opts.isUserPannedUp() && stageScrolledUp));
  };

  const syncCanvasHostPixels = (cols: number, rows: number, horizontalPan: boolean) => {
    const metrics = getXtermCellMetrics(opts.term, opts.getFontSize());
    const targetHeight = Math.ceil(rows * metrics.height + XTERM_VERTICAL_PADDING_PX);
    if (opts.viewport.clientHeight > 0 && targetHeight > opts.viewport.clientHeight + 2) {
      opts.container.style.height = `${targetHeight}px`;
    } else {
      opts.container.style.height = '100%';
    }
    if (horizontalPan) {
      const targetWidth = Math.ceil(cols * metrics.width + XTERM_HORIZONTAL_PADDING_PX + 14);
      opts.container.style.width = `${Math.max(opts.viewport.clientWidth, targetWidth)}px`;
    } else {
      opts.container.style.width = '100%';
    }
  };

  const alignStageToCursor = (allowUpward: boolean) => {
    if (opts.isDisposed() || opts.isUserPannedUp()) return;
    const buf = opts.term.buffer?.active;
    if (!buf || (buf.type !== 'alternate' && buf.viewportY < buf.baseY)) return;
    const maxScroll = Math.max(0, opts.viewport.scrollHeight - opts.viewport.clientHeight);
    if (maxScroll <= 2) {
      if (opts.viewport.scrollTop !== 0) opts.viewport.scrollTop = 0;
      return;
    }
    const { height: cellH } = getXtermCellMetrics(opts.term, opts.getFontSize());
    const cursorBottomPx = Math.ceil((buf.cursorY + 1) * cellH + XTERM_VERTICAL_PADDING_PX);
    const desiredTop = Math.max(
      0,
      Math.min(maxScroll, cursorBottomPx - opts.viewport.clientHeight),
    );
    if (allowUpward) {
      if (Math.abs(opts.viewport.scrollTop - desiredTop) > 2) {
        opts.viewport.scrollTop = desiredTop;
      }
      return;
    }
    // Monotonic downward follow on streaming chunks: NEVER jump upward on Ink `\x1b[<N>A`
    // cursor-up frames; only reset to top on a genuine screen clear (`clear` / Ctrl+L).
    if (desiredTop > opts.viewport.scrollTop + 2) {
      opts.viewport.scrollTop = desiredTop;
    } else if (buf.cursorY <= 1 && isBlankBelowRow(opts.term, 1) && opts.viewport.scrollTop > 0) {
      opts.viewport.scrollTop = 0;
    }
  };

  const syncPtySize = (cols: number, rows: number, force = false) => {
    if (opts.isDisposed() || opts.getWidthMode() === 'desktop') return;
    const isAlternateBuffer = opts.term.buffer?.active?.type === 'alternate';
    if (
      !shouldSendMobilePtyResize({
        cols,
        rows,
        lastSent: opts.getLastSentPtySize(),
        isAlternateBuffer,
        keyboardOpen: opts.isKeyboardOpen(),
        force,
      })
    ) {
      return;
    }
    opts.setLastSentPtySize({ cols, rows });
    opts.onResizePty(cols, rows);
  };

  const applyRemoteExactGeometry = (cols: number, rows: number) => {
    if (opts.isDisposed()) return;
    syncCanvasHostPixels(cols, rows, true);
    if (
      typeof opts.term.resize === 'function' &&
      (opts.term.cols !== cols || opts.term.rows !== rows)
    ) {
      opts.term.resize(cols, rows);
    }
    syncCanvasHostPixels(cols, rows, true);
    syncScrollIndicators();
    alignStageToCursor(true);
  };

  const measureViewportProposal = (): { cols: number; rows: number } | null => {
    const metrics = getXtermCellMetrics(opts.term, opts.getFontSize());
    const availW = opts.viewport.clientWidth - XTERM_HORIZONTAL_PADDING_PX - 14;
    const availH = opts.viewport.clientHeight - XTERM_VERTICAL_PADDING_PX;
    if (availW >= 120 && availH >= 48) {
      return {
        cols: Math.max(20, Math.floor(availW / metrics.width)),
        rows: Math.max(4, Math.floor(availH / metrics.height)),
      };
    }
    const prevH = opts.container.style.height;
    const prevW = opts.container.style.width;
    opts.container.style.width = '100%';
    opts.container.style.height = '100%';
    const proposed = opts.fitAddon.proposeDimensions();
    opts.container.style.width = prevW;
    opts.container.style.height = prevH;
    if (!proposed || !Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) {
      return null;
    }
    if (proposed.cols < 20 || proposed.rows < 1) return null;
    return proposed;
  };

  const applyFit = (forceResize = false) => {
    if (opts.isDisposed()) return;
    const remote = opts.getRemoteSize();
    if (opts.getWidthMode() === 'desktop' && remote) {
      applyRemoteExactGeometry(remote.cols, remote.rows);
      return;
    }
    const proposed = measureViewportProposal();
    if (!proposed) return;
    const curW = Math.round(opts.viewport.clientWidth);
    const widthChanged = lastViewportWidth > 0 && Math.abs(curW - lastViewportWidth) > 8;
    lastViewportWidth = curW;

    if (!opts.isKeyboardOpen() || widthChanged) {
      opts.setFullFitRows(Math.max(opts.minSafeRows, proposed.rows));
    } else if (proposed.rows > opts.getFullFitRows()) {
      opts.setFullFitRows(proposed.rows);
    }

    const targetCols = proposed.cols;
    const targetRows = Math.max(opts.minSafeRows, opts.getFullFitRows());
    const prevCols = opts.term.cols;
    const prevRows = opts.term.rows;
    syncCanvasHostPixels(targetCols, targetRows, false);
    if (
      typeof opts.term.resize === 'function' &&
      (opts.term.cols !== targetCols || opts.term.rows !== targetRows)
    ) {
      opts.term.resize(targetCols, targetRows);
    }
    syncCanvasHostPixels(targetCols, targetRows, false);
    syncScrollIndicators();
    alignStageToCursor(true);
    if (forceResize && opts.term.cols === prevCols && opts.term.rows === prevRows) {
      syncPtySize(opts.term.cols, opts.term.rows, true);
    }
  };

  const handleRemoteGeometry = (cols: number, rows?: number) => {
    if (opts.isDisposed() || !Number.isFinite(cols) || cols < 2) return;
    const safeRows =
      typeof rows === 'number' && Number.isFinite(rows) && rows >= 2
        ? rows
        : (opts.getRemoteSize()?.rows ?? LEGACY_WORKER_ROWS);
    opts.setRemoteSize({ cols, rows: safeRows });
    const localProposal = measureViewportProposal();
    const localCols = localProposal?.cols ?? opts.term.cols;
    const localRows = localProposal?.rows ?? opts.term.rows;
    const needsExactRemoteCanvas =
      cols > localCols + DESKTOP_WIDTH_THRESHOLD_COLS ||
      (opts.useAttachMode && (cols !== localCols || safeRows > localRows));
    if (needsExactRemoteCanvas && opts.getUserWidthOverride() !== 'fit') {
      opts.setWidthMode('desktop');
      applyRemoteExactGeometry(cols, safeRows);
    }
  };

  const toggleWidthMode = () => {
    if (opts.getWidthMode() === 'desktop') {
      opts.setUserWidthOverride('fit');
      opts.setWidthMode('fit');
      opts.viewport.scrollLeft = 0;
      opts.container.style.width = '100%';
      opts.container.style.height = '100%';
      const proposed = opts.fitAddon.proposeDimensions();
      if (proposed && proposed.cols >= 20) {
        const safeRows = Math.max(MIN_TUI_SAFE_ROWS, opts.getFullFitRows(), proposed.rows);
        const metrics = getXtermCellMetrics(opts.term, opts.getFontSize());
        const targetH = Math.ceil(safeRows * metrics.height + XTERM_VERTICAL_PADDING_PX);
        opts.container.style.height =
          targetH > opts.viewport.clientHeight + 2 ? `${targetH}px` : '100%';
        opts.term.resize(proposed.cols, safeRows);
        opts.setLastSentPtySize({ cols: proposed.cols, rows: safeRows });
        opts.onResizePty(proposed.cols, safeRows);
      }
      return;
    }
    const remoteSize = opts.getRemoteSize();
    if (remoteSize) {
      opts.setUserWidthOverride('desktop');
      opts.setWidthMode('desktop');
      applyRemoteExactGeometry(remoteSize.cols, remoteSize.rows);
    }
  };

  return {
    syncScrollIndicators,
    alignStageToCursor,
    syncPtySize,
    applyRemoteExactGeometry,
    applyFit,
    handleRemoteGeometry,
    toggleWidthMode,
  };
}
