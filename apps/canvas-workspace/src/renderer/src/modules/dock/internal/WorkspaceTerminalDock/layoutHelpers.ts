export const TERMINAL_DOCK_HEIGHT_KEY = 'canvas-workspace:workspace-terminal-height';
export const DEFAULT_TERMINAL_DOCK_HEIGHT = 300;
export const MIN_TERMINAL_DOCK_HEIGHT = 180;
export const MAX_VIEWPORT_RATIO = 0.58;

export function readStoredTerminalDockHeight(): number | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(TERMINAL_DOCK_HEIGHT_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function clampTerminalDockHeight(value: number): number {
  const viewportHeight =
    typeof window === 'undefined' ? DEFAULT_TERMINAL_DOCK_HEIGHT * 2 : window.innerHeight;
  const max = Math.max(MIN_TERMINAL_DOCK_HEIGHT, Math.round(viewportHeight * MAX_VIEWPORT_RATIO));
  return Math.min(max, Math.max(MIN_TERMINAL_DOCK_HEIGHT, value));
}

export function compactTerminalPath(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 56) return trimmed;
  const parts = trimmed.split('/').filter(Boolean);
  if (parts.length <= 3) return trimmed;
  return `.../${parts.slice(-3).join('/')}`;
}
