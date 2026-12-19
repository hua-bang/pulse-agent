import type { MobileWorkspaceItem } from '../../mobileCardsRender';

function hostLabelFromEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).host || endpoint;
  } catch {
    return endpoint;
  }
}

export function groupWorkspaces(opts: {
  workspaces: readonly MobileWorkspaceItem[];
  currentEndpoint?: string;
  savedWorkspaces?: ReadonlyArray<{ workspaceId: string; endpoint: string; shareLabel?: string }>;
  deviceLabels?: ReadonlyMap<string, string>;
  agentLanguage?: 'zh' | 'en';
}) {
  const current = opts.currentEndpoint?.replace(/\/+$/, '');
  const saved = new Map(opts.savedWorkspaces?.map(item => [item.workspaceId, item]));
  const local: MobileWorkspaceItem[] = [];
  const external = new Map<string, MobileWorkspaceItem[]>();
  const en = opts.agentLanguage === 'en';
  const shared = en ? 'Shared with me' : '共享给我';
  const name = (endpoint: string) => opts.deviceLabels?.get(endpoint) || hostLabelFromEndpoint(endpoint);
  for (const workspace of opts.workspaces) {
    const entry = saved.get(workspace.id);
    const endpoint = entry?.endpoint.replace(/\/+$/, '');
    if (!current || !endpoint || endpoint === current) {
      local.push(workspace);
      continue;
    }
    const key = entry?.shareLabel ? '' : endpoint;
    const items = external.get(key) ?? [];
    items.push(workspace);
    external.set(key, items);
  }
  const groups = Array.from(external, ([endpoint, items]) => ({
    label: endpoint ? (opts.agentLanguage ? name(endpoint) : '来自 ' + name(endpoint)) : shared,
    items,
  }));
  const currentLabel = en ? 'Current device' : '当前设备';
  return {
    local,
    groups,
    label: current ? [name(current), currentLabel].join(' · ') : currentLabel,
  };
}
