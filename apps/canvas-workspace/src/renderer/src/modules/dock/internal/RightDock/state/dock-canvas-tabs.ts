import { canvasPreviewTabId } from '../../../../../shared/dock/dock-tab-ids';
import type { DockPreviewTab, DockState } from './dock-types';

/** Open or re-activate a canvas preview tab, deduped by workspace. */
export function openCanvasPreviewTab(
  tabs: DockPreviewTab[],
  workspaceId: string,
  title: string,
): Pick<DockState, 'tabs' | 'activeTabId' | 'expanded'> {
  const id = canvasPreviewTabId(workspaceId);
  const existing = tabs.find((tab) => tab.id === id);
  if (existing) {
    return {
      tabs: tabs.map((tab) => (tab.id === id ? { ...tab, title } : tab)),
      activeTabId: id,
      expanded: true,
    };
  }
  const tab: DockPreviewTab = { id, kind: 'canvas', title, workspaceId };
  return { tabs: [...tabs, tab], activeTabId: id, expanded: true };
}

export function sameWorkspaceSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}

export function mountedCanvasTabIds(tabs: readonly DockPreviewTab[], mounted: ReadonlySet<string>): string[] {
  return tabs
    .filter((tab): tab is Extract<DockPreviewTab, { kind: 'canvas' }> => tab.kind === 'canvas' && mounted.has(tab.workspaceId))
    .map((tab) => tab.id);
}
