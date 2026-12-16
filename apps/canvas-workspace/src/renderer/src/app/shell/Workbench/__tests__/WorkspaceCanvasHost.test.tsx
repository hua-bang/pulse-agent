// @vitest-environment happy-dom
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceCanvasHost } from '../WorkspaceCanvasHost';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let mount: HTMLDivElement | null = null;
let dockTarget: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  mount?.remove();
  dockTarget?.remove();
  root = null;
  mount = null;
  dockTarget = null;
  vi.restoreAllMocks();
});

describe('WorkspaceCanvasHost', () => {
  it('moves a live Canvas between main and RightDock portals without unmounting or losing state', () => {
    const onMount = vi.fn();
    const onUnmount = vi.fn();
    let incrementState: (() => void) | undefined;

    const StatefulCanvas = () => {
      const [count, setCount] = useState(0);
      incrementState = () => setCount((c) => c + 1);
      useEffect(() => {
        onMount();
        return () => onUnmount();
      }, []);
      return <div data-testid="stateful-canvas" data-count={count} />;
    };

    const host = document.createElement('div');
    const target = document.createElement('div');
    mount = host;
    dockTarget = target;
    document.body.appendChild(host);
    document.body.appendChild(target);
    root = createRoot(host);

    // 1. Starts inside main Workbench `.canvas-host__main`.
    act(() => root?.render(
      <WorkspaceCanvasHost isActive dockCanvasHost={null}>
        <StatefulCanvas />
      </WorkspaceCanvasHost>,
    ));
    expect(onMount).toHaveBeenCalledTimes(1);
    expect(onUnmount).not.toHaveBeenCalled();
    expect(host.querySelector('.canvas-host__main [data-testid="stateful-canvas"]')).not.toBeNull();
    expect(target.querySelector('[data-testid="stateful-canvas"]')).toBeNull();

    // Mutate internal state (simulates unsaved edits / undo history).
    act(() => incrementState?.());
    expect(host.querySelector('[data-testid="stateful-canvas"]')?.getAttribute('data-count')).toBe('1');

    // 2. Borrowed into RightDock on /chat.
    act(() => root?.render(
      <WorkspaceCanvasHost
        isActive
        dockCanvasHost={{ element: target, visible: true, keyboardActive: true }}
      >
        <StatefulCanvas />
      </WorkspaceCanvasHost>,
    ));
    expect(onMount).toHaveBeenCalledTimes(1);
    expect(onUnmount).not.toHaveBeenCalled();
    expect(host.querySelector('.canvas-host__main [data-testid="stateful-canvas"]')).toBeNull();
    expect(target.querySelector('[data-testid="stateful-canvas"]')?.getAttribute('data-count')).toBe('1');

    // 3. Returned to main Workbench when leaving /chat.
    act(() => root?.render(
      <WorkspaceCanvasHost isActive dockCanvasHost={null}>
        <StatefulCanvas />
      </WorkspaceCanvasHost>,
    ));
    expect(onMount).toHaveBeenCalledTimes(1);
    expect(onUnmount).not.toHaveBeenCalled();
    expect(host.querySelector('.canvas-host__main [data-testid="stateful-canvas"]')).not.toBeNull();
    expect(host.querySelector('.canvas-host__main [data-testid="stateful-canvas"]')?.getAttribute('data-count')).toBe('1');
    expect(target.querySelector('[data-testid="stateful-canvas"]')).toBeNull();
  });
});
