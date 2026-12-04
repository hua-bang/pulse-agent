import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AgentChatContentBlock } from '../../../../../../shared/agent-chat';
import { groupContentBlocks, type ChatProcessStep } from '../../../../../../shared/chat-content-blocks';
import type { CanvasNode, ToolCallStatus } from '../../../../types';
import { useRoleColors, useRoleNameColors } from '../../mentions/roleMentionItems';
import { renderMdWithMentions } from '../../mentions/mentions';
import { renderMermaidIn } from '../../../../utils/mermaid';
import { useHighlighterVersion } from '../../../../utils/syntaxHighlighter';
import { MarkdownContent } from './MarkdownContent';
import { StreamingMarkdown } from './StreamingMarkdown';

interface Props {
  blocks: AgentChatContentBlock[];
  tools: ToolCallStatus[];
  streaming: boolean;
  nodes?: CanvasNode[];
  rootFolder?: string;
  renderTools: (
    tools: ToolCallStatus[],
    collapsed: boolean,
    toggle: () => void,
    steps?: ChatProcessStep[],
  ) => ReactNode;
}

function TextBlock({ text, streaming, nodes, rootFolder }: {
  text: string;
  streaming: boolean;
  nodes?: CanvasNode[];
  rootFolder?: string;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const roleColors = useRoleColors();
  const roleNames = useRoleNameColors();
  // highlighterVersion re-renders plain code once the highlighter loads.
  const highlighterVersion = useHighlighterVersion();
  const renderStreaming = useCallback((markdown: string) => renderMdWithMentions(markdown, nodes, {
    streaming: true, rootFolder, roleColors, roleNames,
  }), [nodes, rootFolder, roleColors, roleNames, highlighterVersion]);
  const html = useMemo(() => (streaming ? '' : renderMdWithMentions(text, nodes, {
    rootFolder, roleColors, roleNames,
  })), [text, nodes, streaming, rootFolder, roleColors, roleNames, highlighterVersion]);
  useEffect(() => {
    if (!streaming) renderMermaidIn(bodyRef.current);
  }, [html, streaming]);
  if (streaming) return <StreamingMarkdown text={text} render={renderStreaming} />;
  return <MarkdownContent imagePreview bodyRef={bodyRef} html={html} />;
}

function ToolGroup({
  tools,
  steps,
  isLiveTail,
  renderTools,
}: Pick<Props, 'tools' | 'renderTools'> & { steps?: ChatProcessStep[]; isLiveTail: boolean }) {
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const collapsed = userCollapsed ?? !isLiveTail;
  return <>{renderTools(tools, collapsed, () => setUserCollapsed(prev => !(prev ?? !isLiveTail)), steps)}</>;
}

export function OrderedChatContent({ blocks, tools, streaming, nodes, rootFolder, renderTools }: Props) {
  const groups = groupContentBlocks(blocks, tools);
  return <div className="chat-ordered-content">
    {groups.map((group, index) => group.type === 'text' ? (
      <TextBlock
        key={`text-${index}`}
        text={group.text}
        streaming={streaming && index === groups.length - 1}
        nodes={nodes}
        rootFolder={rootFolder}
      />
    ) : (
      <ToolGroup
        key={`tools-${index}`}
        tools={group.tools}
        steps={group.steps}
        isLiveTail={streaming && index === groups.length - 1}
        renderTools={renderTools}
      />
    ))}
  </div>;
}
