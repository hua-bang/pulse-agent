import {
  WORKER_MENTION_PREFIX,
  parseWorkerMention,
  type WorkerAgentType,
} from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import type { AgentChatMessage, MentionItem } from '../../../types';
import { encodeMentionPart } from './mentionMarkers';
import { mentionIconSvg } from './mentionIcons';
import { agentIconMarkup } from '../../coding-agent/icon';

export { WORKER_MENTION_PREFIX };

const BUILTIN_WORKERS: ReadonlyArray<{
  agentType: WorkerAgentType;
  label: string;
  description: string;
}> = [
  {
    agentType: 'claude-code',
    label: 'Claude Code',
    description: 'Claude Code · Worker Terminal',
  },
  {
    agentType: 'codex',
    label: 'Codex',
    description: 'Codex · Worker Terminal',
  },
  {
    agentType: 'agy',
    label: 'Antigravity (agy)',
    description: 'Antigravity CLI · Worker Terminal',
  },
];

const WORKER_AGENT_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity (agy)',
};

function parseJsonRecord(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readString(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Build `@` mention candidates for Router-to-Worker dispatch:
 * 1. Already-dispatched workers from the current conversation (newest first, deduped by ptySessionId)
 * 2. Built-in worker types (`Claude Code`, `Codex`) for dispatching a fresh worker
 */
export function buildWorkerMentionItems(messages?: readonly AgentChatMessage[]): MentionItem[] {
  const sessionItems: MentionItem[] = [];
  const seenPtyIds = new Set<string>();

  if (messages && messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const toolCalls = messages[i]?.toolCalls;
      if (!toolCalls || toolCalls.length === 0) continue;
      for (let j = toolCalls.length - 1; j >= 0; j--) {
        const tool = toolCalls[j];
        if (tool.name !== 'worker_dispatch') continue;
        const parsed = parseJsonRecord(tool.result);
        const ptySessionId = readString(parsed, 'ptySessionId');
        if (!ptySessionId || seenPtyIds.has(ptySessionId)) continue;
        seenPtyIds.add(ptySessionId);
        const agentType = readString(parsed, 'agentType') ?? 'claude-code';
        const title = readString(parsed, 'title') ?? ptySessionId;
        const dispatchId = readString(parsed, 'dispatchId') ?? ptySessionId;
        const agentLabel = WORKER_AGENT_LABELS[agentType] ?? agentType;
        sessionItems.push({
          type: 'worker',
          label: title,
          workerAgentType: agentType,
          workerPtySessionId: ptySessionId,
          workerDispatchId: dispatchId,
          description: `${agentLabel} · ${dispatchId}`,
        });
      }
    }
  }

  const builtinItems: MentionItem[] = BUILTIN_WORKERS.map((entry) => ({
    type: 'worker',
    label: entry.label,
    workerAgentType: entry.agentType,
    description: entry.description,
  }));

  return [...sessionItems, ...builtinItems];
}

export function buildWorkerMentionChip(
  item: Pick<MentionItem, 'label' | 'workerAgentType' | 'workerPtySessionId' | 'workerDispatchId'>,
): HTMLSpanElement {
  const agentType = item.workerAgentType ?? 'claude-code';
  const chip = document.createElement('span');
  chip.className = 'chat-mention-chip chat-mention-chip--input chat-mention-chip--agent';
  chip.contentEditable = 'false';
  chip.dataset.mention = item.workerPtySessionId
    ? `${WORKER_MENTION_PREFIX}session:${[item.workerPtySessionId, agentType, item.label].map(encodeMentionPart).join('|')}`
    : `${WORKER_MENTION_PREFIX}type:${[agentType, item.label].map(encodeMentionPart).join('|')}`;
  chip.dataset.mentionKind = 'worker';
  chip.dataset.nodeType = 'agent';
  chip.dataset.agentType = agentType;
  if (item.workerPtySessionId) {
    chip.dataset.workerPtySessionId = item.workerPtySessionId;
  }
  const agentLabel = WORKER_AGENT_LABELS[agentType] ?? agentType;
  chip.title = item.workerPtySessionId
    ? `${agentLabel} · ${item.label} (${item.workerDispatchId ?? item.workerPtySessionId})`
    : `${agentLabel} Worker`;

  const icon = document.createElement('span');
  icon.className = 'chat-mention-chip-icon';
  icon.innerHTML =
    agentIconMarkup(agentType, 13) ??
    `<svg width="12" height="12" viewBox="0 0 14 14" fill="none">${mentionIconSvg('agent')}</svg>`;
  const label = document.createElement('span');
  label.className = 'chat-mention-chip-label';
  label.textContent = item.label;
  chip.append(icon, label);
  return chip;
}

export function renderWorkerMentionHtml(raw: string): string {
  const ref = parseWorkerMention(raw);
  if (!ref) return '';
  const chip =
    ref.kind === 'session'
      ? buildWorkerMentionChip({
          label: ref.label,
          workerAgentType: ref.agentType,
          workerPtySessionId: ref.ptySessionId,
        })
      : buildWorkerMentionChip({
          label: ref.label,
          workerAgentType: ref.agentType,
        });
  chip.classList.remove('chat-mention-chip--input');
  chip.removeAttribute('contenteditable');
  return chip.outerHTML;
}
