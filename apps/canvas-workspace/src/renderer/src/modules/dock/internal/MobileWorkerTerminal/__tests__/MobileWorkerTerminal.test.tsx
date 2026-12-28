// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const writeMock = vi.fn();
const killMock = vi.fn();
const resizeMock = vi.fn();
const scrollToBottomMock = vi.fn();
const spawnMock = vi.fn(async () => ({ ok: true, leaseId: 'lease-1' }));

let proposedDims = { cols: 45, rows: 37 };
let mockBufferType: 'normal' | 'alternate' = 'normal';
let lastTermInstance: {
  cols: number;
  rows: number;
  options: Record<string, unknown>;
  buffer: { active: { viewportY: number; baseY: number; type: 'normal' | 'alternate' } };
  emitResize: (cols: number, rows: number) => void;
} | null = null;

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockTerminal {
    cols = 45;
    rows = 37;
    options: Record<string, unknown> = {};
    buffer = {
      active: {
        viewportY: 10,
        baseY: 10,
        get type() {
          return mockBufferType;
        },
      },
    };
    private dataCb?: (d: string) => void;
    private resizeCb?: (size: { cols: number; rows: number }) => void;
    constructor(opts?: Record<string, unknown>) {
      if (opts) this.options = { ...opts };
      lastTermInstance = this;
    }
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
    onResize(cb: (size: { cols: number; rows: number }) => void) {
      this.resizeCb = cb;
      return { dispose() {} };
    }
    emitInput(d: string) {
      this.dataCb?.(d);
    }
    emitResize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      this.resizeCb?.({ cols, rows });
    }
    resize(cols: number, rows: number) {
      this.emitResize(cols, rows);
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockFitAddon {
    fit() {
      if (lastTermInstance) {
        lastTermInstance.emitResize(proposedDims.cols, proposedDims.rows);
      }
    }
    proposeDimensions() {
      return { ...proposedDims };
    }
  },
}));

import { I18nProvider } from '../../../../../i18n';
import { MobileWorkerTerminal, shouldSendMobilePtyResize } from '../index';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('MobileWorkerTerminal (Orca UX)', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    proposedDims = { cols: 45, rows: 37 };
    mockBufferType = 'normal';
    lastTermInstance = null;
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

  it('adopts 1:1 (120, 32) remote cols+rows on attach and falls back to 120x32 on pre-#1471 legacy daemons', async () => {
    let remoteResizeCb: ((size: { cols: number; rows: number }) => void) | undefined;
    let streamDataCb: ((chunk: string) => void) | undefined;
    const subscribe = vi.fn((_id: string, onData: (chunk: string) => void) => {
      streamDataCb = onData;
      return () => {};
    });
    (window as unknown as Record<string, unknown>).canvasWorkspace = {
      pty: {
        spawn: spawnMock,
        write: writeMock,
        kill: killMock,
        resize: resizeMock,
        onData: () => () => {},
        onExit: () => () => {},
        onRemoteResize: (_id: string, cb: (size: { cols: number; rows: number }) => void) => {
          remoteResizeCb = cb;
          return () => {};
        },
        subscribe,
      },
    };

    proposedDims = { cols: 42, rows: 18 };
    await act(async () => {
      root.render(
        <I18nProvider>
          <MobileWorkerTerminal
            target={{
              dispatchId: 'w-legacy',
              ptySessionId: 'worker:w-legacy',
              agentType: 'claude-code',
              title: 'Legacy Daemon Worker',
              attachMode: 'attach',
            }}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    // Simulate legacy pre-#1471 daemon sending first data chunk WITHOUT a prior resize frame:
    act(() => {
      streamDataCb?.('\x1b[24Ahello from ink');
    });
    expect(lastTermInstance?.cols).toBe(120);
    expect(lastTermInstance?.rows).toBe(32);
    expect(resizeMock).not.toHaveBeenCalled();

    // And when an upgraded daemon sends explicit remote resize (132x40), both cols and rows adopt 1:1:
    act(() => {
      remoteResizeCb?.({ cols: 132, rows: 40 });
    });
    expect(lastTermInstance?.cols).toBe(132);
    expect(lastTermInstance?.rows).toBe(40);
    expect(resizeMock).not.toHaveBeenCalled();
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
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });

    const { bindMobileViewport } = await import('../../../../../platform/web-host/mobileViewport');
    const disposeViewport = bindMobileViewport();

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

      expect(document.documentElement.style.getPropertyValue('--h5-vv-height')).toBe('844px');
      expect(document.documentElement.style.getPropertyValue('--h5-vv-offset-top')).toBe('0px');

      scrollToBottomMock.mockClear();
      resizeMock.mockClear();

      // Open keyboard: visualViewport shrinks and shifts offsetTop
      act(() => {
        vv.height = 510;
        vv.offsetTop = 24;
        vv.dispatchEvent(new Event('resize'));
        vv.dispatchEvent(new Event('scroll'));
      });
      expect(document.documentElement.style.getPropertyValue('--h5-vv-height')).toBe('510px');
      expect(document.documentElement.style.getPropertyValue('--h5-vv-offset-top')).toBe('24px');
      expect(document.documentElement.dataset.pulseH5Keyboard).toBe('true');

      // Close keyboard: visualViewport restores
      act(() => {
        vv.height = 844;
        vv.offsetTop = 0;
        vv.dispatchEvent(new Event('resize'));
        vv.dispatchEvent(new Event('scroll'));
      });
      expect(document.documentElement.style.getPropertyValue('--h5-vv-height')).toBe('844px');
      expect(document.documentElement.style.getPropertyValue('--h5-vv-offset-top')).toBe('0px');
      expect(document.documentElement.dataset.pulseH5Keyboard).toBeUndefined();

      expect(scrollToBottomMock).not.toHaveBeenCalled();
      expect(resizeMock).not.toHaveBeenCalled();
    } finally {
      disposeViewport();
      Object.defineProperty(window, 'innerWidth', { value: prevInnerWidth, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: prevInnerHeight, configurable: true });
      Object.defineProperty(window, 'visualViewport', { value: prevVv, configurable: true });
    }
  });

  it('enforces >=28-row TUI floor, suppresses remote PTY resize on keyboard/subbar height transitions, and propagates cols + non-keyboard alternate-buffer changes', async () => {
    vi.useFakeTimers();
    const callbacks: Array<() => void> = [];
    const prevRO = globalThis.ResizeObserver;
    class FakeResizeObserver {
      private cb: () => void;
      constructor(cb: ResizeObserverCallback) {
        this.cb = () => cb([], this as unknown as ResizeObserver);
      }
      observe() {
        callbacks.push(this.cb);
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <MobileWorkerTerminal
              target={{
                dispatchId: 'w-cc-resize',
                ptySessionId: 'worker:w-cc-resize',
                agentType: 'claude-code',
                title: 'Claude Code',
                cwd: '/tmp/project',
              }}
              onClose={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(300);
      });

      // Initial mount syncs once and disables smoothScrollDuration on mobile
      expect(lastTermInstance?.options.smoothScrollDuration).toBe(0);
      expect(resizeMock).toHaveBeenCalledTimes(1);
      expect(resizeMock).toHaveBeenLastCalledWith('worker:w-cc-resize', 45, 37);

      resizeMock.mockClear();
      scrollToBottomMock.mockClear();

      // 1. Height shrinks (rows 37 -> 18), cols unchanged -> clamped at >=28 TUI safe floor, NO PTY SIGWINCH
      proposedDims = { cols: 45, rows: 18 };
      act(() => {
        for (const cb of callbacks) cb();
        vi.advanceTimersByTime(150);
      });
      expect(lastTermInstance?.rows).toBe(28);
      expect(resizeMock).not.toHaveBeenCalled();
      expect(scrollToBottomMock).not.toHaveBeenCalled();

      // 2. Height restores (rows 28 -> 37), cols unchanged -> NO PTY SIGWINCH
      proposedDims = { cols: 45, rows: 37 };
      act(() => {
        for (const cb of callbacks) cb();
        vi.advanceTimersByTime(150);
      });
      expect(lastTermInstance?.rows).toBe(37);
      expect(resizeMock).not.toHaveBeenCalled();
      expect(scrollToBottomMock).not.toHaveBeenCalled();

      // 3. Accessory subbar opens (rows 37 -> 32) -> NO PTY SIGWINCH
      proposedDims = { cols: 45, rows: 32 };
      act(() => {
        for (const cb of callbacks) cb();
        vi.advanceTimersByTime(150);
      });
      expect(lastTermInstance?.rows).toBe(32);
      expect(resizeMock).not.toHaveBeenCalled();

      // 4. Device rotation (cols 45 -> 92, rows 20 clamped to 28 floor) -> MUST send PTY resize
      proposedDims = { cols: 92, rows: 20 };
      act(() => {
        for (const cb of callbacks) cb();
        vi.advanceTimersByTime(150);
      });
      expect(resizeMock).toHaveBeenCalledTimes(1);
      expect(resizeMock).toHaveBeenLastCalledWith('worker:w-cc-resize', 92, 28);

      // 5. Alternate screen buffer height change when keyboard is closed -> MUST send PTY resize
      resizeMock.mockClear();
      mockBufferType = 'alternate';
      proposedDims = { cols: 92, rows: 34 };
      act(() => {
        for (const cb of callbacks) cb();
        vi.advanceTimersByTime(150);
      });
      expect(resizeMock).toHaveBeenCalledTimes(1);
      expect(resizeMock).toHaveBeenLastCalledWith('worker:w-cc-resize', 92, 34);

      // 6. Changing font size (A+) in fit-width mode refits local xterm and propagates new cols/rows
      resizeMock.mockClear();
      mockBufferType = 'normal';
      proposedDims = { cols: 80, rows: 30 };
      const moreBtn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="More actions"], button[aria-label="更多操作"]',
      );
      act(() => moreBtn?.click());
      const fontPlusBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('A+'),
      );
      expect(fontPlusBtn).toBeTruthy();
      act(() => fontPlusBtn?.click());
      expect(lastTermInstance?.cols).toBe(80);
      expect(lastTermInstance?.rows).toBe(30);
      expect(resizeMock).toHaveBeenLastCalledWith('worker:w-cc-resize', 80, 30);
    } finally {
      globalThis.ResizeObserver = prevRO;
      vi.useRealTimers();
    }
  });

  it('auto-resumes a Canvas Coding Agent (AGY) with cliSessionId on 404 instead of showing Terminal session is no longer running', async () => {
    vi.useFakeTimers();
    let dataListener: ((chunk: string) => void) | undefined;
    const subscribe = vi.fn(
      (_id: string, _onData: (d: string) => void, onExit: (code: number) => void) => {
        onExit(-1);
        return () => {};
      },
    );
    spawnMock.mockResolvedValueOnce({ ok: true, leaseId: 'lease-agy-resume' });
    (window as unknown as Record<string, unknown>).canvasWorkspace = {
      pty: {
        spawn: spawnMock,
        write: writeMock,
        kill: killMock,
        resize: resizeMock,
        subscribe,
        onData: (_id: string, cb: (chunk: string) => void) => {
          dataListener = cb;
          return () => {};
        },
        onExit: () => () => {},
      },
    };

    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <MobileWorkerTerminal
              target={{
                dispatchId: 'node-agy-1',
                ptySessionId: 'pty-agy-dead',
                agentType: 'agy',
                title: 'Coding Agent',
                cwd: '/work/ai-network',
                cliSessionId: 'agy-conv-99',
                isCanvasAgentNode: true,
                workspaceId: 'ws-1',
                attachMode: 'attach',
              }}
              onClose={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock).toHaveBeenCalledWith(
        'pty-agy-dead',
        expect.any(Number),
        expect.any(Number),
        '/work/ai-network',
        'ws-1',
        { PULSE_CANVAS_WORKSPACE_ID: 'ws-1', PULSE_CANVAS_NODE_ID: 'node-agy-1' },
      );

      act(() => {
        dataListener?.('$ ');
      });
      expect(writeMock).toHaveBeenCalledWith(
        'pty-agy-dead',
        expect.stringContaining("agy --conversation 'agy-conv-99'"),
      );
      expect(document.body.textContent).not.toContain('Terminal session is no longer running');
    } finally {
      vi.useRealTimers();
    }
  });

  it('replays savedScrollback and provides a one-tap Restart banner when an AGY Coding Agent has no cliSessionId yet', async () => {
    vi.useFakeTimers();
    const subscribe = vi.fn(
      (_id: string, _onData: (d: string) => void, onExit: (code: number) => void) => {
        onExit(-1);
        return () => {};
      },
    );
    spawnMock.mockResolvedValueOnce({ ok: true, leaseId: 'lease-agy-restart' });
    (window as unknown as Record<string, unknown>).canvasWorkspace = {
      pty: {
        spawn: spawnMock,
        write: writeMock,
        kill: killMock,
        resize: resizeMock,
        subscribe,
        getScrollback: vi.fn().mockResolvedValue({ ok: false }),
        onData: () => () => {},
        onExit: () => () => {},
      },
    };

    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <MobileWorkerTerminal
              target={{
                dispatchId: 'node-agy-2',
                ptySessionId: 'pty-agy-untracked',
                agentType: 'agy',
                title: 'Coding Agent',
                cwd: '/work/ai-network',
                initialPrompt: 'Audit radar logs',
                savedScrollback: 'Saved radar log line 1\nSaved radar log line 2',
                isCanvasAgentNode: true,
                workspaceId: 'ws-1',
                attachMode: 'attach',
              }}
              onClose={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        for (let i = 0; i < 5; i += 1) {
          await Promise.resolve();
        }
      });

      const restartBtn = document.querySelector<HTMLButtonElement>('.orca-term__status-action');
      expect(restartBtn).toBeTruthy();

      await act(async () => {
        restartBtn!.click();
        await Promise.resolve();
      });
      expect(spawnMock).toHaveBeenCalledTimes(1);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(writeMock).toHaveBeenCalledWith(
        'pty-agy-untracked',
        expect.stringContaining("agy --dangerously-skip-permissions 'Audit radar logs'"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('sets PULSE_CANVAS_WORKSPACE_ID, preserves agentArgs, and persists generated piSessionKey on mobile restart', async () => {
    vi.useFakeTimers();
    const saveMock = vi.fn(async (_id: string, _data: unknown) => ({ ok: true }));
    const loadMock = vi.fn(async () => ({
      ok: true,
      data: {
        nodes: [
          {
            id: 'node-pi-1',
            type: 'agent',
            data: { agentType: 'pi', sessionId: 'pty-pi-untracked' },
          },
        ],
        edges: [],
      },
    }));
    const subscribe = vi.fn(
      (_id: string, _onData: (d: string) => void, onExit: (code: number) => void) => {
        onExit(-1);
        return () => {};
      },
    );
    spawnMock.mockResolvedValueOnce({ ok: true, leaseId: 'lease-pi-restart' });
    (window as unknown as Record<string, unknown>).canvasWorkspace = {
      pty: {
        spawn: spawnMock,
        write: writeMock,
        kill: killMock,
        resize: resizeMock,
        subscribe,
        getScrollback: vi.fn().mockResolvedValue({ ok: false }),
        onData: () => () => {},
        onExit: () => () => {},
      },
      store: {
        load: loadMock,
        save: saveMock,
      },
    };
    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <MobileWorkerTerminal
              target={{
                dispatchId: 'node-pi-1',
                ptySessionId: 'pty-pi-untracked',
                agentType: 'pi',
                title: 'Pi Agent',
                cwd: '/tmp/ws-a',
                workspaceId: 'ws-a',
                agentArgs: '--model claude-sonnet-4',
                isCanvasAgentNode: true,
                attachMode: 'attach',
              }}
              onClose={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });

      const restartBtn = document.querySelector<HTMLButtonElement>('.orca-term__status-action');
      expect(restartBtn).toBeTruthy();

      await act(async () => {
        restartBtn!.click();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      expect(spawnMock).toHaveBeenCalledWith(
        'pty-pi-untracked',
        expect.any(Number),
        expect.any(Number),
        '/tmp/ws-a',
        'ws-a',
        {
          PULSE_CANVAS_WORKSPACE_ID: 'ws-a',
          PULSE_CANVAS_NODE_ID: 'node-pi-1',
        },
      );
      expect(saveMock).toHaveBeenCalledTimes(1);
      const savedPayload = saveMock.mock.calls[0]?.[1] as {
        nodes: Array<{ id: string; data: { piSessionKey?: string } }>;
      };
      const persistedKey = savedPayload.nodes[0]?.data?.piSessionKey;
      expect(persistedKey).toMatch(/^[a-z0-9-]+$/i);

      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(writeMock).toHaveBeenCalledWith(
        'pty-pi-untracked',
        expect.stringContaining('--model claude-sonnet-4'),
      );
      expect(writeMock).toHaveBeenCalledWith(
        'pty-pi-untracked',
        expect.stringContaining(persistedKey!),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('shouldSendMobilePtyResize', () => {
  it('enforces the mobile height-only SIGWINCH suppression policy', () => {
    const base = { cols: 45, rows: 37 };
    expect(
      shouldSendMobilePtyResize({
        cols: 45,
        rows: 37,
        lastSent: null,
        isAlternateBuffer: false,
        keyboardOpen: false,
      }),
    ).toBe(true);
    expect(
      shouldSendMobilePtyResize({
        cols: 45,
        rows: 28,
        lastSent: null,
        isAlternateBuffer: false,
        keyboardOpen: true,
      }),
    ).toBe(false);
    // Keyboard shrink / subbar shrink / Safari URL bar 2-row expand -> suppress
    expect(
      shouldSendMobilePtyResize({
        cols: 45,
        rows: 18,
        lastSent: base,
        isAlternateBuffer: false,
        keyboardOpen: true,
      }),
    ).toBe(false);
    expect(
      shouldSendMobilePtyResize({
        cols: 45,
        rows: 39,
        lastSent: base,
        isAlternateBuffer: false,
        keyboardOpen: false,
      }),
    ).toBe(false);
    // Mounted while keyboard open (18 rows), then keyboard closes to 37 rows -> expand once
    expect(
      shouldSendMobilePtyResize({
        cols: 45,
        rows: 37,
        lastSent: { cols: 45, rows: 18 },
        isAlternateBuffer: false,
        keyboardOpen: false,
      }),
    ).toBe(true);
    // Width change -> always send
    expect(
      shouldSendMobilePtyResize({
        cols: 90,
        rows: 18,
        lastSent: base,
        isAlternateBuffer: false,
        keyboardOpen: true,
      }),
    ).toBe(true);
    // Alternate screen buffer -> suppress while keyboard open, send when keyboard closed
    expect(
      shouldSendMobilePtyResize({
        cols: 45,
        rows: 18,
        lastSent: base,
        isAlternateBuffer: true,
        keyboardOpen: true,
      }),
    ).toBe(false);
    expect(
      shouldSendMobilePtyResize({
        cols: 45,
        rows: 30,
        lastSent: base,
        isAlternateBuffer: true,
        keyboardOpen: false,
      }),
    ).toBe(true);
  });
});
