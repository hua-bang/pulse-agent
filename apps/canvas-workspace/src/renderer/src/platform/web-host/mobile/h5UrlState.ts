import type { MobileTab } from '../mobileChatUx';

export interface H5UrlState {
  tab?: MobileTab;
  chatScope?: 'global' | 'workspace';
  workspaceId?: string;
}

const VALID_TABS = new Set<MobileTab>(['chat', 'duty', 'cards', 'canvas']);

/** Hydrate initial Web/H5 navigation state from URL query parameters. */
export function readH5UrlState(): H5UrlState {
  try {
    const params = new URLSearchParams(window.location.search);
    const rawTab = params.get('h5_tab') as MobileTab | null;
    const rawScope = params.get('h5_scope');
    const rawWs = params.get('h5_ws')?.trim();
    return {
      ...(rawTab && VALID_TABS.has(rawTab) ? { tab: rawTab } : {}),
      ...(rawScope === 'global' || rawScope === 'workspace' ? { chatScope: rawScope } : {}),
      ...(rawWs ? { workspaceId: rawWs } : {}),
    };
  } catch {
    return {};
  }
}

/** Sync active H5 tab/scope/workspace into URL query params via replaceState without reloading. */
export function writeH5UrlState(state: H5UrlState): void {
  try {
    if (typeof window === 'undefined' || !window.history?.replaceState) return;
    if (document.documentElement.dataset.pulseWeb !== 'true') return;
    const url = new URL(window.location.href);
    if (state.tab) url.searchParams.set('h5_tab', state.tab);
    if (state.chatScope) url.searchParams.set('h5_scope', state.chatScope);
    if (state.workspaceId) url.searchParams.set('h5_ws', state.workspaceId);
    const next = `${url.pathname}${url.search}${url.hash}`;
    const curr = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (next !== curr) {
      window.history.replaceState(window.history.state, '', next);
    }
  } catch {
    // Ignore non-standard/opaque origins in tests.
  }
}

export function resolveInitialH5NavState(
  pendingNav: H5UrlState | null,
  usesGlobalChat: boolean,
  fallbackWorkspaceId?: string,
): { tab: MobileTab; chatScope: 'global' | 'workspace'; workspaceId: string } {
  const urlState = readH5UrlState();
  return {
    tab: pendingNav?.tab ?? urlState.tab ?? (usesGlobalChat ? 'chat' : 'cards'),
    chatScope: pendingNav?.chatScope ?? urlState.chatScope ?? (usesGlobalChat ? 'global' : 'workspace'),
    workspaceId: pendingNav?.workspaceId || urlState.workspaceId || fallbackWorkspaceId || '',
  };
}
