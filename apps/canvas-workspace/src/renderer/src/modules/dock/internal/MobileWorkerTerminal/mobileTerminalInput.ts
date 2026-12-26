import type { Terminal } from '@xterm/xterm';

export interface MobilePtyResizeDecisionInput {
  cols: number;
  rows: number;
  lastSent: { cols: number; rows: number } | null;
  isAlternateBuffer: boolean;
  keyboardOpen: boolean;
  force?: boolean;
}

const FULL_HEIGHT_EXPANSION_THRESHOLD_ROWS = 6;

/**
 * Decide whether a local xterm geometry change should propagate to the remote PTY.
 *
 * On mobile web/H5, opening or closing the soft keyboard or accessory subbars
 * (Ctrl / D-pad / Compose) changes container height while `cols` stays fixed.
 * Sending `pty.resize()` (`SIGWINCH`) for those height-only transitions causes
 * Ink/TUI CLIs (Claude Code, Codex, etc.) to clear and redraw their full history
 * from top to bottom on every keyboard toggle.
 */
export function shouldSendMobilePtyResize({
  cols,
  rows,
  lastSent,
  isAlternateBuffer,
  keyboardOpen,
  force = false,
}: MobilePtyResizeDecisionInput): boolean {
  if (!lastSent) return true;
  if (cols === lastSent.cols && rows === lastSent.rows) return force;
  if (cols !== lastSent.cols) return true;
  if (isAlternateBuffer) return true;
  return !keyboardOpen && rows - lastSent.rows >= FULL_HEIGHT_EXPANSION_THRESHOLD_ROWS;
}

/**
 * Fallback bridge for @xterm/xterm@6.0.0 on iOS/mobile virtual keyboards.
 *
 * When a mobile soft keyboard inserts Space (keyCode 32), numbers (0-9), or
 * punctuation, WebKit often fires `keydown` (keyCode 0 or 32, leaving xterm's
 * `_keyDownSeen = true` without emitting data), skips `keypress` (or fires it
 * with `charCode = 0`), and delivers the character via `input` (`insertText`,
 * `composed = true`). xterm's `_inputEvent` checks `(!e.composed || !_keyDownSeen)`
 * and drops it.
 *
 * This bridge observes whether xterm emitted `onData` during the current key
 * turn and forwards unconsumed non-composing text input through `term.input()`.
 */
export function installMobileTerminalInputBridge(term: Terminal): () => void {
  const textarea = term.textarea;
  if (!textarea) return () => {};

  textarea.setAttribute('autocomplete', 'off');
  textarea.setAttribute('autocorrect', 'off');
  textarea.setAttribute('autocapitalize', 'off');
  textarea.setAttribute('spellcheck', 'false');
  textarea.setAttribute('enterkeyhint', 'send');

  let isComposing = false;
  let handledInTurn = false;
  let pendingImeKeyDown = false;
  let textareaLengthBeforeKeyDown = 0;
  let compositionResetTimer: number | null = null;
  let imeKeyDownTimer: number | null = null;

  const clearCompositionTimer = () => {
    if (compositionResetTimer !== null) {
      window.clearTimeout(compositionResetTimer);
      compositionResetTimer = null;
    }
  };

  const clearImeKeyDownTimer = () => {
    if (imeKeyDownTimer !== null) {
      window.clearTimeout(imeKeyDownTimer);
      imeKeyDownTimer = null;
    }
  };

  if (typeof term.attachCustomKeyEventHandler === 'function') {
    term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      if (event.type === 'keydown') {
        handledInTurn = false;
        textareaLengthBeforeKeyDown = textarea.value.length;
        clearImeKeyDownTimer();
        pendingImeKeyDown = event.keyCode === 229 || event.key === 'Process';
        if (pendingImeKeyDown) {
          // Match xterm CompositionHelper._handleAnyTextareaChanges() tick:
          // if no composition started, release the guard on the next tick.
          imeKeyDownTimer = window.setTimeout(() => {
            imeKeyDownTimer = null;
            if (!isComposing) pendingImeKeyDown = false;
          }, 0);
        }
      } else if (event.type === 'keyup') {
        handledInTurn = false;
        clearImeKeyDownTimer();
        pendingImeKeyDown = false;
      }
      return true;
    });
  }

  const dataDisp = term.onData(() => {
    handledInTurn = true;
  });

  const onCompositionStart = () => {
    clearCompositionTimer();
    isComposing = true;
  };

  const onCompositionEnd = () => {
    clearCompositionTimer();
    // Keep composing flag through the same tick because WebKit can fire an
    // `input` event alongside `compositionend` while CompositionHelper commits
    // asynchronously in setTimeout(..., 0).
    compositionResetTimer = window.setTimeout(() => {
      compositionResetTimer = null;
      isComposing = false;
      pendingImeKeyDown = false;
    }, 0);
  };

  const onInput = (rawEvent: Event) => {
    const event = rawEvent as InputEvent;
    const isControlInput =
      event.inputType === 'deleteContentBackward' ||
      event.inputType === 'insertLineBreak' ||
      event.inputType === 'insertParagraph';
    // Android Gboard fires keydown(229) before deleteContentBackward / insertLineBreak
    // while textarea.value was empty before the key, so xterm's CompositionHelper ignores it.
    const allowEmptyControl =
      isControlInput && !isComposing && !event.isComposing && textareaLengthBeforeKeyDown === 0;
    const skip =
      isComposing ||
      event.isComposing ||
      handledInTurn ||
      (pendingImeKeyDown && !allowEmptyControl);
    const wasHandled = handledInTurn;
    handledInTurn = false;
    if (!isComposing) pendingImeKeyDown = false;
    if (skip) {
      // Clear stale characters when xterm already consumed the key so mobile
      // predictive keyboards do not later issue duplicate insertReplacementText.
      if (wasHandled && !isComposing && !event.isComposing) {
        textarea.value = '';
      }
      return;
    }

    let payload: string | null = null;
    if (
      (event.inputType === 'insertText' || event.inputType === 'insertReplacementText') &&
      typeof event.data === 'string' &&
      event.data.length > 0
    ) {
      payload = event.data;
    } else if (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph') {
      payload = '\r';
    } else if (event.inputType === 'deleteContentBackward') {
      payload = '\x7f';
    }

    if (!payload) return;
    if (typeof term.input === 'function') {
      term.input(payload, true);
      // term.input() synchronously fires onData -> handledInTurn = true; clear it
      // so consecutive input events without an intervening keydown/keyup still work.
      handledInTurn = false;
    }
    textarea.value = '';
    textareaLengthBeforeKeyDown = 0;
  };

  textarea.addEventListener('compositionstart', onCompositionStart);
  textarea.addEventListener('compositionend', onCompositionEnd);
  textarea.addEventListener('input', onInput);

  return () => {
    clearCompositionTimer();
    clearImeKeyDownTimer();
    dataDisp.dispose();
    textarea.removeEventListener('compositionstart', onCompositionStart);
    textarea.removeEventListener('compositionend', onCompositionEnd);
    textarea.removeEventListener('input', onInput);
  };
}

const TOUCH_SCROLL_SLOP_PX = 6;
const MIN_INERTIA_VELOCITY_PX_PER_MS = 0.15;
const STOP_INERTIA_VELOCITY_PX_PER_MS = 0.04;
const MAX_INERTIA_VELOCITY_PX_PER_MS = 3.5;
const INERTIA_FRICTION_PER_16MS = 0.92;

export interface MobileTouchScrollHandle {
  dispose: () => void;
  stopInertia: () => void;
}

/**
 * Enable native-feeling single-finger touch-swipe scrolling (with momentum) on
 * `@xterm/xterm@6.0.0`, whose custom `SmoothScrollableElement` only binds wheel
 * events and scrollbar pointer drags. Touches originating on `.scrollbar` are
 * left untouched so xterm's own slider drag handler remains in control.
 */
export function installMobileTerminalTouchScroll(
  container: HTMLElement,
  term: Terminal,
): MobileTouchScrollHandle {
  let tracking = false;
  let dragging = false;
  let activeTouchId: number | null = null;
  let startY = 0;
  let lastY = 0;
  let lastTime = 0;
  let velocity = 0;
  let accumulatedPx = 0;
  let inertiaFrame: number | null = null;

  const stopInertia = () => {
    if (inertiaFrame !== null) {
      window.cancelAnimationFrame(inertiaFrame);
      inertiaFrame = null;
    }
  };

  let axisLock: 'x' | 'y' | null = null;
  let startX = 0;
  let lastX = 0;

  const getCellHeight = (): number => {
    const coreCell = (
      term as {
        _core?: { _renderService?: { dimensions?: { css?: { cell?: { height?: number } } } } };
      }
    )._core?._renderService?.dimensions?.css?.cell?.height;
    if (typeof coreCell === 'number' && Number.isFinite(coreCell) && coreCell >= 8 && coreCell <= 64) {
      return coreCell;
    }
    const rows = Math.max(1, term.rows || 24);
    const measured = container.clientHeight > 0 ? container.clientHeight / rows : 0;
    if (Number.isFinite(measured) && measured >= 8 && measured <= 64) return measured;
    const fontSize = typeof term.options?.fontSize === 'number' ? term.options.fontSize : 13;
    const lineHeight =
      typeof term.options?.lineHeight === 'number' ? term.options.lineHeight : 1.32;
    return Math.max(10, fontSize * lineHeight);
  };

  const isAtScrollBoundary = (lines: number): boolean => {
    const buf = term.buffer?.active;
    if (!buf || buf.type === 'alternate') return false;
    if (buf.baseY <= 0) return true;
    if (lines < 0 && buf.viewportY <= 0) return true;
    if (lines > 0 && buf.viewportY >= buf.baseY) return true;
    return false;
  };

  const scrollByPixels = (deltaPx: number): boolean => {
    const cellHeight = getCellHeight();
    accumulatedPx += deltaPx;
    const lines = Math.trunc(accumulatedPx / cellHeight);
    if (lines === 0) return true;
    accumulatedPx -= lines * cellHeight;

    if (term.buffer?.active?.type === 'alternate') {
      // Translate vertical swipes in full-screen alternate-buffer TUIs (less/vim/htop)
      // into arrow key steps, honoring DECCKM application cursor keys mode.
      if (typeof term.input === 'function') {
        const appKeys = Boolean(
          (term.modes as { applicationCursorKeysMode?: boolean } | undefined)
            ?.applicationCursorKeysMode,
        );
        const seq = lines > 0 ? (appKeys ? '\x1bOB' : '\x1b[B') : appKeys ? '\x1bOA' : '\x1b[A';
        const steps = Math.min(6, Math.abs(lines));
        term.input(seq.repeat(steps), true);
      }
      return false;
    }
    if (isAtScrollBoundary(lines)) return false;
    term.scrollLines(lines);
    return !isAtScrollBoundary(lines);
  };

  const findTouch = (list: TouchList): Touch | null => {
    if (activeTouchId === null) return null;
    for (let i = 0; i < list.length; i += 1) {
      const item = list.item(i);
      if (item && item.identifier === activeTouchId) return item;
    }
    return null;
  };

  const eventTime = (event: TouchEvent): number =>
    Number.isFinite(event.timeStamp) && event.timeStamp > 0 ? event.timeStamp : performance.now();

  const onTouchStart = (event: TouchEvent) => {
    stopInertia();
    if (event.touches.length !== 1) {
      tracking = false;
      dragging = false;
      axisLock = null;
      activeTouchId = null;
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    // Let xterm's AbstractScrollbar handle direct finger drags on the scrollbar track/slider.
    if (target?.closest('.scrollbar')) {
      tracking = false;
      dragging = false;
      axisLock = null;
      activeTouchId = null;
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) return;
    tracking = true;
    dragging = false;
    axisLock = null;
    activeTouchId = touch.identifier;
    const touchX = typeof touch.clientX === 'number' && Number.isFinite(touch.clientX) ? touch.clientX : 0;
    startX = touchX;
    lastX = touchX;
    startY = touch.clientY;
    lastY = touch.clientY;
    lastTime = eventTime(event);
    velocity = 0;
    accumulatedPx = 0;
  };

  const onTouchMove = (event: TouchEvent) => {
    if (!tracking) return;
    const touch = findTouch(event.touches);
    if (!touch) return;
    const now = eventTime(event);
    const touchX = typeof touch.clientX === 'number' && Number.isFinite(touch.clientX) ? touch.clientX : startX;
    if (!dragging) {
      const dxAbs = Math.abs(touchX - startX);
      const dyAbs = Math.abs(touch.clientY - startY);
      if (dxAbs < TOUCH_SCROLL_SLOP_PX && dyAbs < TOUCH_SCROLL_SLOP_PX) {
        return;
      }
      const canPanX = container.scrollWidth > container.clientWidth + 2;
      axisLock = canPanX && dxAbs > dyAbs * 1.2 ? 'x' : 'y';
      dragging = true;
      lastX = startX;
      // Anchor velocity measurement at slop-crossing so dwell time does not distort flicks.
      lastY = startY;
      lastTime = now - 16;
    }
    if (axisLock === 'x') {
      const dx = touchX - lastX;
      if (event.cancelable) event.preventDefault();
      container.scrollLeft -= dx;
      lastX = touchX;
      lastY = touch.clientY;
      lastTime = now;
      return;
    }
    const dy = touch.clientY - lastY;
    if (event.cancelable) event.preventDefault();
    const dt = Math.max(4, now - lastTime);
    // Natural scrolling: swipe finger down (dy > 0) scrolls up into history (negative lines).
    const scrollDeltaPx = -dy;
    const instantVelocity = Math.max(
      -MAX_INERTIA_VELOCITY_PX_PER_MS,
      Math.min(MAX_INERTIA_VELOCITY_PX_PER_MS, scrollDeltaPx / dt),
    );
    velocity = velocity * 0.4 + instantVelocity * 0.6;
    lastY = touch.clientY;
    lastTime = now;
    scrollByPixels(scrollDeltaPx);
  };

  const cancelTouch = () => {
    stopInertia();
    tracking = false;
    dragging = false;
    axisLock = null;
    activeTouchId = null;
    velocity = 0;
    accumulatedPx = 0;
  };

  const finishTouch = (event: TouchEvent) => {
    if (!tracking) return;
    const ended = findTouch(event.changedTouches);
    if (!ended && event.touches.length > 0) return;
    const wasVerticalDrag = dragging && axisLock === 'y';
    const releaseVelocity = eventTime(event) - lastTime > 80 ? 0 : velocity;
    tracking = false;
    dragging = false;
    axisLock = null;
    activeTouchId = null;

    if (
      !wasVerticalDrag ||
      term.buffer?.active?.type === 'alternate' ||
      Math.abs(releaseVelocity) < MIN_INERTIA_VELOCITY_PX_PER_MS
    ) {
      return;
    }

    let currentVelocity = releaseVelocity;
    let prevFrameTime = performance.now();
    const step = (now: number) => {
      const dt = Math.min(48, Math.max(1, now - prevFrameTime));
      prevFrameTime = now;
      const canContinue = scrollByPixels(currentVelocity * dt);
      currentVelocity *= Math.pow(INERTIA_FRICTION_PER_16MS, dt / 16);
      if (canContinue && Math.abs(currentVelocity) >= STOP_INERTIA_VELOCITY_PX_PER_MS) {
        inertiaFrame = window.requestAnimationFrame(step);
      } else {
        inertiaFrame = null;
      }
    };
    inertiaFrame = window.requestAnimationFrame(step);
  };

  container.addEventListener('touchstart', onTouchStart, { passive: true });
  container.addEventListener('touchmove', onTouchMove, { passive: false });
  container.addEventListener('touchend', finishTouch, { passive: true });
  container.addEventListener('touchcancel', cancelTouch, { passive: true });

  return {
    stopInertia,
    dispose: () => {
      stopInertia();
      container.removeEventListener('touchstart', onTouchStart);
      container.removeEventListener('touchmove', onTouchMove);
      container.removeEventListener('touchend', finishTouch);
      container.removeEventListener('touchcancel', cancelTouch);
    },
  };
}

/** Extract readable plain text from the active xterm buffer for mobile Copy Mode. */
export function extractTerminalText(term: Terminal, scope: 'screen' | 'recent', maxLines = 250): string {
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
