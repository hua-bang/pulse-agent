// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { AgentChatMessage } from '../../../types';
import {
  buildWorkerMentionChip,
  buildWorkerMentionItems,
  renderWorkerMentionHtml,
} from './workerMentions';

describe('workerMentions', () => {
  it('lists active dispatched workers from chat history alongside built-in worker types', () => {
    const messages: AgentChatMessage[] = [
      {
        role: 'assistant',
        content: 'Dispatched worker.',
        timestamp: 1,
        toolCalls: [
          {
            id: 1,
            name: 'worker_dispatch',
            status: 'succeeded',
            result: JSON.stringify({
              ok: true,
              dispatchId: 'w-cc-112233',
              ptySessionId: 'worker:w-cc-112233',
              agentType: 'claude-code',
              title: '修复登录超时',
            }),
          },
        ],
      },
    ];

    const items = buildWorkerMentionItems(messages);
    expect(items.map((item) => item.label)).toEqual([
      '修复登录超时',
      'Claude Code',
      'Codex',
      'Antigravity (agy)',
    ]);
    expect(items[0]).toMatchObject({
      type: 'worker',
      workerAgentType: 'claude-code',
      workerPtySessionId: 'worker:w-cc-112233',
      workerDispatchId: 'w-cc-112233',
    });
    expect(items[1]).toMatchObject({
      type: 'worker',
      workerAgentType: 'claude-code',
    });
    expect(items[1].workerPtySessionId).toBeUndefined();
    expect(items[3]).toMatchObject({
      type: 'worker',
      workerAgentType: 'agy',
    });
  });

  it('builds mention chips and renders transcript HTML for both worker types and sessions', () => {
    const typeChip = buildWorkerMentionChip({
      label: 'Claude Code',
      workerAgentType: 'claude-code',
    });
    expect(typeChip.dataset.mention).toBe('worker:type:claude-code|Claude%20Code');
    expect(typeChip.dataset.agentType).toBe('claude-code');
    expect(typeChip.querySelector('.chat-mention-chip-icon')?.innerHTML).toContain('#D97757');

    const agyChip = buildWorkerMentionChip({
      label: 'Antigravity (agy)',
      workerAgentType: 'agy',
    });
    expect(agyChip.dataset.mention).toBe('worker:type:agy|Antigravity%20(agy)');
    expect(agyChip.dataset.agentType).toBe('agy');
    expect(agyChip.querySelector('.chat-mention-chip-icon')?.innerHTML).toContain('agy-chip-grad-');

    const sessionChip = buildWorkerMentionChip({
      label: '补单测',
      workerAgentType: 'codex',
      workerPtySessionId: 'worker:w-cdx-aabbcc',
      workerDispatchId: 'w-cdx-aabbcc',
    });
    expect(sessionChip.dataset.mention).toBe(
      'worker:session:worker%3Aw-cdx-aabbcc|codex|%E8%A1%A5%E5%8D%95%E6%B5%8B',
    );
    expect(sessionChip.dataset.workerPtySessionId).toBe('worker:w-cdx-aabbcc');
    expect(sessionChip.dataset.agentType).toBe('codex');

    const html = renderWorkerMentionHtml(sessionChip.dataset.mention ?? '');
    expect(html).toContain('chat-mention-chip--agent');
    expect(html).toContain('data-agent-type="codex"');
    expect(html).toContain('补单测');
    expect(html).toContain('data-worker-pty-session-id="worker:w-cdx-aabbcc"');
  });
});
