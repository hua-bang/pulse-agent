// @vitest-environment happy-dom
import type { Terminal } from '@xterm/xterm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installMobileTerminalInputBridge } from '../mobileTerminalInput';

function createFakeXterm() {
  const textarea = document.createElement('textarea');
  document.body.appendChild(textarea);

  const dataListeners = new Set<(data: string) => void>();
  let customKeyHandler: ((e: KeyboardEvent) => boolean) | null = null;
  let keyDownSeen = false;

  const emitData = (data: string) => {
    for (const cb of dataListeners) cb(data);
  };

  // Mimic @xterm/xterm@6.0.0 capture listeners on textarea:
  // - keydown sets _keyDownSeen = true, invokes customKeyEventHandler, and
  //   only handles printable keys with keyCode >= 48 (lowercase letters here).
  // - input drops insertText when composed === true && _keyDownSeen === true.
  textarea.addEventListener(
    'keydown',
    (e) => {
      keyDownSeen = true;
      if (customKeyHandler && customKeyHandler(e) === false) return;
      if (e.keyCode >= 65 && e.keyCode <= 90 && e.key.length === 1) {
        emitData(e.key);
      }
    },
    true,
  );
  textarea.addEventListener(
    'keyup',
    (e) => {
      keyDownSeen = false;
      customKeyHandler?.(e);
    },
    true,
  );
  textarea.addEventListener(
    'input',
    (raw) => {
      const e = raw as InputEvent;
      if (e.data && e.inputType === 'insertText' && (!e.composed || !keyDownSeen)) {
        emitData(e.data);
      }
    },
    true,
  );

  const term = {
    textarea,
    attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean) {
      customKeyHandler = fn;
    },
    onData(cb: (data: string) => void) {
      dataListeners.add(cb);
      return {
        dispose: () => {
          dataListeners.delete(cb);
        },
      };
    },
    input(data: string) {
      emitData(data);
    },
  } as unknown as Terminal;

  return { term, textarea, emitData };
}

function dispatchInput(
  textarea: HTMLTextAreaElement,
  inputType: string,
  data: string | null,
  composed = true,
) {
  const ev = new InputEvent('input', {
    bubbles: true,
    cancelable: true,
    composed,
    inputType,
    data,
  });
  if (data) textarea.value += data;
  textarea.dispatchEvent(ev);
}

describe('installMobileTerminalInputBridge', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('forwards iOS virtual keyboard space, numbers, and punctuation dropped by xterm _inputEvent', () => {
    const { term, textarea } = createFakeXterm();
    const received: string[] = [];
    term.onData((d) => received.push(d));
    const dispose = installMobileTerminalInputBridge(term);

    // Space: keydown keyCode 32 (< 48) -> input insertText ' ' with composed=true -> keyup
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', keyCode: 32, bubbles: true }));
    dispatchInput(textarea, 'insertText', ' ', true);
    textarea.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', keyCode: 32, bubbles: true }));

    // Number on iOS 123 pane: keydown keyCode 0 -> input insertText '5' -> keyup
    textarea.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Unidentified', keyCode: 0, bubbles: true }),
    );
    dispatchInput(textarea, 'insertText', '5', true);
    textarea.dispatchEvent(
      new KeyboardEvent('keyup', { key: 'Unidentified', keyCode: 0, bubbles: true }),
    );

    // ASCII and CJK punctuation on iOS keyboard: keydown keyCode 0 -> input insertText -> keyup
    for (const ch of ['.', '/', '-', '?', '，', '。']) {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Unidentified', keyCode: 0, bubbles: true }),
      );
      dispatchInput(textarea, 'insertText', ch, true);
      textarea.dispatchEvent(
        new KeyboardEvent('keyup', { key: 'Unidentified', keyCode: 0, bubbles: true }),
      );
    }

    expect(received).toEqual([' ', '5', '.', '/', '-', '?', '，', '。']);
    expect(textarea.value).toBe('');
    dispose();
  });

  it('does not duplicate keys already handled by xterm keydown or _inputEvent', () => {
    const { term, textarea } = createFakeXterm();
    const received: string[] = [];
    term.onData((d) => received.push(d));
    const dispose = installMobileTerminalInputBridge(term);

    // Letter already handled by xterm _keyDown (keyCode 65)
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', keyCode: 65, bubbles: true }));
    dispatchInput(textarea, 'insertText', 'a', true);
    textarea.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', keyCode: 65, bubbles: true }));

    // Input without prior keydown (handled natively by xterm _inputEvent)
    dispatchInput(textarea, 'insertText', 'hello', true);
    dispatchInput(textarea, 'insertText', '!', true);

    expect(received).toEqual(['a', 'hello', '!']);
    dispose();
  });

  it('does not interfere with IME composition or keyCode 229 turns', () => {
    vi.useFakeTimers();
    const { term, textarea } = createFakeXterm();
    const received: string[] = [];
    term.onData((d) => received.push(d));
    const dispose = installMobileTerminalInputBridge(term);

    // Chinese Pinyin composition flow
    textarea.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Process', keyCode: 229, bubbles: true }),
    );
    textarea.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    dispatchInput(textarea, 'insertCompositionText', 'ni', true);
    textarea.dispatchEvent(new Event('compositionend', { bubbles: true }));
    // WebKit may fire a trailing insertText input in the same tick as compositionend
    dispatchInput(textarea, 'insertText', '你', true);
    expect(received).toEqual([]);

    // After composition finishes on next tick, normal punctuation input works again
    vi.runAllTimers();
    textarea.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Unidentified', keyCode: 0, bubbles: true }),
    );
    dispatchInput(textarea, 'insertText', '！', true);
    textarea.dispatchEvent(
      new KeyboardEvent('keyup', { key: 'Unidentified', keyCode: 0, bubbles: true }),
    );
    expect(received).toEqual(['！']);

    dispose();
  });

  it('handles consecutive mobile inputs without keyup and insertReplacementText', () => {
    const { term, textarea } = createFakeXterm();
    const received: string[] = [];
    term.onData((d) => received.push(d));
    const dispose = installMobileTerminalInputBridge(term);

    // Single keydown (keyCode 0) leaves _keyDownSeen=true, followed by multiple
    // consecutive input events without keyup/keydown in between
    textarea.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Unidentified', keyCode: 0, bubbles: true }),
    );
    dispatchInput(textarea, 'insertText', '1', true);
    dispatchInput(textarea, 'insertText', '2', true);
    dispatchInput(textarea, 'insertReplacementText', '. ', true);

    expect(received).toEqual(['1', '2', '. ']);
    expect(textarea.getAttribute('autocomplete')).toBe('off');
    dispose();
  });
});
