import type { CanvasNode, MentionItem, WorkspaceOption } from '../../../types';
import { getNodeDisplayLabel } from '../../../utils/nodeLabel';

interface StaticMentionItemsOptions {
  allWorkspaces?: WorkspaceOption[];
  workspaceId?: string;
  nodes?: CanvasNode[];
  knowledgeTags?: Array<{
    id: string;
    name: string;
    workspaceIds?: string[];
  }>;
}

const AGENT_TYPE_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity (agy)',
  pi: 'Pi',
};

function agentNodeDescription(data: { agentType?: string; cwd?: string } | undefined): string | undefined {
  const parts: string[] = [];
  if (data?.agentType) {
    parts.push(AGENT_TYPE_LABELS[data.agentType] ?? data.agentType);
  }
  const cwd = data?.cwd?.trim().replace(/\/+$/, '');
  if (cwd) {
    const base = cwd.split('/').pop();
    if (base) parts.push(base);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** Synchronous scope-owned candidates; async roles/files/sessions and other canvases' nodes stay in the hook. */
export const buildStaticMentionItems = ({
  allWorkspaces,
  workspaceId,
  nodes,
  knowledgeTags,
}: StaticMentionItemsOptions): MentionItem[] => {
  const items: MentionItem[] = [];
  for (const workspace of allWorkspaces ?? []) {
    if (workspace.id !== workspaceId) {
      items.push({ type: 'workspace', label: workspace.name, workspaceId: workspace.id });
    }
  }
  if (workspaceId) {
    for (const node of nodes ?? []) {
      const agentData = node.type === 'agent'
        ? (node.data as { agentType?: string; cwd?: string } | undefined)
        : undefined;
      const nodeAgentType = agentData?.agentType;
      const description = node.type === 'agent' ? agentNodeDescription(agentData) : undefined;
      items.push({
        type: 'node',
        nodeId: node.id,
        label: getNodeDisplayLabel(node),
        nodeType: node.type,
        ...(nodeAgentType ? { nodeAgentType } : {}),
        ...(description ? { description } : {}),
        path: (node.data as { filePath?: string })?.filePath,
      });
    }
  }
  for (const tag of knowledgeTags ?? []) {
    items.push({
      type: 'tag',
      label: tag.name,
      workspaceIds: tag.workspaceIds,
    });
  }
  return items;
};
