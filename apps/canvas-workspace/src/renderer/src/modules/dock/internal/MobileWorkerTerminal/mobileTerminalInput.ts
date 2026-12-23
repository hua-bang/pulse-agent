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
