/**
 * The keyboard escape hatch out of a focused terminal.
 *
 * A focused terminal is a keyboard black hole by construction: xterm's helper
 * element is a `<textarea>`, so `useCanvasKeyboard`/`useAppShortcuts` drop
 * every non-`editable: 'allow'` shortcut typed into it, and Ctrl-chords
 * rightly belong to the shell. Without a way back out, the mouse is the only
 * exit — which is what `TerminalNodeBody` fixed with a double-Escape while
 * the coding-agent node and the workspace terminal dock shipped without one
 * at all, each having hand-rolled its own xterm key handler.
 *
 * `decideTerminalKey` (in `./terminal`) is the pure arbitration rule and stays
 * there, next to its own tests. This module owns the two stateful halves that
 * every surface would otherwise copy: the double-Escape timestamp, and the
 * blur sequence that actually hands focus back.
 *
 * Kept out of `./terminal` because that file sits at the 500-line governance
 * ceiling, not because the concern is different.
 */
import { decideTerminalKey } from './terminal';

/** The subset of xterm's Terminal this module needs. */
interface BlurrableTerminal {
  blur?: () => void;
}

/**
 * Hand focus back to the host document, so the shortcut layer's editable
 * guard stops treating xterm's helper textarea as "the user is typing".
 *
 * All three steps matter: xterm's own `blur()` clears its internal focus
 * state, the container blur covers a surface whose wrapper took focus, and
 * the `activeElement` blur is the backstop for the helper textarea itself,
 * which is not either of those elements.
 */
export const releaseTerminalFocus = (
  term: BlurrableTerminal | null | undefined,
  container: HTMLElement | null | undefined,
): void => {
  term?.blur?.();
  container?.blur?.();
  (document.activeElement as HTMLElement | null)?.blur?.();
};

interface TerminalKeyArbiterOptions {
  /** Read lazily — the terminal is created after the handler is attached. */
  getTerminal: () => BlurrableTerminal | null | undefined;
  getContainer: () => HTMLElement | null | undefined;
  /** Injectable for tests; defaults to `performance.now()`. */
  now?: () => number;
}

/**
 * Builds the verdict function for an xterm `attachCustomKeyEventHandler`:
 * returns what that handler must return (`true` = let xterm have the key).
 *
 * Owns the double-Escape window internally, so no surface hand-rolls the
 * timestamp bookkeeping. Note the reset on release: after a hatch fires, the
 * next Escape starts a fresh pair rather than instantly re-triggering.
 */
export const createTerminalKeyArbiter = ({
  getTerminal,
  getContainer,
  now = () => performance.now(),
}: TerminalKeyArbiterOptions) => {
  // NOT 0: `decideTerminalKey` asks whether `now - lastEscapeAt` is inside
  // the hatch window, so a 0 sentinel means "a previous Escape at time 0" —
  // and a first Escape pressed while the clock is still under
  // TERMINAL_ESCAPE_HATCH_MS would release focus on its own. -Infinity is
  // the honest "no previous Escape".
  let lastEscapeAt = Number.NEGATIVE_INFINITY;
  return (event: KeyboardEvent): boolean => {
    const decision = decideTerminalKey(event, lastEscapeAt, now());
    if (event.key === 'Escape') {
      lastEscapeAt = decision === 'release-focus' ? Number.NEGATIVE_INFINITY : now();
    }
    if (decision === 'release-focus') {
      releaseTerminalFocus(getTerminal(), getContainer());
      return false;
    }
    return decision === 'terminal';
  };
};

export interface CanvasPeerGeometrySyncOptions {
  api: {
    write: (id: string, data: string) => void;
    resize: (id: string, cols: number, rows: number) => void;
    onRemoteResize?: (
      id: string,
      listener: (size: { cols: number; rows: number }) => void,
    ) => () => void;
  };
  sessionId: string;
  term: {
    cols: number;
    rows: number;
    resize?: (cols: number, rows: number) => void;
    onData: (listener: (data: string) => void) => { dispose: () => void };
    onResize: (listener: (size: { cols: number; rows: number }) => void) => { dispose: () => void };
  };
  passiveInitially: boolean;
  initialRemote?: { cols?: number; rows?: number };
  refitToContainer?: () => void;
  onUserInput?: (data: string) => void;
}

/**
 * Keep a Canvas terminal node's local xterm `(cols, rows)` 1:1 with a shared/reused
 * remote PTY while passive (preventing narrow-node soft-wrap slot-machine scrolling),
 * and reclaim local container geometry only when the user actually types into the node.
 */
export const bindCanvasPeerGeometrySync = ({
  api,
  sessionId,
  term,
  passiveInitially,
  initialRemote,
  refitToContainer,
  onUserInput,
}: CanvasPeerGeometrySyncOptions) => {
  let hasUserInput = !passiveInitially;
  let stale = passiveInitially;
  let suppressLocalResize = false;
  let remoteSize: { cols: number; rows: number } | null = null;

  const resizeLocalSilently = (cols: number, rows: number) => {
    if (typeof term.resize !== 'function') return;
    if (term.cols === cols && term.rows === rows) return;
    suppressLocalResize = true;
    try {
      term.resize(cols, rows);
    } finally {
      suppressLocalResize = false;
    }
  };

  const adoptRemoteGeometry = (cols?: number, rows?: number) => {
    if (typeof cols !== 'number' || !Number.isFinite(cols) || cols < 2) return;
    const safeRows =
      typeof rows === 'number' && Number.isFinite(rows) && rows >= 2
        ? rows
        : remoteSize?.rows ?? term.rows;
    remoteSize = { cols, rows: safeRows };
    if (cols !== term.cols || safeRows !== term.rows) {
      stale = true;
      resizeLocalSilently(cols, safeRows);
    }
  };

  if (passiveInitially && initialRemote?.cols) {
    adoptRemoteGeometry(initialRemote.cols, initialRemote.rows);
  }

  const removeRemoteResize = api.onRemoteResize?.(sessionId, ({ cols, rows }) => {
    if (cols !== term.cols || rows !== term.rows) {
      hasUserInput = false;
      adoptRemoteGeometry(cols, rows);
    } else {
      remoteSize = { cols, rows };
    }
  });

  const dataDisp = term.onData((input: string) => {
    hasUserInput = true;
    if (stale) {
      stale = false;
      refitToContainer?.();
      api.resize(sessionId, term.cols, term.rows);
    }
    api.write(sessionId, input);
    onUserInput?.(input);
  });

  const resizeDisp = term.onResize(({ cols, rows }) => {
    if (suppressLocalResize) return;
    if (!hasUserInput && remoteSize) {
      stale = true;
      resizeLocalSilently(remoteSize.cols, remoteSize.rows);
      return;
    }
    if (!passiveInitially || hasUserInput) {
      stale = false;
      api.resize(sessionId, cols, rows);
    }
  });

  return {
    dispose: () => {
      removeRemoteResize?.();
      dataDisp.dispose();
      resizeDisp.dispose();
    },
  };
};

