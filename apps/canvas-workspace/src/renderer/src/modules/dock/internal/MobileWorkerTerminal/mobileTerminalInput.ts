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
 * Never send height-only `pty.resize()` (`SIGWINCH`) while the soft keyboard is open
 * (even in alternate buffer), and ignore small subbar height shrinks so Ink/Ratatui
 * CLIs do not clear and reprint history or enter `outputHeight > rows` clear loops.
 */
export function shouldSendMobilePtyResize({
  cols,
  rows,
  lastSent,
  isAlternateBuffer,
  keyboardOpen,
  force = false,
}: MobilePtyResizeDecisionInput): boolean {
  if (!lastSent) return !keyboardOpen || force;
  if (cols === lastSent.cols && rows === lastSent.rows) return force;
  if (cols !== lastSent.cols) return true;
  if (keyboardOpen) return false;
  if (isAlternateBuffer) return true;
  return rows - lastSent.rows >= FULL_HEIGHT_EXPANSION_THRESHOLD_ROWS;
}

/**
 * Fallback bridge for @xterm/xterm@6.0.0 on iOS/mobile virtual keyboards.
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
 * Enable single-finger 2-stage touch scrolling + horizontal panning + momentum on
 * `@xterm/xterm@6.0.0`:
 * - Stage 1 pans `container.scrollTop` across `0..maxStageTop` when the locked xterm
 *   canvas is taller than the visible viewport (e.g. soft keyboard open or 32-row
 *   desktop/worker height inside a compact modal).
 * - Stage 2 seamlessly scrolls xterm's scrollback buffer (`term.scrollLines`), or in
 *   alternate buffer sends SGR mouse wheel (`64`/`65`) when mouse tracking is active
 *   (falling back to DECCKM arrow keys for `less`).
 * - Blocks synthesized post-touch `mousedown` auto-focus after scroll drags, inertia
 *   stops, or touches while scrolled up so reading never pops open the soft keyboard.
 */
export function installMobileTerminalTouchScroll(
  container: HTMLElement,
  term: Terminal,
  onStageScroll?: () => void,
): MobileTouchScrollHandle {
  let tracking = false;
  let dragging = false;
  let axisLock: 'x' | 'y' | null = null;
  let activeTouchId: number | null = null;
  let startX = 0;
  let lastX = 0;
  let startY = 0;
  let lastY = 0;
  let lastTime = 0;
  let velocity = 0;
  let accumulatedPx = 0;
  let inertiaFrame: number | null = null;
  let suppressNextMouseFocusUntil = 0;

  const stopInertia = () => {
    if (inertiaFrame !== null) {
      window.cancelAnimationFrame(inertiaFrame);
      inertiaFrame = null;
    }
  };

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

  const maxStageTop = () => Math.max(0, container.scrollHeight - container.clientHeight);

  const isScrolledAwayFromBottom = (): boolean => {
    const buf = term.buffer?.active;
    if (buf && buf.type !== 'alternate' && buf.viewportY < buf.baseY) return true;
    return maxStageTop() - container.scrollTop > 4;
  };

  const isAtXtermBoundary = (lines: number): boolean => {
    const buf = term.buffer?.active;
    if (!buf || buf.type === 'alternate') return false;
    if (typeof buf.baseY !== 'number' || typeof buf.viewportY !== 'number') return false;
    if (buf.baseY <= 0) return true;
    if (lines < 0 && buf.viewportY <= 0) return true;
    if (lines > 0 && buf.viewportY >= buf.baseY) return true;
    return false;
  };

  const scrollXtermByPixels = (deltaPx: number): boolean => {
    const cellHeight = getCellHeight();
    accumulatedPx += deltaPx;
    const lines = Math.trunc(accumulatedPx / cellHeight);
    if (lines === 0) return true;
    accumulatedPx -= lines * cellHeight;

    if (term.buffer?.active?.type === 'alternate') {
      if (typeof term.input === 'function') {
        const modes = term.modes as
          | { applicationCursorKeysMode?: boolean; mouseTrackingMode?: string }
          | undefined;
        const steps = Math.min(5, Math.abs(lines));
        if (modes?.mouseTrackingMode && modes.mouseTrackingMode !== 'none') {
          const btn = lines < 0 ? 64 : 65;
          term.input(`\x1b[<${btn};10;10M`.repeat(steps), true);
        } else {
          const appKeys = Boolean(modes?.applicationCursorKeysMode);
          const seq = lines > 0 ? (appKeys ? '\x1bOB' : '\x1b[B') : appKeys ? '\x1bOA' : '\x1b[A';
          term.input(seq.repeat(steps), true);
        }
      }
      return false;
    }
    if (isAtXtermBoundary(lines)) return false;
    term.scrollLines(lines);
    return !isAtXtermBoundary(lines);
  };

  const scrollByPixels = (deltaPx: number): boolean => {
    if (deltaPx === 0) return true;
    const stageMax = maxStageTop();
    if (stageMax <= 2) {
      return scrollXtermByPixels(deltaPx);
    }

    if (deltaPx < 0) {
      // Scrolling UP: pan visible stage up toward row 0 first, then scroll xterm history.
      let rem = deltaPx;
      if (container.scrollTop > 0) {
        const consume = Math.min(container.scrollTop, -rem);
        container.scrollTop -= consume;
        rem += consume;
        onStageScroll?.();
      }
      if (Math.abs(rem) < 0.5) return container.scrollTop > 0 || !isAtXtermBoundary(-1);
      return scrollXtermByPixels(rem);
    }

    // Scrolling DOWN: advance xterm scrollback to baseY first, then pan stage down to bottom.
    const buf = term.buffer?.active;
    if (buf && buf.type !== 'alternate' && buf.viewportY < buf.baseY) {
      const canMore = scrollXtermByPixels(deltaPx);
      if (term.buffer.active.viewportY < term.buffer.active.baseY) return canMore;
    }
    if (container.scrollTop < stageMax) {
      container.scrollTop = Math.min(stageMax, container.scrollTop + deltaPx);
      onStageScroll?.();
      return container.scrollTop < stageMax;
    }
    return scrollXtermByPixels(deltaPx);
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
    const hadInertia = inertiaFrame !== null;
    stopInertia();
    if (hadInertia || isScrolledAwayFromBottom()) {
      suppressNextMouseFocusUntil = performance.now() + 600;
    }
    if (event.touches.length !== 1) {
      tracking = false;
      dragging = false;
      axisLock = null;
      activeTouchId = null;
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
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
    const touchX =
      typeof touch.clientX === 'number' && Number.isFinite(touch.clientX) ? touch.clientX : 0;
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
    const touchX =
      typeof touch.clientX === 'number' && Number.isFinite(touch.clientX) ? touch.clientX : startX;
    if (!dragging) {
      const dxAbs = Math.abs(touchX - startX);
      const dyAbs = Math.abs(touch.clientY - startY);
      if (dxAbs < TOUCH_SCROLL_SLOP_PX && dyAbs < TOUCH_SCROLL_SLOP_PX) {
        return;
      }
      const canPanX = container.scrollWidth > container.clientWidth + 2;
      axisLock = canPanX && dxAbs > dyAbs * 1.2 ? 'x' : 'y';
      dragging = true;
      suppressNextMouseFocusUntil = performance.now() + 600;
      lastX = startX;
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
    if (dragging) suppressNextMouseFocusUntil = performance.now() + 600;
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

  const onMouseDownCapture = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('.scrollbar')) return;
    if (performance.now() < suppressNextMouseFocusUntil) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  container.addEventListener('touchstart', onTouchStart, { passive: true });
  container.addEventListener('touchmove', onTouchMove, { passive: false });
  container.addEventListener('touchend', finishTouch, { passive: true });
  container.addEventListener('touchcancel', cancelTouch, { passive: true });
  container.addEventListener('mousedown', onMouseDownCapture, true);

  return {
    stopInertia,
    dispose: () => {
      stopInertia();
      container.removeEventListener('touchstart', onTouchStart);
      container.removeEventListener('touchmove', onTouchMove);
      container.removeEventListener('touchend', finishTouch);
      container.removeEventListener('touchcancel', cancelTouch);
      container.removeEventListener('mousedown', onMouseDownCapture, true);
    },
  };
}

export { extractTerminalText } from './mobileTerminalTheme';

