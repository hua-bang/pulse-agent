let lastCanvasGestureAt = 0;

/** Returns true if a canvas pan, pinch, or node drag ended within `windowMs`. */
export function wasRecentCanvasGesture(windowMs = 260): boolean {
  return Date.now() - lastCanvasGestureAt < windowMs;
}

/**
 * Lightweight mobile H5 touch bridge for the desktop-first canvas surface.
 * Translates single-finger pan (with inertial momentum) and two-finger pinch
 * gestures on `.canvas-container` into standard wheel events consumed by the
 * existing canvas camera controller.
 */
export function installMobileTouchBridge(): () => void {
  let lastSingle: { x: number; y: number } | null = null;
  let startSingle: { x: number; y: number } | null = null;
  let isSinglePanning = false;
  let dragTarget: Element | null = null;
  let dragNodeEl: Element | null = null;
  let dragUnlocked = false;
  let dragHoldTimer: number | null = null;
  let isNodeDragging = false;
  let lastPinchDist: number | null = null;
  let lastMoveTime = 0;
  let panVx = 0;
  let panVy = 0;
  let momentumRafId: number | null = null;
  let momentumTarget: Element | null = null;
  let momentumClient = { x: 0, y: 0 };
  const PAN_DEADZONE_PX = 6;
  const NODE_DRAG_HOLD_MS = 320;

  const clearDragHold = () => {
    if (dragHoldTimer !== null) {
      window.clearTimeout(dragHoldTimer);
      dragHoldTimer = null;
    }
    if (dragNodeEl) {
      dragNodeEl.classList.remove('pulse-h5-node-dragging');
      dragNodeEl = null;
    }
    dragUnlocked = false;
  };

  const isInteractiveTarget = (target: EventTarget | null): boolean => {
    if (document.documentElement.dataset.pulseNodeFullscreen === 'true') return true;
    if (!(target instanceof Element)) return false;
    return Boolean(
      target.closest(
        'button, a, input, textarea, select, [contenteditable="true"], .right-dock, .floating-toolbar, .zoom-indicator-group, .workspace-tabs, .pulse-h5-shell, .node-ask-bar, .canvas-connect-handle, .canvas-fullscreen-chip, .canvas-node--fullscreen, .xterm, .terminal-xterm-container, .agent-xterm-container, .scrollbar',
      ),
    );
  };

  /** Match canvas node drag/resize handles whose React handlers listen to mouse events. */
  const findNodeDragHandle = (target: EventTarget | null): Element | null => {
    if (!(target instanceof Element)) return null;
    if (target.closest('.canvas-node--mobile-lite'))
      return target.closest('.canvas-node-mobile-lite__title');
    return target.closest(
      '.node-header, .resize-handle, .canvas-node--image, .canvas-node--shape, .text-node-body:not(.text-node-body--editing)',
    );
  };

  /** Let single-finger scroll work inside cards that actually have vertical overflow. */
  const isScrollableNodeBody = (target: EventTarget | null): boolean => {
    if (!(target instanceof Element)) return false;
    let el: Element | null = target;
    while (el && !el.classList.contains('canvas-container')) {
      if (el.scrollHeight > el.clientHeight + 4) {
        const style = window.getComputedStyle(el);
        if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
          return true;
        }
      }
      el = el.parentElement;
    }
    return false;
  };

  const findCanvasSurface = (target: EventTarget | null): Element | null => {
    if (!(target instanceof Element)) return null;
    return target.closest('.canvas-container, .canvas-root');
  };

  const dispatchMouse = (
    target: EventTarget,
    type: 'mousedown' | 'mousemove' | 'mouseup',
    x: number,
    y: number,
  ) => {
    target.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        button: 0,
        buttons: type === 'mouseup' ? 0 : 1,
        clientX: x,
        clientY: y,
      }),
    );
  };

  const endNodeDrag = (x: number, y: number) => {
    if (isNodeDragging) {
      dispatchMouse(window, 'mouseup', x, y);
    }
    clearDragHold();
    isNodeDragging = false;
    dragTarget = null;
  };

  const resetSingleTouch = () => {
    if (isNodeDragging && lastSingle) {
      endNodeDrag(lastSingle.x, lastSingle.y);
    } else {
      clearDragHold();
      isNodeDragging = false;
      dragTarget = null;
    }
    lastSingle = null;
    startSingle = null;
    isSinglePanning = false;
  };

  const pinchDistance = (touches: TouchList): number => {
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return Math.hypot(dx, dy);
  };

  let pendingPanX = 0;
  let pendingPanY = 0;
  let pendingPanClient = { x: 0, y: 0 };
  let pendingPanTarget: Element | null = null;
  let panRafId: number | null = null;

  let pendingPinchDelta = 0;
  let pendingPinchTarget: Element | null = null;
  let pendingPinchMid = { x: 0, y: 0 };
  let pinchRafId: number | null = null;
  let pinchClearTimer: number | null = null;

  const isCanvasTabInactive = (): boolean => {
    const tab = document.documentElement.dataset.pulseH5Tab;
    return Boolean(tab && tab !== 'canvas');
  };

  const stopMomentum = () => {
    if (momentumRafId !== null) {
      window.cancelAnimationFrame(momentumRafId);
      momentumRafId = null;
    }
    momentumTarget = null;
  };

  const startMomentum = (target: Element, client: { x: number; y: number }) => {
    stopMomentum();
    const speed = Math.hypot(panVx, panVy);
    if (speed < 0.25) return;
    let vx = Math.max(-3.5, Math.min(3.5, panVx));
    let vy = Math.max(-3.5, Math.min(3.5, panVy));
    momentumTarget = target;
    momentumClient = { ...client };
    let lastTs = performance.now();

    const step = (now: number) => {
      momentumRafId = null;
      if (!momentumTarget || isCanvasTabInactive()) {
        momentumTarget = null;
        return;
      }
      const dt = Math.min(32, Math.max(8, now - lastTs));
      lastTs = now;
      const decay = 0.92 ** (dt / 16);
      vx *= decay;
      vy *= decay;
      const dx = vx * dt;
      const dy = vy * dt;
      if (Math.hypot(dx, dy) < 0.6) {
        momentumTarget = null;
        return;
      }
      momentumTarget.dispatchEvent(
        new WheelEvent('wheel', {
          deltaX: dx,
          deltaY: dy,
          clientX: momentumClient.x,
          clientY: momentumClient.y,
          bubbles: true,
          cancelable: true,
        }),
      );
      momentumRafId = window.requestAnimationFrame(step);
    };
    momentumRafId = window.requestAnimationFrame(step);
  };

  const clearPendingPan = () => {
    if (panRafId !== null) {
      window.cancelAnimationFrame(panRafId);
      panRafId = null;
    }
    pendingPanX = 0;
    pendingPanY = 0;
    pendingPanTarget = null;
  };

  const flushPan = () => {
    panRafId = null;
    const target = pendingPanTarget;
    const dx = pendingPanX;
    const dy = pendingPanY;
    const { x, y } = pendingPanClient;
    pendingPanX = 0;
    pendingPanY = 0;
    if (!target || (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5)) return;
    target.dispatchEvent(
      new WheelEvent('wheel', {
        deltaX: dx,
        deltaY: dy,
        clientX: x,
        clientY: y,
        bubbles: true,
        cancelable: true,
      }),
    );
  };

  const setPinching = (active: boolean) => {
    if (pinchClearTimer !== null) {
      window.clearTimeout(pinchClearTimer);
      pinchClearTimer = null;
    }
    if (active) {
      document.documentElement.dataset.pulsePinching = 'true';
    } else {
      pinchClearTimer = window.setTimeout(() => {
        pinchClearTimer = null;
        delete document.documentElement.dataset.pulsePinching;
      }, 160);
    }
  };

  const onTouchStart = (event: TouchEvent) => {
    stopMomentum();
    panVx = 0;
    panVy = 0;
    if (
      isCanvasTabInactive() ||
      isInteractiveTarget(event.target) ||
      !findCanvasSurface(event.target)
    ) {
      resetSingleTouch();
      clearPendingPan();
      lastPinchDist = null;
      return;
    }
    if (event.touches.length === 1) {
      const handle = findNodeDragHandle(event.target);
      if (!handle && isScrollableNodeBody(event.target)) {
        resetSingleTouch();
        clearPendingPan();
        lastPinchDist = null;
        return;
      }
      const pt = { x: event.touches[0].clientX, y: event.touches[0].clientY };
      lastSingle = pt;
      startSingle = pt;
      lastMoveTime = performance.now();
      isSinglePanning = false;
      clearDragHold();
      dragTarget = handle ? (event.target as Element) : null;
      isNodeDragging = false;
      lastPinchDist = null;
      if (handle && dragTarget) {
        const isResize = handle.classList.contains('resize-handle');
        if (isResize) {
          dragUnlocked = true;
        } else {
          const targetEl = dragTarget;
          dragHoldTimer = window.setTimeout(() => {
            dragHoldTimer = null;
            if (dragTarget !== targetEl || isSinglePanning) return;
            dragUnlocked = true;
            dragNodeEl = targetEl.closest('[data-node-id], .canvas-node');
            dragNodeEl?.classList.add('pulse-h5-node-dragging');
            try {
              navigator.vibrate?.(12);
            } catch {
              /* ignore */
            }
          }, NODE_DRAG_HOLD_MS);
        }
      }
    } else if (event.touches.length === 2) {
      event.preventDefault();
      resetSingleTouch();
      clearPendingPan();
      lastPinchDist = pinchDistance(event.touches);
      setPinching(true);
    }
  };

  const flushPinch = () => {
    pinchRafId = null;
    if (!pendingPinchTarget || Math.abs(pendingPinchDelta) < 0.5) {
      pendingPinchDelta = 0;
      return;
    }
    const clamped = Math.max(-42, Math.min(42, pendingPinchDelta));
    const target = pendingPinchTarget;
    const { x, y } = pendingPinchMid;
    pendingPinchDelta = 0;
    target.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: clamped,
        ctrlKey: true,
        clientX: x,
        clientY: y,
        bubbles: true,
        cancelable: true,
      }),
    );
  };

  const onTouchMove = (event: TouchEvent) => {
    if (isCanvasTabInactive()) return;
    const surface = findCanvasSurface(event.target);
    if (!surface || isInteractiveTarget(event.target)) return;

    if (event.touches.length === 1 && lastSingle && startSingle) {
      const curX = event.touches[0].clientX;
      const curY = event.touches[0].clientY;

      // Node drag mode: only active after long-press unlock (or on resize handles).
      // Moving before the hold timer fires cancels node drag and pans the canvas instead.
      if (dragTarget) {
        const dist = Math.hypot(curX - startSingle.x, curY - startSingle.y);
        if (!dragUnlocked) {
          if (dist < PAN_DEADZONE_PX) return;
          clearDragHold();
          dragTarget = null;
        } else {
          if (!isNodeDragging) {
            if (dist < PAN_DEADZONE_PX) return;
            isNodeDragging = true;
            dispatchMouse(dragTarget, 'mousedown', startSingle.x, startSingle.y);
          }
          event.preventDefault();
          lastSingle = { x: curX, y: curY };
          dispatchMouse(window, 'mousemove', curX, curY);
          return;
        }
      }

      if (!isSinglePanning) {
        if (Math.hypot(curX - startSingle.x, curY - startSingle.y) < PAN_DEADZONE_PX) {
          return;
        }
        isSinglePanning = true;
      }
      const dx = lastSingle.x - curX;
      const dy = lastSingle.y - curY;
      const now = performance.now();
      const dt = Math.max(4, now - lastMoveTime);
      lastMoveTime = now;
      lastSingle = { x: curX, y: curY };
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        event.preventDefault();
        panVx = panVx * 0.45 + (dx / dt) * 0.55;
        panVy = panVy * 0.45 + (dy / dt) * 0.55;
        pendingPanX += dx;
        pendingPanY += dy;
        pendingPanClient = { x: curX, y: curY };
        pendingPanTarget = surface;
        if (panRafId === null) {
          panRafId = window.requestAnimationFrame(flushPan);
        }
      }
      return;
    }

    if (event.touches.length === 2 && lastPinchDist !== null) {
      event.preventDefault();
      setPinching(true);
      const dist = pinchDistance(event.touches);
      const delta = (lastPinchDist - dist) * 1.1;
      lastPinchDist = dist;
      if (Math.abs(delta) > 0.5) {
        pendingPinchDelta += delta;
        pendingPinchTarget = surface;
        pendingPinchMid = {
          x: (event.touches[0].clientX + event.touches[1].clientX) / 2,
          y: (event.touches[0].clientY + event.touches[1].clientY) / 2,
        };
        if (pinchRafId === null) {
          pinchRafId = window.requestAnimationFrame(flushPinch);
        }
      }
    }
  };

  const clearPendingPinch = () => {
    if (pinchRafId !== null) {
      window.cancelAnimationFrame(pinchRafId);
      pinchRafId = null;
    }
    pendingPinchDelta = 0;
    pendingPinchTarget = null;
  };

  const onTouchEnd = (event: TouchEvent) => {
    if (dragUnlocked && dragNodeEl) lastCanvasGestureAt = Date.now();
    if (event.touches.length < 2) {
      if (lastPinchDist !== null) lastCanvasGestureAt = Date.now();
      clearPendingPinch();
      if (document.documentElement.dataset.pulsePinching === 'true') {
        setPinching(false);
      }
    }
    if (event.touches.length === 1) {
      if (isSinglePanning || isNodeDragging) lastCanvasGestureAt = Date.now();
      resetSingleTouch();
      flushPan();
      clearPendingPan();
      const pt = { x: event.touches[0].clientX, y: event.touches[0].clientY };
      lastSingle = pt;
      startSingle = pt;
      lastMoveTime = performance.now();
      lastPinchDist = null;
    } else if (event.touches.length === 0) {
      const changed = event.changedTouches[0];
      const wasPanning = isSinglePanning;
      const panTarget = pendingPanTarget ?? findCanvasSurface(event.target);
      const clientPt = {
        x: changed?.clientX ?? lastSingle?.x ?? 0,
        y: changed?.clientY ?? lastSingle?.y ?? 0,
      };
      if (isNodeDragging) {
        lastCanvasGestureAt = Date.now();
        endNodeDrag(clientPt.x, clientPt.y);
      } else if (wasPanning) {
        lastCanvasGestureAt = Date.now();
      }
      resetSingleTouch();
      flushPan();
      clearPendingPan();
      lastPinchDist = null;
      if (wasPanning && panTarget && performance.now() - lastMoveTime < 90) {
        startMomentum(panTarget, clientPt);
      }
      panVx = 0;
      panVy = 0;
    }
  };

  // Prevent iOS Safari native pinch-zoom gesture from racing with our CSS canvas scale().
  const preventSafariGesture = (event: Event) => {
    if (!isCanvasTabInactive() && findCanvasSurface(event.target)) {
      event.preventDefault();
    }
  };

  window.addEventListener('touchstart', onTouchStart, { passive: false });
  window.addEventListener('touchmove', onTouchMove, { passive: false });
  window.addEventListener('touchend', onTouchEnd, { passive: true });
  window.addEventListener('touchcancel', onTouchEnd, { passive: true });
  window.addEventListener('gesturestart', preventSafariGesture, { passive: false });
  window.addEventListener('gesturechange', preventSafariGesture, { passive: false });
  window.addEventListener('gestureend', preventSafariGesture, { passive: false });

  return () => {
    stopMomentum();
    resetSingleTouch();
    clearPendingPan();
    clearPendingPinch();
    if (pinchClearTimer !== null) window.clearTimeout(pinchClearTimer);
    delete document.documentElement.dataset.pulsePinching;
    window.removeEventListener('touchstart', onTouchStart);
    window.removeEventListener('touchmove', onTouchMove);
    window.removeEventListener('touchend', onTouchEnd);
    window.removeEventListener('touchcancel', onTouchEnd);
    window.removeEventListener('gesturestart', preventSafariGesture);
    window.removeEventListener('gesturechange', preventSafariGesture);
    window.removeEventListener('gestureend', preventSafariGesture);
  };
}
