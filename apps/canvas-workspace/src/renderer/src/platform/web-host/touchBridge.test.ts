// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { installMobileTouchBridge } from './touchBridge';

function makeTouchEvent(
  type: 'touchstart' | 'touchmove' | 'touchend',
  touches: Array<{ clientX: number; clientY: number }>,
  changedTouches = touches,
): TouchEvent {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent;
  Object.defineProperty(ev, 'touches', { value: touches });
  Object.defineProperty(ev, 'changedTouches', { value: changedTouches });
  return ev;
}

describe('installMobileTouchBridge', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    document.body.innerHTML = '';
  });

  it('does not preventDefault on small tap jitter (<8px) so Note/Text taps still fire click', () => {
    document.body.innerHTML =
      '<div class="canvas-container"><div class="canvas-node"><div class="file-preview--editable">note</div></div></div>';
    cleanup = installMobileTouchBridge();
    const preview = document.querySelector('.file-preview--editable')!;

    preview.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 100, clientY: 100 }]));
    const move = makeTouchEvent('touchmove', [{ clientX: 103, clientY: 102 }]);
    preview.dispatchEvent(move);
    preview.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 103, clientY: 102 }]));

    expect(move.defaultPrevented).toBe(false);
  });

  it('bridges single-finger drags on .node-header to mousedown/mousemove/mouseup', () => {
    document.body.innerHTML =
      '<div class="canvas-container"><div class="canvas-node"><div class="node-header"><span class="node-title">Note</span></div></div></div>';
    cleanup = installMobileTouchBridge();
    const header = document.querySelector('.node-header')!;
    const title = document.querySelector('.node-title')!;
    const events: string[] = [];

    header.addEventListener('mousedown', () => events.push('mousedown'));
    window.addEventListener('mousemove', () => events.push('mousemove'));
    window.addEventListener('mouseup', () => events.push('mouseup'));

    title.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 50 }]));
    const move = makeTouchEvent('touchmove', [{ clientX: 70, clientY: 65 }]);
    title.dispatchEvent(move);
    title.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 70, clientY: 65 }]));

    expect(move.defaultPrevented).toBe(true);
    expect(events).toEqual(['mousedown', 'mousemove', 'mouseup']);
  });

  it('pans the canvas via wheel events when dragging empty canvas past deadzone', () => {
    document.body.innerHTML = '<div class="canvas-container"></div>';
    cleanup = installMobileTouchBridge();
    const surface = document.querySelector('.canvas-container')!;
    const onWheel = vi.fn();
    surface.addEventListener('wheel', onWheel);

    surface.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 100, clientY: 100 }]));
    surface.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 120, clientY: 110 }]));
    surface.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 135, clientY: 125 }]));
    surface.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 135, clientY: 125 }]));

    expect(onWheel).toHaveBeenCalledTimes(1);
  });
});
