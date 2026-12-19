// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { CanvasNode } from '../../../../shared/canvas';
import { bindMobileCardSearch } from './mobile/readerActions';
import { filterContentNodes, renderCardHtml } from './mobileCardsRender';

function card(id: string, updatedAt?: number): CanvasNode {
  return {
    id,
    updatedAt,
    type: 'text',
    title: id,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    data: { content: 'note', textColor: '', backgroundColor: '' },
  };
}

describe('mobile cards', () => {
  it('shows recent cards first without moving canvas nodes or reordering ties and legacy cards', () => {
    const nodes = [card('a'), card('b', 1), card('c', 3), card('d'), card('e', 3)];
    const recent = filterContentNodes(nodes, [], { kind: 'all' }, ' ');
    expect(recent.map(node => node.id)).toEqual(['c', 'e', 'b', 'a', 'd']);
    expect(nodes.map(node => node.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(filterContentNodes(nodes, [], { kind: 'type', type: 'text' }, '')).toEqual(nodes);
    expect(filterContentNodes(nodes, [], { kind: 'all' }, 'NOTE')).toEqual(nodes);
  });

  it('keeps one clickable result for Enter and preserves the parent scroll position', () => {
    const nodes = [card('older', 1), card('recent', 2)];
    const input = document.createElement('input');
    const scroll = document.createElement('div');
    const grid = document.createElement('div');
    scroll.append(grid);
    const render = () => {
      const results = filterContentNodes(nodes, [], { kind: 'all' }, input.value);
      grid.innerHTML = results.map(node => renderCardHtml(node, [])).join('');
    };
    bindMobileCardSearch(input, grid, render);
    render();
    expect(grid.querySelectorAll('[data-h5-node]')).toHaveLength(2);
    expect(grid.firstElementChild?.getAttribute('data-h5-node')).toBe('recent');
    scroll.scrollTop = 80;
    render();
    expect(scroll.scrollTop).toBe(80);
    const open = vi.fn();
    grid.addEventListener('click', open);
    input.value = 'recent';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(grid.querySelectorAll('[data-h5-node]')).toHaveLength(1);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
