import { useCallback, useRef } from 'react';
import { isH5AgentTab } from '../../../../shared/canvasMotion';
import type {
  AgentContextTabRef,
  AgentScope,
  CanvasNode,
  AgentChatMessage,
  MentionItem,
  WorkspaceOption,
} from '../../../../types';
import { useI18n, type I18nKey } from '../../../../i18n';
import { MENTION_MAX_ITEMS, sortAndCapMentionItems } from '../ChatMentionPopup/constants';
import { buildTabMentionItems } from '../../mentions/mentions';
import { flattenEntries } from '../../mentions/fileMentionItems';
import { loadRoleMentionItems } from '../../mentions/roleMentionItems';
import { buildStaticMentionItems } from '../../mentions/staticMentionItems';
import { loadAppMentionItems } from '../../mentions/appMentionItems';
import { loadInstalledPluginMentionItems } from '../../mentions/pluginMentionItems';
import { loadCanvasNodeMentionItems } from '../../mentions/canvasNodeMentionItems';
import { buildWorkerMentionItems } from '../../mentions/workerMentions';

const tabKindLabelKey = (kind: AgentContextTabRef['kind']): I18nKey => {
  switch (kind) {
    case 'link': return 'chat.tabKind.link';
    case 'artifact': return 'chat.tabKind.artifact';
    case 'node-detail': return 'chat.tabKind.nodeDetail';
    case 'canvas': return 'chat.tabKind.canvas';
    case 'terminal': return 'chat.tabKind.terminal';
  }
};

interface Options {
  agentScope: AgentScope;
  allWorkspaces?: WorkspaceOption[];
  dockTabs?: AgentContextTabRef[];
  knowledgeTags?: Array<{ id: string; name: string; workspaceIds?: string[] }>;
  messages?: readonly AgentChatMessage[];
  nodes?: CanvasNode[];
  rootFolder?: string;
  scopeId: string;
  workspaceId?: string;
}

export const useMentionItems = ({
  agentScope,
  allWorkspaces,
  dockTabs,
  knowledgeTags,
  messages,
  nodes,
  rootFolder,
  scopeId,
  workspaceId,
}: Options) => {
  const { t } = useI18n();
  const filesCacheRef = useRef(new Map<string, MentionItem[]>());
  const skillsCacheRef = useRef(new Map<string, MentionItem[]>());

  const describeTab = useCallback((tab: AgentContextTabRef): string => {
    const type = t(tabKindLabelKey(tab.kind));
    const owningWorkspaceId = tab.workspaceId ?? tab.dockWorkspaceId;
    const workspace = owningWorkspaceId
      ? allWorkspaces?.find(item => item.id === owningWorkspaceId)?.name ?? owningWorkspaceId
      : undefined;
    const description = workspace
      ? t('chat.tabMention.description', { type, workspace })
      : type;
    return tab.isActive
      ? t('chat.tabMention.current', { description })
      : description;
  }, [allWorkspaces, t]);

  const loadSkillItems = useCallback(async (): Promise<MentionItem[]> => {
    const cached = skillsCacheRef.current.get(scopeId);
    if (cached) return cached;
    try {
      const result = await window.canvasWorkspace.agent.listSkills({ scope: agentScope });
      const items: MentionItem[] = result.ok && result.skills
        ? result.skills.map(skill => ({ type: 'skill', label: skill.name, description: skill.description }))
        : [];
      skillsCacheRef.current.set(scopeId, items);
    } catch {
      skillsCacheRef.current.set(scopeId, []);
    }
    return skillsCacheRef.current.get(scopeId) ?? [];
  }, [agentScope, scopeId]);

  const buildMentionItems = useCallback(async (query: string, trigger: '@' | '/') => {
    if (trigger === '/') {
      const skills = await loadSkillItems();
      const normalized = query.toLowerCase();
      const filtered = normalized
        ? skills.filter(item => item.label.toLowerCase().includes(normalized)
          || item.description?.toLowerCase().includes(normalized))
        : skills;
      return filtered.slice(0, MENTION_MAX_ITEMS);
    }

    // Independent IPC reads: load them concurrently, not back to back.
    const [roleItems, pluginItems, appItems, otherCanvasNodeItems] = await Promise.all([
      loadRoleMentionItems(),
      loadInstalledPluginMentionItems(),
      loadAppMentionItems(),
      allWorkspaces ? loadCanvasNodeMentionItems(allWorkspaces, workspaceId) : [],
    ]);
    const workerItems = buildWorkerMentionItems(messages);
    // Always leave room for new dispatches in the capped Worker section.
    if (isH5AgentTab()) {
      workerItems.sort((a, b) => Number(Boolean(a.workerPtySessionId)) - Number(Boolean(b.workerPtySessionId)));
    }
    const items: MentionItem[] = [...workerItems, ...roleItems, ...appItems, ...pluginItems];
    if (dockTabs) items.push(...buildTabMentionItems(dockTabs, describeTab));
    items.push(...buildStaticMentionItems({
      allWorkspaces,
      workspaceId,
      nodes,
      knowledgeTags,
    }));
    // After the current canvas's nodes, so they keep the per-group slots first.
    items.push(...otherCanvasNodeItems);

    if (workspaceId && rootFolder) {
      const cacheKey = `${scopeId}:${rootFolder}`;
      if (!filesCacheRef.current.has(cacheKey)) {
        try {
          const result = await window.canvasWorkspace.file.listDir(rootFolder, 2);
          filesCacheRef.current.set(cacheKey, result.ok && result.entries
            ? flattenEntries(result.entries, rootFolder)
            : []);
        } catch {
          filesCacheRef.current.set(cacheKey, []);
        }
      }
      items.push(...(filesCacheRef.current.get(cacheKey) ?? []));
    }

    const normalizedQuery = query.toLowerCase();
    const filtered = normalizedQuery
      ? items.filter(item => item.label.toLowerCase().includes(normalizedQuery)
        || item.description?.toLowerCase().includes(normalizedQuery))
      : items;
    return sortAndCapMentionItems(filtered);
  }, [allWorkspaces, describeTab, dockTabs, knowledgeTags, loadSkillItems, messages, nodes, rootFolder, scopeId, workspaceId]);

  /**
   * Session hits for an `@` query. Kept separate from `buildMentionItems` so
   * the local items can paint without waiting on the cross-workspace search.
   */
  const searchSessionMentionItems = useCallback(async (query: string): Promise<MentionItem[]> => {
    if (!query.trim()) return [];
    try {
      const result = await window.canvasWorkspace.agent.searchSessions(query, 5);
      if (!result.ok || !result.hits) return [];
      return result.hits.map(hit => ({
        type: 'session' as const,
        label: hit.preview || hit.date,
        sessionId: hit.sessionId,
        workspaceId: hit.workspaceId,
        description: `${hit.workspaceName} · ${hit.date}`,
      }));
    } catch {
      // Session search is additive.
      return [];
    }
  }, []);

  return { buildMentionItems, describeTab, searchSessionMentionItems };
};
