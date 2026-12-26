import type { Terminal } from '@xterm/xterm';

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

  let isComposing = false;
  let handledInTurn = false;
  let pendingImeKeyDown = false;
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
    const skip = isComposing || event.isComposing || handledInTurn || pendingImeKeyDown;
    handledInTurn = false;
    if (!isComposing) pendingImeKeyDown = false;
    if (skip) return;

    let payload: string | null = null;
    if (
      (event.inputType === 'insertText' || event.inputType === 'insertReplacementText') &&
      typeof event.data === 'string' &&
      event.data.length > 0
    ) {
      payload = event.data;
    } else if (event.inputType === 'insertLineBreak') {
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
const INERTIA_FRICTION_PER_16MS = 0.92;

/**
 * Enable native-feeling single-finger touch-swipe scrolling (with momentum) on
 * `@xterm/xterm@6.0.0`, whose custom `SmoothScrollableElement` only binds wheel
 * events and scrollbar pointer drags. Touches originating on `.scrollbar` are
 * left untouched so xterm's own slider drag handler remains in control.
 */
export function installMobileTerminalTouchScroll(
  container: HTMLElement,
  term: Terminal,
): () => void {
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

  const getCellHeight = (): number => {
    const rows = Math.max(1, term.rows || 24);
    const measured = container.clientHeight > 0 ? container.clientHeight / rows : 0;
    if (Number.isFinite(measured) && measured >= 8 && measured <= 64) return measured;
    const fontSize = typeof term.options?.fontSize === 'number' ? term.options.fontSize : 13;
    const lineHeight =
      typeof term.options?.lineHeight === 'number' ? term.options.lineHeight : 1.32;
    return Math.max(10, fontSize * lineHeight);
  };

  const scrollByPixels = (deltaPx: number) => {
    if (term.buffer?.active?.type === 'alternate') return;
    const cellHeight = getCellHeight();
    accumulatedPx += deltaPx;
    const lines = Math.trunc(accumulatedPx / cellHeight);
    if (lines !== 0) {
      accumulatedPx -= lines * cellHeight;
      term.scrollLines(lines);
    }
  };

  const findTouch = (list: TouchList): Touch | null => {
    if (activeTouchId === null) return null;
    for (let i = 0; i < list.length; i += 1) {
      const item = list.item(i);
      if (item && item.identifier === activeTouchId) return item;
    }
    return null;
  };

  const onTouchStart = (event: TouchEvent) => {
    stopInertia();
    if (event.touches.length !== 1) {
      tracking = false;
      dragging = false;
      activeTouchId = null;
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    // Let xterm's AbstractScrollbar handle direct finger drags on the scrollbar track/slider.
    if (target?.closest('.scrollbar')) {
      tracking = false;
      dragging = false;
      activeTouchId = null;
      return;
    }
    const touch = event.touches.item(0);
    if (!touch) return;
    tracking = true;
    dragging = false;
    activeTouchId = touch.identifier;
    startY = touch.clientY;
    lastY = touch.clientY;
    lastTime = performance.now();
    velocity = 0;
    accumulatedPx = 0;
  };

  const onTouchMove = (event: TouchEvent) => {
    if (!tracking) return;
    const touch = findTouch(event.touches);
    if (!touch) return;
    const now = performance.now();
    const dy = touch.clientY - lastY;
    if (!dragging && Math.abs(touch.clientY - startY) < TOUCH_SCROLL_SLOP_PX) {
      return;
    }
    dragging = true;
    if (event.cancelable) event.preventDefault();
    const dt = Math.max(1, now - lastTime);
    // Natural scrolling: swipe finger down (dy > 0) scrolls up into history (negative lines).
    const scrollDeltaPx = -dy;
    velocity = velocity * 0.4 + (scrollDeltaPx / dt) * 0.6;
    lastY = touch.clientY;
    lastTime = now;
    scrollByPixels(scrollDeltaPx);
  };

  const finishTouch = (event: TouchEvent) => {
    if (!tracking) return;
    const ended = findTouch(event.changedTouches);
    if (!ended && event.touches.length > 0) return;
    const wasDragging = dragging;
    const releaseVelocity = performance.now() - lastTime > 80 ? 0 : velocity;
    tracking = false;
    dragging = false;
    activeTouchId = null;

    if (!wasDragging || Math.abs(releaseVelocity) < MIN_INERTIA_VELOCITY_PX_PER_MS) return;

    let currentVelocity = releaseVelocity;
    let prevFrameTime = performance.now();
    const step = (now: number) => {
      const dt = Math.min(48, Math.max(1, now - prevFrameTime));
      prevFrameTime = now;
      scrollByPixels(currentVelocity * dt);
      currentVelocity *= Math.pow(INERTIA_FRICTION_PER_16MS, dt / 16);
      if (Math.abs(currentVelocity) >= STOP_INERTIA_VELOCITY_PX_PER_MS) {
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
  container.addEventListener('touchcancel', finishTouch, { passive: true });

  return () => {
    stopInertia();
    container.removeEventListener('touchstart', onTouchStart);
    container.removeEventListener('touchmove', onTouchMove);
    container.removeEventListener('touchend', finishTouch);
    container.removeEventListener('touchcancel', finishTouch);
  };
}
