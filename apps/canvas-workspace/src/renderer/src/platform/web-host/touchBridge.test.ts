// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { installMobileTouchBridge, wasRecentCanvasGesture } from './touchBridge';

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
    delete document.documentElement.dataset.pulseH5Tab;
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

  it('bridges single-finger drags on .node-header after long-press hold, while quick swipes pan the canvas', () => {
    vi.useFakeTimers();
    try {
      document.body.innerHTML =
        '<div class="canvas-container"><div class="canvas-node"><div class="node-header"><span class="node-title">Note</span></div></div></div>';
      cleanup = installMobileTouchBridge();
      const header = document.querySelector('.node-header')!;
      const title = document.querySelector('.node-title')!;
      const events: string[] = [];

      header.addEventListener('mousedown', () => events.push('mousedown'));
      window.addEventListener('mousemove', () => events.push('mousemove'));
      window.addEventListener('mouseup', () => events.push('mouseup'));

      // Quick swipe before 320ms hold cancels node drag (prevents accidental card moves while panning).
      title.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 50 }]));
      title.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 70, clientY: 65 }]));
      title.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 70, clientY: 65 }]));
      expect(events).toEqual([]);

      // Holding >= 320ms unlocks node drag and bridges mouse events.
      title.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 50 }]));
      vi.advanceTimersByTime(340);
      const move = makeTouchEvent('touchmove', [{ clientX: 70, clientY: 65 }]);
      title.dispatchEvent(move);
      title.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 70, clientY: 65 }]));

      expect(move.defaultPrevented).toBe(true);
      expect(events).toEqual(['mousedown', 'mousemove', 'mouseup']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces same-frame single-finger pan deltas into one wheel event', () => {
    document.body.innerHTML = '<div class="canvas-container"></div>';
    cleanup = installMobileTouchBridge();
    const surface = document.querySelector('.canvas-container')!;
    const onWheel = vi.fn();
    surface.addEventListener('wheel', onWheel);

    surface.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 100, clientY: 100 }]));
    surface.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 120, clientY: 110 }]));
    surface.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 135, clientY: 125 }]));
    surface.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 145, clientY: 135 }]));
    surface.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 145, clientY: 135 }]));

    expect(onWheel).toHaveBeenCalledTimes(1);
    const wheelEv = onWheel.mock.calls[0][0] as WheelEvent;
    expect(wheelEv.deltaX).toBe(-45);
    expect(wheelEv.deltaY).toBe(-35);
  });

  it('only unlocks preview title drags and suppresses the trailing tap', () => {
    vi.useFakeTimers();
    try {
      document.body.innerHTML = '<div class="canvas-container"><div class="canvas-node canvas-node--mobile-lite">'
        + '<span class="canvas-node-mobile-lite__title">Title</span><span class="canvas-node-mobile-lite__snippet">Body</span>'
        + '</div></div>';
      cleanup = installMobileTouchBridge();
      const node = document.querySelector('.canvas-node')!;
      const start = vi.fn();
      node.addEventListener('mousedown', start);
      for (const target of node.querySelectorAll('span')) {
        const title = target.textContent === 'Title';
        target.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 50, clientY: 50 }]));
        vi.advanceTimersByTime(350);
        expect(node.classList.contains('pulse-h5-node-dragging')).toBe(title);
        target.dispatchEvent(makeTouchEvent('touchmove', [{ clientX: 80, clientY: 50 }]));
        target.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 80, clientY: 50 }]));
        expect(wasRecentCanvasGesture()).toBe(true);
        vi.advanceTimersByTime(270);
        expect(wasRecentCanvasGesture()).toBe(false);
      }
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores touch events when H5 is on a non-canvas tab', () => {
    document.documentElement.dataset.pulseH5Tab = 'chat';
    document.body.innerHTML = '<div class="canvas-container"></div>';
    cleanup = installMobileTouchBridge();
    const surface = document.querySelector('.canvas-container')!;
    const onWheel = vi.fn();
    surface.addEventListener('wheel', onWheel);

    surface.dispatchEvent(makeTouchEvent('touchstart', [{ clientX: 100, clientY: 100 }]));
    const move = makeTouchEvent('touchmove', [{ clientX: 140, clientY: 140 }]);
    surface.dispatchEvent(move);
    surface.dispatchEvent(makeTouchEvent('touchend', [], [{ clientX: 140, clientY: 140 }]));

    expect(move.defaultPrevented).toBe(false);
    expect(onWheel).not.toHaveBeenCalled();
  });
});
