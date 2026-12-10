// @vitest-environment happy-dom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerLiveState } from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import { ChatWorkerOverview } from '../index';
import { ChatWorkerOverviewProvider, useReportWorkerCard } from '../context';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../../../../i18n', () => ({
  useI18n: () => ({ language: 'en', t: (key: string) => key }),
}));

vi.mock('../../../../coding-agent/icon', () => ({
  AgentIcon: ({ id }: { id: string }) => <span data-testid={`icon-${id}`} />,
}));

function FakeWorkerCard({
  dispatchId,
  agentType,
  agentLabel,
  title,
  state,
  summaryLine,
  onOpenTerminal,
  onStop,
}: {
  dispatchId: string;
  agentType: string;
  agentLabel: string;
  title: string;
  state: WorkerLiveState;
  summaryLine?: string;
  onOpenTerminal?: () => void;
  onStop?: () => void;
}) {
  useReportWorkerCard(
    {
      dispatchId,
      agentType,
      agentLabel,
      title,
      mode: 'structured',
      state,
      summaryLine,
      startedAt: Date.now() - 12_000,
      ptySessionId: `pty-${dispatchId}`,
    },
    { onOpenTerminal, onStop },
  );
  return <div data-worker-dispatch-id={dispatchId}>{title}</div>;
}

function Harness({
  workers,
}: {
  workers: Array<{
    dispatchId: string;
    agentType: string;
    agentLabel: string;
    title: string;
    state: WorkerLiveState;
    summaryLine?: string;
    onOpenTerminal?: () => void;
    onStop?: () => void;
  }>;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  return (
    <div ref={rootRef}>
      <ChatWorkerOverviewProvider rootRef={rootRef} conversationKey="conv-1">
        <ChatWorkerOverview />
        {workers.map((w) => (
          <FakeWorkerCard key={w.dispatchId} {...w} />
        ))}
      </ChatWorkerOverviewProvider>
    </div>
  );
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(
  workers: Array<{
    dispatchId: string;
    agentType: string;
    agentLabel: string;
    title: string;
    state: WorkerLiveState;
    summaryLine?: string;
    onOpenTerminal?: () => void;
    onStop?: () => void;
  }>,
) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root?.render(<Harness workers={workers} />));
  return host;
}

describe('ChatWorkerOverview', () => {
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    host = null;
    root = null;
    delete document.documentElement.dataset.pulseH5WorkerSheet;
  });

  it('renders nothing when no workers exist in the chat', () => {
    const el = mount([]);
    expect(el.querySelector('.chat-worker-overview')).toBeNull();
  });

  it('opens tab and locates card on desktop, and stops inline without opening tab', () => {
    const onOpenTerminal = vi.fn();
    const onStop = vi.fn();
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    const el = mount([
      {
        dispatchId: 'w-done',
        agentType: 'codex',
        agentLabel: 'Codex',
        title: 'Engineering quality audit',
        state: 'idle',
      },
      {
        dispatchId: 'w-run',
        agentType: 'claude-code',
        agentLabel: 'Claude Code',
        title: 'Architecture deep dive',
        state: 'running',
        summaryLine: 'Reading pty-manager.ts',
        onStop,
      },
      {
        dispatchId: 'w-wait',
        agentType: 'claude-code',
        agentLabel: 'Claude Code',
        title: 'Fix PTY sync race',
        state: 'needs_attention',
        summaryLine: 'Waiting for permission',
        onOpenTerminal,
      },
    ]);

    const trigger = el.querySelector<HTMLButtonElement>('.chat-worker-overview__trigger');
    expect(trigger?.textContent).toContain('1 needs input');
    act(() => {
      trigger?.click();
    });

    const rows = Array.from(el.querySelectorAll<HTMLButtonElement>('.chat-worker-overview__row'));
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain('Fix PTY sync race');
    expect(rows[1]?.textContent).toContain('Architecture deep dive');
    expect(rows[2]?.textContent).toContain('Engineering quality audit');

    // Inline Stop button stops a single worker directly without opening terminal.
    const stopBtns = Array.from(el.querySelectorAll<HTMLButtonElement>('.chat-worker-overview__row-stop'));
    act(() => {
      stopBtns[1]?.click();
    });
    expect(onStop).toHaveBeenCalledTimes(1);

    // Clicking an active structured worker locates card and asks confirmation before interrupting it.
    act(() => {
      rows[0]?.click();
    });
    expect(onOpenTerminal).not.toHaveBeenCalled();
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    expect(document.body.querySelector('[data-worker-detail-id="w-wait"]')).toBeNull();

    const confirmBtn = el.querySelector<HTMLButtonElement>('.chat-worker-overview__takeover-btn--primary');
    expect(confirmBtn).not.toBeNull();
    act(() => {
      confirmBtn?.click();
    });
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
  });

  it('opens native WorkerDetailSheet on mobile H5 without terminal takeover until confirmed', () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    try {
      const onOpenTerminal = vi.fn();
      const el = mount([
        {
          dispatchId: 'w-wait',
          agentType: 'claude-code',
          agentLabel: 'Claude Code',
          title: 'Fix PTY sync race',
          state: 'needs_attention',
          summaryLine: 'Waiting for permission',
          onOpenTerminal,
        },
      ]);

      act(() => {
        el.querySelector<HTMLButtonElement>('.chat-worker-overview__trigger')?.click();
      });
      const row = document.body.querySelector<HTMLButtonElement>('.chat-worker-overview__row');
      act(() => {
        row?.click();
      });
      expect(onOpenTerminal).not.toHaveBeenCalled();
      const detailSheet = document.body.querySelector('[data-worker-detail-id="w-wait"]');
      expect(detailSheet).not.toBeNull();

      const takeoverBtn = detailSheet?.querySelector<HTMLButtonElement>('[data-action="worker-terminal-open"]');
      act(() => {
        takeoverBtn?.click();
      });
      expect(onOpenTerminal).not.toHaveBeenCalled();
      const confirmBtn = Array.from(detailSheet?.querySelectorAll('button') ?? []).find((b) =>
        b.textContent?.includes('Take over'),
      );
      act(() => {
        confirmBtn?.click();
      });
      expect(onOpenTerminal).toHaveBeenCalledTimes(1);
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it('closes the overview dialog on Escape', () => {
    const el = mount([
      {
        dispatchId: 'w-1',
        agentType: 'claude-code',
        agentLabel: 'Claude Code',
        title: 'Analyze pipeline',
        state: 'running',
      },
    ]);

    const trigger = el.querySelector<HTMLButtonElement>('.chat-worker-overview__trigger');
    act(() => {
      trigger?.click();
    });
    expect(el.querySelector('[role="dialog"]')).not.toBeNull();

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(el.querySelector('[role="dialog"]')).toBeNull();
  });
});
