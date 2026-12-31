import type { DockPreviewTab, DockState } from '../state/dock-types';
import { CHAT_TAB_ID } from '../../../../../shared/dock/dock-tab-ids';
import { terminalTabAgentTitle } from '../../../../../shared/dock/tabRefs';

export interface DockTabSwitcherItem {
  id: string;
  title: string;
  kind: 'chat' | 'terminal' | DockPreviewTab['kind'];
  faviconUrl?: string;
  url?: string;
  agentType?: string;
}

interface Labels {
  chatTabEnabled: boolean;
  chatTitle: string;
  terminalTitle: string;
}

/** One visible-tab projection shared by the strip, keyboard cycle and menu. */
export function getDockTabSwitcherItems(
  state: DockState,
  { chatTabEnabled, chatTitle, terminalTitle }: Labels,
): DockTabSwitcherItem[] {
  return [
    ...(chatTabEnabled
      ? [{ id: CHAT_TAB_ID, title: chatTitle, kind: 'chat' as const }]
      : []),
    ...state.terminalTabs.map((tab) => ({
      id: tab.id,
      title: tab.title ?? terminalTabAgentTitle(tab) ?? `${terminalTitle} ${tab.ordinal}`,
      kind: 'terminal' as const,
      ...(tab.agentType ? { agentType: tab.agentType } : {}),
    })),
    ...state.tabs.map((tab) => ({
      id: tab.id,
      title: tab.title,
      kind: tab.kind,
      ...(tab.kind === 'link' ? { url: tab.url } : {}),
      ...(tab.kind === 'link' && tab.faviconUrl ? { faviconUrl: tab.faviconUrl } : {}),
      ...(tab.kind === 'worker' && tab.agentType ? { agentType: tab.agentType } : {}),
    })),
  ];
}

export const dockTabDomain = (url?: string): string => {
  if (!url) return '';
  try { return new URL(url).host; } catch { return url; }
};

export const filterDockTabs = (items: readonly DockTabSwitcherItem[], query: string): DockTabSwitcherItem[] => {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(item => terms.every(term => `${item.title} ${item.url ?? ''}`.toLocaleLowerCase().includes(term)));
};

const SHARED_PREFIX_MIN = 4;
const HINT_QUERY_KEYS = ['id', 'task_id', 'taskId', 'history_id', 'tab', 'page'];

const extractUrlHint = (url?: string): string => {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    for (const key of HINT_QUERY_KEYS) {
      const value = parsed.searchParams.get(key)?.trim();
      if (value) return value.slice(0, 16);
    }
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (last) return decodeURIComponent(last).slice(0, 16);
    return parsed.hostname.replace(/^www\./, '').slice(0, 16);
  } catch {
    return '';
  }
};

const longestCommonPrefix = (values: readonly string[]): string => {
  if (values.length < 2) return '';
  let prefix = values[0]!;
  for (let index = 1; index < values.length; index += 1) {
    const current = values[index]!;
    let match = 0;
    const limit = Math.min(prefix.length, current.length);
    while (match < limit && prefix[match] === current[match]) match += 1;
    prefix = prefix.slice(0, match);
    if (!prefix) break;
  }
  return prefix;
};

/**
 * Produces compact display labels for content tabs so sibling tabs with
 * identical titles or long shared prefixes remain distinguishable when narrow.
 * Unique tabs keep their original title unchanged.
 */
export const disambiguateDockTabLabels = (tabs: readonly DockPreviewTab[]): Map<string, string> => {
  const labels = new Map<string, string>();
  const byExactTitle = new Map<string, DockPreviewTab[]>();

  for (const tab of tabs) {
    const normalized = tab.title.trim();
    labels.set(tab.id, tab.title);
    if (!normalized) continue;
    const group = byExactTitle.get(normalized);
    if (group) group.push(tab);
    else byExactTitle.set(normalized, [tab]);
  }

  const handledIds = new Set<string>();
  for (const [title, group] of byExactTitle) {
    if (group.length < 2) continue;
    const hints = group.map((tab) => (tab.kind === 'link' ? extractUrlHint(tab.url) : ''));
    const uniqueHints = new Set(hints.filter(Boolean));
    const useHints = uniqueHints.size === group.length;
    group.forEach((tab, index) => {
      const suffix = useHints ? hints[index]! : String(index + 1);
      labels.set(tab.id, `${title} · ${suffix}`);
      handledIds.add(tab.id);
    });
  }

  const byLeadingBucket = new Map<string, DockPreviewTab[]>();
  for (const tab of tabs) {
    if (handledIds.has(tab.id)) continue;
    const trimmed = tab.title.trim();
    if (trimmed.length <= SHARED_PREFIX_MIN || /^https?:\/\//i.test(trimmed)) continue;
    const bucketKey = trimmed.slice(0, SHARED_PREFIX_MIN).toLocaleLowerCase();
    const bucket = byLeadingBucket.get(bucketKey);
    if (bucket) bucket.push(tab);
    else byLeadingBucket.set(bucketKey, [tab]);
  }

  for (const bucket of byLeadingBucket.values()) {
    if (bucket.length < 2) continue;
    const trimmedTitles = bucket.map((tab) => tab.title.trim());
    const rawLcp = longestCommonPrefix(trimmedTitles);
    // Snap back to the last separator boundary so words/IDs are never cut mid-token.
    const boundaryMatch = rawLcp.match(/^(.+?[\s\-–—:|/·•]+)[^\s\-–—:|/·•]*$/);
    const lcp = boundaryMatch ? boundaryMatch[1]! : rawLcp;
    if (lcp.trim().length < SHARED_PREFIX_MIN) continue;
    const lead = lcp.slice(0, 2).trim();
    bucket.forEach((tab, index) => {
      const tail = trimmedTitles[index]!.slice(lcp.length).replace(/^[\s\-–—:|/·•]+/, '');
      if (tail) {
        labels.set(tab.id, lead ? `${lead}…${tail}` : `…${tail}`);
      }
    });
  }

  return labels;
};
