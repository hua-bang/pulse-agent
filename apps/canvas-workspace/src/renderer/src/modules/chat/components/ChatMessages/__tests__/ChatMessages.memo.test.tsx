// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../../i18n';
import type { AgentChatMessage, CanvasNode } from '../../../../../types';
import * as mentions from '../../../mentions/mentions';
import { ChatMessages } from '..';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

const makeNode = (overrides: Partial<CanvasNode> = {}): CanvasNode => ({
  id: 'node-1',
  type: 'file',
  title: 'Architecture Spec',
  x: 100,
  y: 200,
  width: 320,
  height: 240,
  data: { filePath: '/spec.md', content: '# Spec' },
  ...overrides,
});

describe('ChatMessages historical row memoization', () => {
  it('skips re-rendering historical rows on turn start/end while gating recovery buttons via ChatTurnBusyContext', async () => {
    const renderSpy = vi.spyOn(mentions, 'renderMdWithMentions');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const historicalUser: AgentChatMessage = {
      role: 'user',
      content: 'Email ops@example.com about @[node:node-1|Architecture Spec]',
      timestamp: 100,
    };
    const historicalAssistant: AgentChatMessage = {
      role: 'assistant',
      content: 'Reviewed the architecture spec.',
      timestamp: 101,
      turnStatus: 'failed',
      failureKind: 'network',
      retryable: true,
    };
    const nextUser: AgentChatMessage = {
      role: 'user',
      content: 'Follow-up question',
      timestamp: 200,
    };
    const streamingAssistant: AgentChatMessage = {
      role: 'assistant',
      content: 'Working on follow-up…',
      timestamp: 201,
      contentBlocks: [{ type: 'text', text: 'Working on follow-up…' }],
    };

    const messageTools = new Map();
    const collapsedSections = new Set<number>();
    const expandedTools = new Set<number>();
    const nodes = [makeNode()];
    const onEditUserMessage = vi.fn();
    const onRegenerate = vi.fn();
    const onFork = vi.fn();

    const mountThread = async (messages: AgentChatMessage[], loading: boolean, currentNodes = nodes) => {
      await act(async () => {
        root?.render(
          <I18nProvider>
            <ChatMessages
              messages={messages}
              loading={loading}
              nodes={currentNodes}
              workspaceId="ws-memo"
              conversationKey="session-memo"
              streamingTools={[]}
              messageTools={messageTools}
              collapsedSections={collapsedSections}
              expandedTools={expandedTools}
              pendingClarify={null}
              clarifyInput=""
              onClarifyInputChange={vi.fn()}
              onAnswerClarification={vi.fn(async () => undefined)}
              onToggleSection={vi.fn()}
              onToggleToolExpand={vi.fn()}
              onEditUserMessage={onEditUserMessage}
              onRegenerate={onRegenerate}
              onFork={onFork}
            />
          </I18nProvider>,
        );
      });
    };

    await mountThread([historicalUser, historicalAssistant], false);
    expect(renderSpy).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[aria-label="Edit and resend"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Fork chat from here"]')).not.toBeNull();
    expect(host.querySelector('.chat-turn-outcome__action')).not.toBeNull();

    // Starting a new streaming turn must not re-render historical rows, while
    // ChatTurnBusyContext hides edit/fork/retry buttons on historical rows.
    renderSpy.mockClear();
    await mountThread([historicalUser, historicalAssistant, nextUser, streamingAssistant], true);
    const historicalRendersOnStart = renderSpy.mock.calls.filter(
      ([content]) => content === historicalUser.content || content === historicalAssistant.content,
    );
    expect(historicalRendersOnStart).toHaveLength(0);
    expect(host.querySelector('[aria-label="Edit and resend"]')).toBeNull();
    expect(host.querySelector('[aria-label="Fork chat from here"]')).toBeNull();
    expect(host.querySelector('.chat-turn-outcome__action')).toBeNull();

    // Finishing the turn restores recovery buttons without re-rendering earlier historical rows.
    renderSpy.mockClear();
    await mountThread([historicalUser, historicalAssistant, nextUser, streamingAssistant], false);
    const historicalRendersOnEnd = renderSpy.mock.calls.filter(
      ([content]) => content === historicalUser.content || content === historicalAssistant.content,
    );
    expect(historicalRendersOnEnd).toHaveLength(0);
    expect(host.querySelectorAll('[aria-label="Edit and resend"]').length).toBeGreaterThan(0);
    expect(host.querySelectorAll('[aria-label="Fork chat from here"]').length).toBeGreaterThan(0);
    expect(host.querySelector('.chat-turn-outcome__action')).not.toBeNull();

    // Dragging or resizing a canvas node (x/y/width/height change only) causes 0 re-renders.
    renderSpy.mockClear();
    await mountThread(
      [historicalUser, historicalAssistant, nextUser, streamingAssistant],
      false,
      [makeNode({ x: 480, y: 640, width: 420, height: 300 })],
    );
    expect(renderSpy).not.toHaveBeenCalled();

    // Renaming a mentioned canvas node updates ONLY the message with @[node:...] marker.
    renderSpy.mockClear();
    await mountThread(
      [historicalUser, historicalAssistant, nextUser, streamingAssistant],
      false,
      [makeNode({ title: 'Architecture Spec v2' })],
    );
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(renderSpy.mock.calls[0]?.[0]).toBe(historicalUser.content);
    expect(host.textContent).toContain('Architecture Spec v2');
  });
});
