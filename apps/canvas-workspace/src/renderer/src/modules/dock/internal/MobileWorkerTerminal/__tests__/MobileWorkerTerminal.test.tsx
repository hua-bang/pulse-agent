// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const writeMock = vi.fn();
const killMock = vi.fn();
const resizeMock = vi.fn();
const scrollToBottomMock = vi.fn();
const spawnMock = vi.fn(async () => ({ ok: true, leaseId: 'lease-1' }));

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    buffer = { active: { viewportY: 10, baseY: 10 } };
    private dataCb?: (d: string) => void;
    loadAddon() {}
    open() {}
    write() {}
    writeln() {}
    focus() {}
    scrollToBottom() {
      scrollToBottomMock();
    }
    dispose() {}
    onData(cb: (d: string) => void) {
      this.dataCb = cb;
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    emitInput(d: string) {
      this.dataCb?.(d);
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    fit() {}
    proposeDimensions() {
      return { cols: 80, rows: 24 };
    }
  },
}));

import { I18nProvider } from '../../../../../i18n';
import { MobileWorkerTerminal } from '../index';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('MobileWorkerTerminal (Orca UX)', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    (window as unknown as Record<string, unknown>).canvasWorkspace = {
      pty: {
        spawn: spawnMock,
        write: writeMock,
        kill: killMock,
        resize: resizeMock,
        onData: () => () => {},
        onExit: () => () => {},
      },
    };
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as unknown as Record<string, unknown>).canvasWorkspace;
  });

  it('subscribes once across repeated Agent opens and detaches without launching or killing the session', async () => {
    const detach = vi.fn();
    const subscribe = vi.fn(() => detach);
    const target = {
      dispatchId: 'node',
      ptySessionId: 'original',
      agentType: 'agy',
      title: 'AGY',
      subscribe,
    };
    const close = () => root.render(null);
    for (let click = 0; click < 2; click++) {
      await act(async () => {
        root.render(
          <I18nProvider>
            <MobileWorkerTerminal target={{ ...target }} onClose={close} />
          </I18nProvider>,
        );
      });
    }
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledWith('original', expect.any(Function), expect.any(Function));
    expect(spawnMock).not.toHaveBeenCalled();
    expect(writeMock).not.toHaveBeenCalled();
    act(() => document.querySelector<HTMLButtonElement>('.orca-term__circle-btn')!.click());
    expect(detach).toHaveBeenCalledTimes(1);
    expect(killMock).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.pulseMobileTerminal).toBeUndefined();
  });

  it('renders Orca topbar, floating pill accessory bar, Ctrl strip, D-pad, and session switcher', async () => {
    const onClose = vi.fn();
    const onSelectSession = vi.fn();
    const target = {
      dispatchId: 'w-agy-1',
      ptySessionId: 'worker:w-agy-1',
      agentType: 'agy',
      title: '你好呀',
      cwd: '/Users/dev/pulse-agent',
    };
    const other = {
      dispatchId: 'w-cc-2',
      ptySessionId: 'worker:w-cc-2',
      agentType: 'claude-code',
      title: 'Fix CI',
      cwd: '/Users/dev/pulse-agent',
    };

    await act(async () => {
      root.render(
        <I18nProvider>
          <MobileWorkerTerminal
            target={target}
            sessions={[target, other]}
            onSelectSession={onSelectSession}
            onClose={onClose}
          />
        </I18nProvider>,
      );
    });

    expect(document.documentElement.dataset.pulseMobileTerminal).toBe('true');
    expect(document.body.textContent).toContain('你好呀');
    expect(document.body.textContent).toContain('pulse-agent');

    // Tap Esc in floating pill
    const escBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent === 'Esc',
    );
    expect(escBtn).toBeTruthy();
    act(() => escBtn?.click());
    expect(writeMock).toHaveBeenCalledWith('worker:w-agy-1', '\x1b');

    // Arm Ctrl and tap C in subbar
    const ctrlBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent === 'Ctrl',
    );
    act(() => ctrlBtn?.click());
    const cBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.orca-term__subbar-key'),
    ).find((b) => b.textContent === 'C');
    expect(cBtn).toBeTruthy();
    act(() => cBtn?.click());
    expect(writeMock).toHaveBeenCalledWith('worker:w-agy-1', '\x03');

    // Open session switcher badge [2] and switch to second session
    const countBtn = document.querySelector<HTMLButtonElement>('.orca-term__count-btn');
    expect(countBtn?.textContent).toContain('2');
    act(() => countBtn?.click());
    const otherBtn = Array.from(document.querySelectorAll('.orca-term__popover-item')).find((b) =>
      b.textContent?.includes('Fix CI'),
    );
    expect(otherBtn).toBeTruthy();
    act(() => otherBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(onSelectSession).toHaveBeenCalledWith(other);

    // Tap back button
    const backBtn = document.querySelector<HTMLButtonElement>('.orca-term__circle-btn');
    act(() => backBtn?.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('updates viewport geometry on keyboard open/close without auto-scrolling or spamming PTY resize', async () => {
    const vvTarget = new EventTarget();
    const vv = Object.assign(vvTarget, { height: 844, offsetTop: 0 });
    const prevInnerHeight = window.innerHeight;
    const prevVv = window.visualViewport;
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });

    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <MobileWorkerTerminal
              target={{
                dispatchId: 'w-agy-2',
                ptySessionId: 'worker:w-agy-2',
                agentType: 'agy',
                title: 'Coding Agent',
                cwd: '/tmp/ai-network',
              }}
              onClose={vi.fn()}
            />
          </I18nProvider>,
        );
      });

      const overlay = document.querySelector<HTMLElement>('.orca-term');
      expect(overlay?.style.height).toBe('844px');
      expect(overlay?.style.top).toBe('0px');

      scrollToBottomMock.mockClear();
      resizeMock.mockClear();

      // Open keyboard: visualViewport shrinks and shifts offsetTop
      act(() => {
        vv.height = 510;
        vv.offsetTop = 24;
        vv.dispatchEvent(new Event('resize'));
        vv.dispatchEvent(new Event('scroll'));
      });
      expect(overlay?.style.height).toBe('510px');
      expect(overlay?.style.top).toBe('24px');

      // Close keyboard: visualViewport restores
      act(() => {
        vv.height = 844;
        vv.offsetTop = 0;
        vv.dispatchEvent(new Event('resize'));
        vv.dispatchEvent(new Event('scroll'));
      });
      expect(overlay?.style.height).toBe('844px');
      expect(overlay?.style.top).toBe('0px');

      expect(scrollToBottomMock).not.toHaveBeenCalled();
      expect(resizeMock).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'innerHeight', { value: prevInnerHeight, configurable: true });
      Object.defineProperty(window, 'visualViewport', { value: prevVv, configurable: true });
    }
  });
});
