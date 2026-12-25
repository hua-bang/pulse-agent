// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { CanvasNode } from '../../../../shared/canvas';
import { bindMobileCardSearch } from './mobile/readerActions';
import { filterContentNodes, renderCardHtml, renderReaderHtml, renderSimpleMarkdown } from './mobileCardsRender';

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

  it('renders Coding Agent card summary and ANSI-stripped terminal output in Reader instead of No text content', () => {
    const agentNode = {
      id: 'agent-1',
      type: 'agent',
      title: 'Coding Agent',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      data: {
        agentType: 'agy',
        cwd: '/Users/colepol/project/wayzao',
        sessionId: 'pty-agy-1',
        scrollback: '\x1b[32mDone\x1b[0m\nReady for next prompt',
      },
    } as unknown as CanvasNode;

    const cardHtml = renderCardHtml(agentNode, []);
    expect(cardHtml).toContain('Antigravity');
    expect(cardHtml).toContain('wayzao');
    expect(cardHtml).toContain('Ready for next prompt');

    const readerHtml = renderReaderHtml(agentNode, 'WayZao', undefined, 1, undefined, true);
    expect(readerHtml).not.toContain('No text content');
    expect(readerHtml).toContain('Antigravity');
    expect(readerHtml).toContain('Ready for next prompt');
    expect(readerHtml).not.toContain('\x1b[32m');
    expect(readerHtml).toContain('data-h5-action="open-term"');
  });

  it('renders links, blockquotes, and scrollable GFM tables safely in Reader Markdown', () => {
    const html = renderSimpleMarkdown([
      '> Quoted note with [docs](https://example.com)',
      '',
      '| Col A | Col B |',
      '| --- | --- |',
      '| **bold** | <script>alert(1)</script> |',
    ].join('\n'));
    expect(html).toContain('<blockquote class="pulse-h5-quote">');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('<div class="chat-md-table-scroll"><table>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).not.toContain('<script>');
  });
});
