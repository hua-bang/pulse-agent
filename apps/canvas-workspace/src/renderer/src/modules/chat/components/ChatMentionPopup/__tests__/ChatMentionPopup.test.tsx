// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../../../i18n';
import { ChatMentionPopup } from '..';
import type { MentionItem } from '../../../../../types';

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

describe('ChatMentionPopup', () => {
  it('exposes editor-owned selection as a listbox with options', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    const mentionItems: MentionItem[] = [
      { type: 'role', roleId: 'role-1', label: 'Reviewer' },
      { type: 'plugin', pluginId: 'arcade', pluginIconKey: 'arcade', label: 'Arcade' },
      { type: 'session', sessionId: 'session-1', workspaceId: 'workspace-1', label: 'Earlier chat' },
    ];
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatMentionPopup
            mentionItems={mentionItems}
            mentionIndex={1}
            onSelectMention={vi.fn()}
            onMentionIndexChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const listbox = host.querySelector<HTMLElement>('[role="listbox"]');
    expect(listbox?.id).toBe('chat-mention-listbox');
    expect(listbox?.getAttribute('aria-label')).toBe('Mention suggestions');

    const options = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options).toHaveLength(3);
    expect(options.map((option) => option.id)).toEqual([
      'chat-mention-option-0',
      'chat-mention-option-1',
      'chat-mention-option-2',
    ]);
    expect(options.map((option) => option.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    expect(options.every((option) => option.tabIndex === -1)).toBe(true);
    expect(options[1].querySelector<HTMLImageElement>('.chat-plugin-brand-icon img')?.src)
      .toContain('arcade');
  });

  it('distinguishes accessible loading and empty states', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatMentionPopup
            mentionItems={[]}
            mentionIndex={0}
            isLoading
            onSelectMention={vi.fn()}
            onMentionIndexChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const listbox = host.querySelector<HTMLElement>('[role="listbox"]');
    const status = host.querySelector<HTMLElement>('[role="status"]');
    expect(listbox?.getAttribute('aria-busy')).toBe('true');
    expect(status?.textContent).toContain('Searching mentions');
    expect(listbox?.contains(status ?? null)).toBe(false);
    expect(host.querySelector('.chat-spin')).not.toBeNull();
    expect(host.textContent).not.toContain('No matching mentions');

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatMentionPopup
            mentionItems={[]}
            mentionIndex={0}
            onSelectMention={vi.fn()}
            onMentionIndexChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    expect(listbox?.getAttribute('aria-busy')).toBe('false');
    expect(host.querySelector('[role="status"]')?.textContent).toBe('No matching mentions');
    expect(host.querySelector('.chat-spin')).toBeNull();
  });

  it('renders the coding agent brand icon for agent canvas nodes with nodeAgentType', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(
        <I18nProvider>
          <ChatMentionPopup
            mentionItems={[
              {
                type: 'node',
                nodeId: 'agent-agy',
                label: 'AGY 猫酷',
                nodeType: 'agent',
                nodeAgentType: 'agy',
              },
              {
                type: 'node',
                nodeId: 'agent-claude',
                label: 'Claude Helper',
                nodeType: 'agent',
                nodeAgentType: 'claude-code',
              },
              {
                type: 'node',
                nodeId: 'agent-generic',
                label: 'Legacy Agent',
                nodeType: 'agent',
              },
            ]}
            mentionIndex={0}
            onSelectMention={vi.fn()}
            onMentionIndexChange={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    const options = Array.from(host.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(options).toHaveLength(3);
    // AGY brand mark uses its multi-stop linearGradient
    expect(options[0].querySelector('linearGradient')).not.toBeNull();
    // Claude Code brand mark uses its signature coral fill
    expect(options[1].querySelector('path[fill="#D97757"]')).not.toBeNull();
    // Agent node without nodeAgentType falls back to the generic MentionNodeIcon
    expect(options[2].querySelector('linearGradient')).toBeNull();
    expect(options[2].querySelector('svg[viewBox="0 0 14 14"]')).not.toBeNull();
  });
});

