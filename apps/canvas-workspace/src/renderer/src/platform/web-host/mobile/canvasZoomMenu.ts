import { getLiveCanvasScale } from '../../../shared/canvasMotion';
import { H5_CANVAS_ZOOM_EVENT, type H5CanvasZoomAction } from '../types';
import { h5Copy } from './h5Copy';

/** Renders the single-hand canvas zoom controls inside the H5 "更多" bottom sheet. */
export function renderCanvasZoomMenuHtml(): string {
  const copy = h5Copy();
  const pct = Math.round(getLiveCanvasScale() * 100);
  return `
    <div class="pulse-h5-zoom-sheet" data-h5-canvas-zoom-section>
      <div class="pulse-h5-zoom-sheet__label">${copy.canvasZoom}</div>
      <div class="pulse-h5-zoom-stepper">
        <button type="button" class="pulse-h5-menu-btn pulse-h5-zoom-btn" data-canvas-zoom="zoom-out" aria-label="${copy.zoomOut}">−</button>
        <span class="pulse-h5-zoom-pct" data-canvas-zoom-pct>${pct}%</span>
        <button type="button" class="pulse-h5-menu-btn pulse-h5-zoom-btn" data-canvas-zoom="zoom-in" aria-label="${copy.zoomIn}">+</button>
      </div>
      <div class="pulse-h5-zoom-quick">
        <button type="button" class="pulse-h5-menu-btn" data-canvas-zoom="fit-all">${copy.fitContent}</button>
        <button type="button" class="pulse-h5-menu-btn" data-canvas-zoom="reset-100">${copy.resetZoom}</button>
      </div>
    </div>
  `;
}

/** Wires single-hand zoom buttons in the H5 "更多" sheet to the active Canvas controller. */
export function bindCanvasZoomMenu(backdrop: HTMLElement, close: () => void): void {
  const pctEl = backdrop.querySelector<HTMLElement>('[data-canvas-zoom-pct]');
  const syncPct = () => {
    if (!pctEl || !pctEl.isConnected) return;
    pctEl.textContent = `${Math.round(getLiveCanvasScale() * 100)}%`;
  };

  backdrop.querySelectorAll<HTMLButtonElement>('[data-canvas-zoom]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.canvasZoom as H5CanvasZoomAction | undefined;
      if (!action) return;
      window.dispatchEvent(new CustomEvent(H5_CANVAS_ZOOM_EVENT, { detail: { action } }));
      if (action === 'fit-all' || action === 'reset-100') {
        close();
      } else {
        window.requestAnimationFrame(() => {
          syncPct();
          window.setTimeout(syncPct, 180);
        });
      }
    });
  });
}
