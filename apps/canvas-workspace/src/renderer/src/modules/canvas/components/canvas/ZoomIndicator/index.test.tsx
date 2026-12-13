// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../../i18n';
import { notifyLiveCanvasScale } from '../../../../../shared/canvasMotion';
import { ZoomIndicator } from '.';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('ZoomIndicator', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete document.documentElement.dataset.pulseWeb;
    vi.useRealTimers();
  });

  const button = (label: string) => {
    const found = Array.from(document.querySelectorAll('button'))
      .find((item) => item.getAttribute('aria-label') === label || item.textContent?.trim() === label);
    if (!found) throw new Error(`no button ${label}`);
    return found;
  };

  const menuLabels = () => Array.from(document.querySelectorAll('.zoom-indicator-menu [role="menuitem"]'))
    .map((item) => item.textContent?.trim());

  /** The preset menu is a lazy chunk; wait until that chunk paints. */
  const openPresetMenu = async (label: string) => {
    act(() => button(label).click());
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (document.querySelector('.zoom-indicator-menu')) return;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
  };

  it('steps zoom with −/+ and picks a preset from the percentage menu', async () => {
    const onZoomBy = vi.fn();
    const onZoomTo = vi.fn();
    const onReset = vi.fn();
    act(() => root.render(
      <I18nProvider>
        <ZoomIndicator scale={0.8} onReset={onReset} onFitAll={vi.fn()} onZoomBy={onZoomBy} onZoomTo={onZoomTo} />
      </I18nProvider>,
    ));

    act(() => button('Zoom in').click());
    act(() => button('Zoom out').click());
    expect(onZoomBy).toHaveBeenNthCalledWith(1, 1.2);
    expect(onZoomBy.mock.calls[1][0]).toBeCloseTo(1 / 1.2);

    await openPresetMenu('80%');
    expect(onReset).not.toHaveBeenCalled();
    // No selection: the menu leaves out "Zoom to selection".
    expect(menuLabels()).toEqual(['50%', '100%', '200%', 'Zoom to fit']);

    act(() => button('200%').click());
    expect(onZoomTo).toHaveBeenCalledWith(2);
    expect(document.querySelector('.zoom-indicator-menu')).toBeNull();
  });

  it('offers zoom to selection when there is one', async () => {
    const onFitSelection = vi.fn();
    act(() => root.render(
      <I18nProvider>
        <ZoomIndicator scale={1} onReset={vi.fn()} onZoomTo={vi.fn()} onFitSelection={onFitSelection} />
      </I18nProvider>,
    ));
    await openPresetMenu('100%');
    act(() => button('Zoom to selection').click());
    expect(onFitSelection).toHaveBeenCalledOnce();
  });

  it('keeps the reset-to-100% click when no preset handler is wired', () => {
    const onReset = vi.fn();
    act(() => root.render(
      <I18nProvider>
        <ZoomIndicator scale={1.5} onReset={onReset} />
      </I18nProvider>,
    ));
    act(() => button('150%').click());
    expect(onReset).toHaveBeenCalledOnce();
    expect(document.querySelector('.zoom-indicator-menu')).toBeNull();
  });

  it('hides persistent zoom group on mobile H5, flashes % HUD during zoom, and hides after ~1s', () => {
    vi.useFakeTimers();
    document.documentElement.dataset.pulseWeb = 'true';
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });

    try {
      act(() => root.render(
        <I18nProvider>
          <ZoomIndicator scale={1} onReset={vi.fn()} onFitAll={vi.fn()} onZoomBy={vi.fn()} onZoomTo={vi.fn()} />
        </I18nProvider>,
      ));

      expect(document.querySelector('.zoom-indicator-group')).toBeNull();
      const hud = document.querySelector<HTMLElement>('.zoom-indicator-mobile-hud')!;
      expect(hud).toBeTruthy();
      expect(hud.dataset.visible).toBe('false');

      act(() => {
        notifyLiveCanvasScale(0.65, true);
      });
      expect(hud.dataset.visible).toBe('true');
      expect(hud.textContent).toBe('65%');

      act(() => {
        vi.advanceTimersByTime(999);
      });
      expect(hud.dataset.visible).toBe('true');

      act(() => {
        vi.advanceTimersByTime(10);
      });
      expect(hud.dataset.visible).toBe('false');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth });
    }
  });

  it('preserves the persistent zoom group on tablet/desktop viewports (> 768px)', () => {
    document.documentElement.dataset.pulseWeb = 'true';
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 });

    try {
      act(() => root.render(
        <I18nProvider>
          <ZoomIndicator scale={1} onReset={vi.fn()} onFitAll={vi.fn()} onZoomBy={vi.fn()} onZoomTo={vi.fn()} />
        </I18nProvider>,
      ));
      expect(document.querySelector('.zoom-indicator-group')).toBeTruthy();
      expect(document.querySelector('.zoom-indicator-mobile-hud')).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth });
    }
  });
});
