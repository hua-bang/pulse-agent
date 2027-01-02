// @vitest-environment happy-dom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatWorkerOverview } from '../index';
import { H5WorkerChat } from '../H5WorkerChat';
import { WorkerDockPortals } from '../WorkerDockPortals';
import { DockPortProvider } from '../../../../../shared/dockPort';
import {
  ChatWorkerOverviewProvider,
  useReportWorkerCard,
  type WorkerOverviewEntry,
  type WorkerOverviewState,
} from '../context';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../../../../i18n', () => ({
  useI18n: () => ({ language: 'en', t: (key: string) => key }),
}));

vi.mock('../../../../coding-agent/icon', () => ({
  AgentIcon: ({ id }: { id: string }) => <span data-testid={`icon-${id}`} />,
}));

type WorkerFixture = Partial<WorkerOverviewEntry> & {
  dispatchId: string;
  agentType: string;
  agentLabel: string;
  title: string;
  state: WorkerOverviewState;
  onOpenTerminal?: () => void;
  onStop?: () => void;
};

function FakeWorkerCard({ onOpenTerminal, onStop, ...entry }: WorkerFixture) {
  useReportWorkerCard(
    {
      mode: 'structured',
      startedAt: Date.now() - 12_000,
      ptySessionId: `pty-${entry.dispatchId}`,
      ...entry,
    },
    { onOpenTerminal, onStop },
  );
  return <div data-worker-dispatch-id={entry.dispatchId}>{entry.title}</div>;
}

function Harness({ workers }: { workers: WorkerFixture[] }) {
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

function mount(workers: WorkerFixture[]) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root?.render(<Harness workers={workers} />));
  return host;
}

function withMobileViewport(run: () => void) {
  const origMatchMedia = window.matchMedia;
  window.matchMedia = vi
    .fn()
    .mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
  try {
    run();
  } finally {
    window.matchMedia = origMatchMedia;
  }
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
    const stopBtns = Array.from(
      el.querySelectorAll<HTMLButtonElement>('.chat-worker-overview__row-stop'),
    );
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

    const confirmBtn = el.querySelector<HTMLButtonElement>(
      '.chat-worker-overview__takeover-btn--primary',
    );
    expect(confirmBtn).not.toBeNull();
    act(() => {
      confirmBtn?.click();
    });
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
  });

  it('opens native WorkerDetailSheet on mobile H5 without terminal takeover until confirmed', () => {
    withMobileViewport(() => {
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

      expect(el.querySelector('.chat-worker-overview__trigger')?.textContent).toContain('All tasks');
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

      const takeoverBtn = detailSheet?.querySelector<HTMLButtonElement>(
        '[data-action="worker-terminal-open"]',
      );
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
    });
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

  it('shows waiting and running segments in the summary bar', () => {
    const el = mount([
      {
        dispatchId: 'w-wait',
        agentType: 'claude-code',
        agentLabel: 'Claude Code',
        title: 'Fix PTY sync race',
        state: 'needs_attention',
      },
      {
        dispatchId: 'w-run',
        agentType: 'codex',
        agentLabel: 'Codex',
        title: 'Audit',
        state: 'running',
      },
    ]);

    const segments = el.querySelectorAll('.chat-worker-overview__segment');
    expect(segments).toHaveLength(2);
    expect(segments[0]?.textContent).toBe('1 needs input');
    expect(segments[1]?.textContent).toBe('1 Running');
  });

  it('keeps unknown workers visible as syncing', () => {
    const el = mount([
      {
        dispatchId: 'w-sync',
        agentType: 'codex',
        agentLabel: 'Codex',
        title: 'Warm up',
        state: 'unknown',
      },
    ]);

    act(() => {
      el.querySelector<HTMLButtonElement>('.chat-worker-overview__trigger')?.click();
    });
    const row = el.querySelector<HTMLButtonElement>('.chat-worker-overview__row');
    expect(row?.textContent).toContain('Warm up');
    expect(row?.textContent).toContain('Syncing');
    expect(el.querySelector('.chat-worker-overview__section-head')?.textContent).toContain('Syncing');
  });

  it('shows the progress timeline with the latest step highlighted only while running', () => {
    withMobileViewport(() => {
      mount([
        {
          dispatchId: 'w-run',
          agentType: 'claude-code',
          agentLabel: 'Claude Code',
          title: 'Fix terminal',
          state: 'running',
          model: 'Claude Opus',
          device: 'Mac',
          progressLines: ['Read terminal', 'Reproduce keyboard', 'Verify layout'],
          logLines: ['raw 1', 'raw 2'],
        },
      ]);
      act(() => {
        document.body.querySelector<HTMLButtonElement>('.chat-worker-overview__trigger')?.click();
      });
      act(() => {
        document.body.querySelector<HTMLButtonElement>('.chat-worker-overview__row')?.click();
      });

      const sheet = document.body.querySelector('[data-worker-detail-id="w-run"]');
      expect(sheet?.querySelector('.chat-worker-detail__model')?.textContent).toBe('Claude Opus');
      expect(sheet?.querySelector('.chat-worker-detail__pair')?.textContent).toContain('Mac');
      const events = Array.from(sheet?.querySelectorAll('.chat-worker-detail__event') ?? []);
      expect(events.map((event) => event.textContent)).toEqual([
        'Read terminal',
        'Reproduce keyboard',
        'Verify layout',
      ]);
      expect(
        events.map((event) => event.classList.contains('chat-worker-detail__event--active')),
      ).toEqual([false, false, true]);
      const raw = sheet?.querySelector<HTMLDetailsElement>('details.chat-worker-detail__raw');
      expect(raw).not.toBeNull();
      expect(raw?.open).toBe(false);
    });
  });

  it('hides missing model and timeline highlight when the worker is not running', () => {
    withMobileViewport(() => {
      mount([
        {
          dispatchId: 'w-idle',
          agentType: 'codex',
          agentLabel: 'Codex',
          title: 'Quality audit',
          state: 'idle',
          progressLines: ['Ran lint'],
        },
      ]);
      act(() => {
        document.body.querySelector<HTMLButtonElement>('.chat-worker-overview__trigger')?.click();
      });
      act(() => {
        document.body.querySelector<HTMLButtonElement>('.chat-worker-overview__row')?.click();
      });

      const sheet = document.body.querySelector('[data-worker-detail-id="w-idle"]');
      expect(sheet?.querySelector('.chat-worker-detail__model')).toBeNull();
      expect(sheet?.querySelector('.chat-worker-detail__event--active')).toBeNull();
      expect(sheet?.querySelector('details.chat-worker-detail__raw')).toBeNull();
      expect(sheet?.querySelectorAll('.chat-worker-detail__event')).toHaveLength(1);
    });
  });

  it('renders interleaved thinking, intermediate assistant text, and tool groups chronologically in H5WorkerChat', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const localRoot = createRoot(host);
    try {
      const entry: WorkerOverviewEntry = {
        dispatchId: 'w-stream-1',
        ptySessionId: 'worker:w-stream-1',
        agentType: 'agy',
        agentLabel: 'Antigravity',
        title: 'Fix syncState',
        mode: 'terminal',
        interactive: true,
        state: 'running',
        startedAt: Date.now() - 5000,
        promptPreview: 'Fix syncState bug',
        steps: [
          { id: 's1', kind: 'thinking', detail: 'First inspect context.tsx', status: 'done' },
          { id: 's2', kind: 'text', speaker: 'assistant', detail: 'Checking context.tsx now.', status: 'done' },
          { id: 's3', kind: 'tool', toolName: 'read_file', detail: 'context.tsx', status: 'done' },
          { id: 's4', kind: 'thinking', detail: 'Found missing syncState equality check', status: 'done' },
          { id: 's5', kind: 'tool', toolName: 'run_command', detail: 'vitest run', status: 'running' },
        ],
      };
      act(() => {
        localRoot.render(<H5WorkerChat entry={entry} sent={[]} zh={true} />);
      });

      const turns = host.querySelectorAll('.h5-worker-result');
      expect(turns).toHaveLength(1);
      const orderedClasses = Array.from(turns[0]!.children)
        .filter((el) =>
          el.classList.contains('h5-worker-thinking') ||
          el.classList.contains('h5-worker-prose') ||
          el.classList.contains('h5-worker-steps'),
        )
        .map((el) => {
          if (el.classList.contains('h5-worker-thinking')) return 'thinking';
          if (el.classList.contains('h5-worker-prose')) return 'assistant';
          return el.classList.contains('h5-worker-steps--active') ? 'tools-active' : 'tools-done';
        });
      expect(orderedClasses).toEqual(['thinking', 'assistant', 'tools-done', 'thinking', 'tools-active']);
      expect(host.textContent).not.toContain('chat.worker.progress.noReportedReply');
    } finally {
      act(() => localRoot.unmount());
      host.remove();
    }
  });

  it('places Working status after the latest user follow-up and deduplicates assistant replies across thinking', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const localRoot = createRoot(host);
    try {
      const entry: WorkerOverviewEntry = {
        dispatchId: 'w-followup-1',
        ptySessionId: 'worker:w-followup-1',
        agentType: 'claude-code',
        agentLabel: 'Claude Code',
        title: 'Advice',
        mode: 'terminal',
        interactive: true,
        state: 'running',
        startedAt: Date.now() - 8000,
        steps: [
          { id: 's1', kind: 'note', speaker: 'assistant', detail: 'First answer.', status: 'done' },
          { id: 's2', kind: 'thinking', detail: 'Keep it brief.', status: 'done' },
          { id: 's3', kind: 'text', speaker: 'assistant', detail: 'First answer.', status: 'done' },
          { id: 's4', kind: 'note', speaker: 'user', detail: 'Follow-up question?', status: 'done' },
        ],
      };
      act(() => {
        localRoot.render(<H5WorkerChat entry={entry} sent={[]} zh={true} />);
      });

      const children = Array.from(host.children);
      expect(children.map((el) => el.className)).toEqual([
        'h5-worker-result',
        'h5-worker-prompt',
        'h5-worker-result',
      ]);
      const priorTurn = children[0]!;
      expect(priorTurn.querySelectorAll('.h5-worker-prose')).toHaveLength(1);
      expect(priorTurn.querySelector('[role="status"]')).toBeNull();
      const priorOrder = Array.from(priorTurn.children)
        .filter(
          (el) =>
            el.classList.contains('h5-worker-thinking') || el.classList.contains('h5-worker-prose'),
        )
        .map((el) => (el.classList.contains('h5-worker-thinking') ? 'thinking' : 'assistant'));
      expect(priorOrder).toEqual(['thinking', 'assistant']);

      expect(children[1]!.textContent).toContain('Follow-up question?');
      const trailingTurn = children[2]!;
      expect(trailingTurn.querySelector('[role="status"]')?.textContent).toContain(
        'chat.worker.progress.running',
      );
    } finally {
      act(() => localRoot.unmount());
      host.remove();
    }
  });

  it('supports in-modal quick worker switching with needs_attention priority and H5 sub-row', () => {
    vi.stubGlobal('innerWidth', 390);
    Object.assign(document.documentElement.dataset, {
      pulseWeb: 'true',
      pulseH5Tab: 'chat',
      pulseH5Runtime: 'true',
    });
    try {
      withMobileViewport(() => {
        mount([
          {
            dispatchId: 'w-run',
            agentType: 'codex',
            agentLabel: 'Codex',
            title: 'Run test suite',
            state: 'running',
            startedAt: 100,
          },
          {
            dispatchId: 'w-attn',
            agentType: 'claude-code',
            agentLabel: 'Claude Code',
            title: 'Approve migration',
            state: 'needs_attention',
            startedAt: 200,
          },
        ]);

        act(() => {
          document.body.querySelector<HTMLButtonElement>('.chat-worker-overview__trigger')?.click();
        });
        const rows = Array.from(
          document.body.querySelectorAll<HTMLButtonElement>('.chat-worker-overview__row'),
        );
        // Open the running worker first so the sibling needs_attention dot is visible.
        act(() => {
          rows[1]?.click();
        });
        expect(document.body.querySelector('[data-worker-detail-id="w-run"]')).not.toBeNull();
        expect(document.body.querySelector('.h5-worker-subrow')?.textContent).toBe('Run test suite');
        expect(document.body.querySelector('[data-testid="worker-sibling-attention"]')).not.toBeNull();

        act(() => {
          document.body
            .querySelector<HTMLButtonElement>('.h5-worker-title--switchable')
            ?.click();
        });
        const items = Array.from(
          document.body.querySelectorAll<HTMLButtonElement>('.h5-worker-switcher__item'),
        );
        expect(items).toHaveLength(2);
        expect(items[0]?.textContent).toContain('Approve migration');

        act(() => {
          items[0]?.click();
        });
        expect(document.body.querySelector('[data-worker-detail-id="w-attn"]')).not.toBeNull();
        expect(document.body.querySelector('.h5-worker-switcher')).toBeNull();
      });
    } finally {
      delete document.documentElement.dataset.pulseWeb;
      delete document.documentElement.dataset.pulseH5Tab;
      delete document.documentElement.dataset.pulseH5Runtime;
      vi.unstubAllGlobals();
    }
  });

  it('closes H5 overview sheet on pulse-h5-worker-back', () => {
    withMobileViewport(() => {
      mount([
        {
          dispatchId: 'w-1',
          agentType: 'claude-code',
          agentLabel: 'Claude Code',
          title: 'Analyze pipeline',
          state: 'running',
        },
      ]);
      act(() => {
        document.body.querySelector<HTMLButtonElement>('.chat-worker-overview__trigger')?.click();
      });
      expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
      act(() => {
        window.dispatchEvent(new CustomEvent('pulse-h5-worker-back'));
      });
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    });
  });

  it('mounts only one inline H5WorkerDetail per RightDock host when two ChatViews share the same worker', () => {
    const sharedHost = document.createElement('div');
    const mountA = document.createElement('div');
    const mountB = document.createElement('div');
    document.body.append(sharedHost, mountA, mountB);
    const rootA = createRoot(mountA);
    const rootB = createRoot(mountB);
    const entry: WorkerOverviewEntry = {
      dispatchId: 'w-dup-1',
      ptySessionId: 'worker:w-dup-1',
      agentType: 'agy',
      agentLabel: 'Antigravity',
      title: '2027 Research',
      mode: 'terminal',
      interactive: true,
      state: 'running',
      startedAt: Date.now() - 3000,
    };
    const dockPort = {
      hostView: 'chat',
      actions: {
        openWorker: vi.fn(),
        closeWorker: vi.fn(),
      },
      workerHosts: { 'w-dup-1': sharedHost },
    } as never;

    const PortalHarness = () => {
      const ref = useRef<HTMLDivElement | null>(null);
      return (
        <DockPortProvider value={dockPort}>
          <ChatWorkerOverviewProvider rootRef={ref} conversationKey="conv-dup">
            <WorkerDockPortals
              entries={[entry]}
              activeDetailEntry={null}
              unified
              isMobileSheet={false}
              drafts={new Map()}
              onUpdateDraft={vi.fn()}
            />
          </ChatWorkerOverviewProvider>
        </DockPortProvider>
      );
    };

    try {
      act(() => {
        rootA.render(<PortalHarness />);
        rootB.render(<PortalHarness />);
      });
      expect(sharedHost.querySelectorAll('.desktop-worker-inline')).toHaveLength(1);

      // Unmounting the first owner cleanly hands ownership over to the remaining portal.
      act(() => {
        rootA.unmount();
      });
      expect(sharedHost.querySelectorAll('.desktop-worker-inline')).toHaveLength(1);
    } finally {
      act(() => {
        rootB.unmount();
      });
      sharedHost.remove();
      mountA.remove();
      mountB.remove();
    }
  });
});
