import type { AgentChatContentBlock, AgentChatToolCall } from './agent-chat';

function settleTrailingThinking(blocks: AgentChatContentBlock[], now = Date.now()): AgentChatContentBlock[] {
  const last = blocks[blocks.length - 1];
  if (last?.type === 'thinking' && last.finishedAt === undefined) {
    return [...blocks.slice(0, -1), { ...last, finishedAt: now }];
  }
  return blocks;
}

/** Pure updates keep already-published snapshots immutable. */
export function appendContentText(
  blocks: AgentChatContentBlock[],
  text: string,
): AgentChatContentBlock[] {
  if (!text) return blocks;
  const settled = settleTrailingThinking(blocks);
  const last = settled[settled.length - 1];
  return last?.type === 'text'
    ? [...settled.slice(0, -1), { type: 'text', text: last.text + text }]
    : [...settled, { type: 'text', text }];
}

export function appendContentThinking(
  blocks: AgentChatContentBlock[],
  text: string,
  now = Date.now(),
): AgentChatContentBlock[] {
  if (!text) return blocks;
  const last = blocks[blocks.length - 1];
  return last?.type === 'thinking' && last.finishedAt === undefined
    ? [...blocks.slice(0, -1), { ...last, text: last.text + text }]
    : [...blocks, { type: 'thinking', text, startedAt: now }];
}

export function appendContentTool(
  blocks: AgentChatContentBlock[],
  tool: Pick<AgentChatToolCall, 'id' | 'toolCallId'>,
): AgentChatContentBlock[] {
  const exists = blocks.some(block => block.type === 'tool' && (
    tool.toolCallId ? block.toolCallId === tool.toolCallId : block.toolId === tool.id
  ));
  if (exists) return blocks;
  const settled = settleTrailingThinking(blocks);
  return [...settled, {
    type: 'tool', toolId: tool.id, toolCallId: tool.toolCallId,
  }];
}

export function contentText(blocks: AgentChatContentBlock[]): string {
  return blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('');
}

/** Backends may return only their last text step, or return text without streaming. */
export function finishContentBlocks(
  blocks: AgentChatContentBlock[],
  response: string,
): AgentChatContentBlock[] {
  const settled = settleTrailingThinking(blocks);
  const streamed = contentText(settled);
  if (!response || streamed.endsWith(response)) return settled;
  if (response.startsWith(streamed)) return appendContentText(settled, response.slice(streamed.length));
  return appendContentText(settled, response);
}

/** Apply a backend's public-text sanitization without restoring removed prose. */
export function retainContentText(
  blocks: AgentChatContentBlock[],
  text: string,
): AgentChatContentBlock[] {
  const start = contentText(blocks).indexOf(text);
  if (!text || start < 0) {
    return appendContentText(blocks.filter(block => block.type !== 'text'), text);
  }
  let offset = 0;
  return blocks.flatMap<AgentChatContentBlock>(block => {
    if (block.type !== 'text') return [block];
    const from = Math.max(0, start - offset);
    const to = Math.min(block.text.length, start + text.length - offset);
    offset += block.text.length;
    return to > from ? [{ type: 'text' as const, text: block.text.slice(from, to) }] : [];
  });
}

export type ChatProcessStep =
  | { type: 'thinking'; key: string; text: string; startedAt?: number; finishedAt?: number }
  | { type: 'tool'; tool: AgentChatToolCall };

export type ChatContentGroup =
  | { type: 'text'; text: string }
  | { type: 'tools'; tools: AgentChatToolCall[]; steps?: ChatProcessStep[] };

/** Only consecutive thinking/tool steps coalesce into one process timeline. */
export function groupContentBlocks(
  blocks: AgentChatContentBlock[],
  tools: AgentChatToolCall[],
): ChatContentGroup[] {
  const groups: ChatContentGroup[] = [];
  let thinkingIndex = 0;
  for (const block of blocks) {
    if (block.type === 'text') {
      groups.push(block);
      continue;
    }
    if (block.type === 'thinking') {
      if (!block.text.trim()) continue;
      const step: ChatProcessStep = {
        type: 'thinking',
        key: `thinking-${thinkingIndex++}`,
        text: block.text,
        startedAt: block.startedAt,
        finishedAt: block.finishedAt,
      };
      const previous = groups[groups.length - 1];
      if (previous?.type === 'tools') {
        if (!previous.steps) previous.steps = previous.tools.map(t => ({ type: 'tool' as const, tool: t }));
        previous.steps.push(step);
      } else {
        groups.push({ type: 'tools', tools: [], steps: [step] });
      }
      continue;
    }
    const tool = tools.find(candidate =>
      (block.toolCallId && candidate.toolCallId ? candidate.toolCallId === block.toolCallId : candidate.id === block.toolId));
    if (!tool) continue;
    const previous = groups[groups.length - 1];
    if (previous?.type === 'tools') {
      previous.tools.push(tool);
      if (previous.steps) previous.steps.push({ type: 'tool', tool });
    } else {
      groups.push({ type: 'tools', tools: [tool] });
    }
  }
  return groups;
}
