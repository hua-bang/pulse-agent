import type { CanvasTransform } from '../../../types';

const VIEWPORT_KEY_PREFIX = 'pulse-canvas:viewport:';

export function readLocalViewportTransform(canvasId: string): CanvasTransform | null {
  try {
    const raw = window.localStorage?.getItem(`${VIEWPORT_KEY_PREFIX}${canvasId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CanvasTransform>;
    if (
      typeof parsed.x === 'number'
      && typeof parsed.y === 'number'
      && typeof parsed.scale === 'number'
      && Number.isFinite(parsed.x)
      && Number.isFinite(parsed.y)
      && Number.isFinite(parsed.scale)
      && parsed.scale > 0
    ) {
      return { x: parsed.x, y: parsed.y, scale: parsed.scale };
    }
  } catch {
    // Ignore malformed localStorage viewport entries.
  }
  return null;
}

export function writeLocalViewportTransform(canvasId: string, transform: CanvasTransform): void {
  try {
    window.localStorage?.setItem(`${VIEWPORT_KEY_PREFIX}${canvasId}`, JSON.stringify(transform));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}
