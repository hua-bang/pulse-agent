import { describe, expect, it } from 'vitest';
import {
  getCanvasTransformClassName,
  getCanvasTransformTransition,
  getPaddedCanvasViewport,
  resolveMobileNodeLod,
  resolveSurfaceTransform,
  shouldRenderMobileLiteNode,
} from './CanvasSurface';
import { OVERVIEW_SCALE_THRESHOLD } from '../../../runtime/useCanvas';

/**
 * Guards two zoom/pan-gesture polish fixes on `.canvas-transform`'s CSS
 * transition:
 *  - starting a wheel/pan gesture must immediately cut a fit/focus
 *    animation's transition (else it rubber-bands, re-easing from
 *    wherever the interpolation sat on every subsequent tick);
 *  - a gesture settling (not animating, not moving) must glide
 *    `--canvas-scale` rather than snap it, so scale-compensated content
 *    (terminal glyphs, frame headers) eases into place instead of
 *    popping.
 */
describe('getCanvasTransformTransition', () => {
  it('applies the combined fit transition only while animating and not gesturing', () => {
    expect(getCanvasTransformTransition(true, false)).toBe(
      'transform 0.32s cubic-bezier(0.25, 0.46, 0.45, 0.94), --canvas-scale 0.32s cubic-bezier(0.25, 0.46, 0.45, 0.94)',
    );
  });

  it('cuts the fit transition the instant a gesture starts, even mid fit-animation', () => {
    expect(getCanvasTransformTransition(true, true)).toBeUndefined();
  });

  it('applies no transition while gesturing outside a fit animation', () => {
    expect(getCanvasTransformTransition(false, true)).toBeUndefined();
  });

  it('glides --canvas-scale only once a gesture settles (idle, not animating)', () => {
    expect(getCanvasTransformTransition(false, false)).toBe('--canvas-scale 140ms ease-out');
  });
});

/**
 * Guards the scale-threshold classes that drive CSS-side semantic zoom:
 * `--small` (< 0.6) floats node-header actions; `--overview`
 * (< OVERVIEW_SCALE_THRESHOLD) swaps live inline iframes for placeholders
 * (IframeNodeBody/index.css). The thresholds gate live-embed cost at
 * overview zoom, so they must not drift silently.
 */
describe('getCanvasTransformClassName', () => {
  it('adds only the base class at normal scale while idle', () => {
    expect(getCanvasTransformClassName(false, false, 1)).toBe('canvas-transform');
  });

  it('marks gestures and fit animations as moving', () => {
    expect(getCanvasTransformClassName(true, false, 1)).toContain('canvas-transform--moving');
    expect(getCanvasTransformClassName(false, true, 1)).toContain('canvas-transform--moving');
  });

  it('adds --small below 0.6 without entering overview', () => {
    const cls = getCanvasTransformClassName(false, false, 0.5);
    expect(cls).toContain('canvas-transform--small');
    expect(cls).not.toContain('canvas-transform--overview');
  });

  it('enters overview below the threshold (and keeps --small)', () => {
    const cls = getCanvasTransformClassName(false, false, OVERVIEW_SCALE_THRESHOLD - 0.01);
    expect(cls).toContain('canvas-transform--small');
    expect(cls).toContain('canvas-transform--overview');
  });

  it('stays out of overview exactly at the threshold', () => {
    expect(getCanvasTransformClassName(false, false, OVERVIEW_SCALE_THRESHOLD)).not.toContain(
      'canvas-transform--overview',
    );
  });
});

describe('resolveSurfaceTransform', () => {
  it('passes through the canvas transform when not fullscreen', () => {
    const t = { x: 120, y: -40, scale: 0.7 };
    expect(resolveSurfaceTransform(t, [], null)).toEqual({ transform: t, pinned: false });
  });

  it('pins the surface transform to (-node.x, -node.y, 1) and tracks live node moves', () => {
    const t = { x: 120, y: -40, scale: 0.5 };
    const node = { id: 'n1', x: 320, y: 180 } as never;
    expect(resolveSurfaceTransform(t, [node], 'n1')).toEqual({
      transform: { x: -320, y: -180, scale: 1 },
      pinned: true,
    });
    const moved = { id: 'n1', x: 640, y: -50 } as never;
    expect(resolveSurfaceTransform(t, [moved], 'n1')).toEqual({
      transform: { x: -640, y: 50, scale: 1 },
      pinned: true,
    });
  });
});

describe('mobile H5 overview and viewport culling', () => {
  const baseNode = { type: 'file' as const, x: 100, y: 100, width: 300, height: 240 };

  it('degrades regular nodes to lightweight shells during mobile overview zoom', () => {
    expect(
      shouldRenderMobileLiteNode(baseNode, {
        mobileWeb: true,
        renderMode: 'full',
        isFullscreen: false,
        isSelected: false,
        isDragging: false,
        isResizing: false,
        mobileOverview: true,
        mobileViewportBounds: null,
      }),
    ).toBe(true);
  });

  it('keeps frames, selected nodes, and desktop nodes on the full renderer', () => {
    expect(
      shouldRenderMobileLiteNode(
        { ...baseNode, type: 'frame' },
        {
          mobileWeb: true,
          renderMode: 'full',
          isFullscreen: false,
          isSelected: false,
          isDragging: false,
          isResizing: false,
          mobileOverview: true,
          mobileViewportBounds: null,
        },
      ),
    ).toBe(false);

    expect(
      shouldRenderMobileLiteNode(baseNode, {
        mobileWeb: true,
        renderMode: 'full',
        isFullscreen: false,
        isSelected: true,
        isDragging: false,
        isResizing: false,
        mobileOverview: true,
        mobileViewportBounds: null,
      }),
    ).toBe(false);

    expect(
      shouldRenderMobileLiteNode(baseNode, {
        mobileWeb: false,
        renderMode: 'full',
        isFullscreen: false,
        isSelected: false,
        isDragging: false,
        isResizing: false,
        mobileOverview: true,
        mobileViewportBounds: null,
      }),
    ).toBe(false);
  });

  it('culls far-offscreen regular nodes on mobile when zoomed in', () => {
    const bounds = getPaddedCanvasViewport({ x: 0, y: 0, scale: 1 }, { width: 390, height: 844 });
    expect(bounds).not.toBeNull();
    // Inside viewport -> full node
    expect(
      shouldRenderMobileLiteNode(baseNode, {
        mobileWeb: true,
        renderMode: 'full',
        isFullscreen: false,
        isSelected: false,
        isDragging: false,
        isResizing: false,
        mobileOverview: false,
        mobileViewportBounds: bounds,
      }),
    ).toBe(false);
    // Far offscreen -> lightweight shell
    expect(
      shouldRenderMobileLiteNode(
        { ...baseNode, x: 4000, y: 4000 },
        {
          mobileWeb: true,
          renderMode: 'full',
          isFullscreen: false,
          isSelected: false,
          isDragging: false,
          isResizing: false,
          mobileOverview: false,
          mobileViewportBounds: bounds,
        },
      ),
    ).toBe(true);
  });

  it('resolves semantic mobile LOD tiers (<20% outline, 20-50% summary, >=50% full) with culling and iframe cap', () => {
    const inViewBounds = getPaddedCanvasViewport({ x: 0, y: 0, scale: 0.4 }, { width: 390, height: 844 });
    const common = {
      mobileWeb: true,
      renderMode: 'full' as const,
      isFullscreen: false,
      isSelected: false,
      isDragging: false,
      isResizing: false,
      mobileViewportBounds: inViewBounds,
    };

    // < 20% -> outline
    expect(resolveMobileNodeLod(baseNode, { ...common, settledScale: 0.19 })).toBe('outline');
    // 20%-50% in viewport -> summary
    for (const settledScale of [0.2, 0.35, 0.49]) {
      expect(resolveMobileNodeLod(baseNode, { ...common, settledScale })).toBe('summary');
    }
    // 20%-50% offscreen -> outline (viewport culling preserved)
    expect(resolveMobileNodeLod({ ...baseNode, x: 5000, y: 5000 }, { ...common, settledScale: 0.35 })).toBe('outline');
    // >= 50% in viewport -> full content
    for (const settledScale of [0.5, 1]) {
      expect(resolveMobileNodeLod(baseNode, { ...common, settledScale })).toBe('full');
    }
    // >= 50% exceeding live iframe cap -> summary
    expect(
      resolveMobileNodeLod(
        { ...baseNode, type: 'iframe' },
        { ...common, settledScale: 0.8, exceedsIframeCap: true },
      ),
    ).toBe('summary');
    // Selected node always stays full even at < 20%
    expect(
      resolveMobileNodeLod(baseNode, { ...common, settledScale: 0.15, isSelected: true }),
    ).toBe('full');
    // Desktop/tablet (mobileWeb: false) always stays full
    expect(
      resolveMobileNodeLod(baseNode, { ...common, mobileWeb: false, settledScale: 0.15 }),
    ).toBe('full');
  });
});
