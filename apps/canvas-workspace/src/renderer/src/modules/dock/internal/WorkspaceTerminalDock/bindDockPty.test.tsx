// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const disposeTermMock = vi.fn();

vi.mock('@xterm/xterm', () => ({
  Terminal: class MockDockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = { fontSize: 13 };
    loadAddon() {}
    open() {}
    focus() {}
    write() {}
    writeln() {}
    attachCustomKeyEventHandler() {}
    onData() {
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }
    dispose() {
      disposeTermMock();
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class MockDockFitAddon {
    fit() {}
    proposeDimensions() {
      return { cols: 80, rows: 24 };
    }
  },
}));

import { I18nProvider } from '../../../../i18n';
import { bindDockPty, createDockGeometryTracker } from './bindDockPty';
import { WorkspaceTerminalDock } from './index';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('WorkspaceTerminalDock visibility & geometry lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).canvasWorkspace;
  });

  it('keeps the PTY session and xterm instance alive when open toggles false, tearing down only on unmount', async () => {
    const killMock = vi.fn();
    const spawnMock = vi.fn(async () => ({ ok: true, leaseId: 'lease-dock-1' }));
    (window as unknown as Record<string, unknown>).canvasWorkspace = {
      pty: {
        spawn: spawnMock,
        write: vi.fn(),
        resize: vi.fn(),
        kill: killMock,
        getCwd: vi.fn(async () => ({ ok: true, cwd: '/repo' })),
        onData: () => () => {},
        onExit: () => () => {},
      },
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkspaceTerminalDock
            workspaceId="ws-dock-vis"
            nodes={[]}
            open={true}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(killMock).not.toHaveBeenCalled();
    expect(disposeTermMock).not.toHaveBeenCalled();

    // Hide dock (open -> false): session MUST remain alive!
    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkspaceTerminalDock
            workspaceId="ws-dock-vis"
            nodes={[]}
            open={false}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(killMock).not.toHaveBeenCalled();
    expect(disposeTermMock).not.toHaveBeenCalled();

    // Re-open dock (open -> true): reuses existing terminal without re-spawning
    await act(async () => {
      root.render(
        <I18nProvider>
          <WorkspaceTerminalDock
            workspaceId="ws-dock-vis"
            nodes={[]}
            open={true}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(killMock).not.toHaveBeenCalled();

    // Unmount component: now teardown runs
    act(() => root.unmount());
    host.remove();
    expect(killMock).toHaveBeenCalledTimes(1);
    expect(disposeTermMock).toHaveBeenCalledTimes(1);
  });

  it('adopts passive 1:1 remote worker geometry and enforces >=24 row floor on active reclaim', () => {
    const resizePty = vi.fn();
    let remoteCb: ((size: { cols: number; rows: number }) => void) | undefined;
    const api = {
      resize: resizePty,
      onRemoteResize: (_id: string, cb: (size: { cols: number; rows: number }) => void) => {
        remoteCb = cb;
        return () => {};
      },
    } as unknown as NonNullable<Window['canvasWorkspace']>['pty'];

    const term = {
      cols: 58,
      rows: 16,
      resize(cols: number, rows: number) {
        this.cols = cols;
        this.rows = rows;
      },
    };

    const tracker = createDockGeometryTracker(api, 'worker:w-1', term, {
      external: true,
      passiveInitially: true,
      refitToContainer: () => {
        term.cols = 58;
        term.rows = 16;
      },
    });

    // Passive attach adopts 120x32 1:1 and resists local shrink-fits
    remoteCb?.({ cols: 120, rows: 32 });
    expect(term.cols).toBe(120);
    expect(term.rows).toBe(32);
    tracker.handleLocalResize(58, 16);
    expect(term.cols).toBe(120);
    expect(term.rows).toBe(32);
    expect(resizePty).not.toHaveBeenCalled();

    // User input reclaims local width with >=24 row TUI floor
    tracker.reclaimOnInput();
    expect(term.cols).toBe(58);
    expect(term.rows).toBe(24);
    expect(resizePty).toHaveBeenCalledWith('worker:w-1', 58, 24);
    tracker.dispose();
  });

  it('normalizes LF to CRLF on scrollback replay and skips stale replay if live data arrived first', async () => {
    let resolveScrollback!: (value: { ok: boolean; text: string }) => void;
    let onDataCb: ((data: string) => void) | undefined;
    const replay = vi.fn();
    const api = {
      getScrollback: () =>
        new Promise<{ ok: boolean; text: string }>((resolve) => {
          resolveScrollback = resolve;
        }),
      onData: (_id: string, cb: (data: string) => void) => {
        onDataCb = cb;
        return () => {};
      },
      onExit: () => () => {},
      kill: vi.fn(),
    } as unknown as NonNullable<Window['canvasWorkspace']>['pty'];

    // Case 1: scrollback resolves before live data -> LF normalized to CRLF
    const detach1 = bindDockPty(api, 'worker:w-1', true, { reused: true }, vi.fn(), vi.fn(), replay);
    resolveScrollback({ ok: true, text: 'line1\nline2\r\nline3' });
    await Promise.resolve();
    expect(replay).toHaveBeenCalledWith('line1\r\nline2\r\nline3');
    detach1();

    // Case 2: live data arrives before scrollback resolves -> stale replay skipped
    replay.mockClear();
    const detach2 = bindDockPty(api, 'worker:w-2', true, { reused: true }, vi.fn(), vi.fn(), replay);
    onDataCb?.('\x1b[2Jlive frame');
    resolveScrollback({ ok: true, text: 'stale\noutput' });
    await Promise.resolve();
    expect(replay).not.toHaveBeenCalled();
    detach2();
  });
});
