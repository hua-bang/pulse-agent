import { describe, expect, it } from 'vitest';
import { disambiguateDockTabLabels, getDockTabSwitcherItems } from '../tabs/dock-tab-items';
import { DockStore } from '../state/dock-store';
import type { DockPreviewTab } from '../state/dock-types';

describe('getDockTabSwitcherItems', () => {
  it('keeps terminal tabs in the switcher even when the chat tab is unavailable', () => {
    const store = new DockStore();
    store.setActiveWorkspace('ws-a');
    store.openTerminal();
    store.openLink('https://example.com/');

    const items = getDockTabSwitcherItems(store.getSnapshot(), {
      chatTabEnabled: false,
      chatTitle: 'Pulse AI',
      terminalTitle: 'Terminal',
    });

    expect(items.map((item) => item.kind)).toEqual(['terminal', 'link']);
  });

  it('preserves the exact icon metadata used by the tab strip', () => {
    const store = new DockStore();
    store.setActiveWorkspace('ws-a');
    store.openTerminal();
    const terminalId = store.getSnapshot().terminalTabs[0]!.id;
    store.setTerminalAgentType(terminalId, 'codex');
    store.openArtifact('ws-a', 'artifact-a');
    store.openLink('https://example.com/');
    const linkId = store.getSnapshot().tabs.find((tab) => tab.kind === 'link')!.id;
    store.setFavicon(linkId, 'https://example.com/favicon.ico');

    const items = getDockTabSwitcherItems(store.getSnapshot(), {
      chatTabEnabled: true,
      chatTitle: 'Pulse AI',
      terminalTitle: 'Terminal',
    });

    expect(items.find((item) => item.id === terminalId)).toMatchObject({
      kind: 'terminal',
      agentType: 'codex',
    });
    expect(items.find((item) => item.id === linkId)).toMatchObject({
      kind: 'link',
      faviconUrl: 'https://example.com/favicon.ico',
    });
    expect(items.some((item) => item.kind === 'artifact')).toBe(true);
  });
});

describe('disambiguateDockTabLabels', () => {
  const linkTab = (id: string, title: string, url: string): DockPreviewTab => ({
    id,
    kind: 'link',
    title,
    url,
  });

  it('leaves unique tab titles untouched', () => {
    const tabs = [
      linkTab('a', 'Dorado Console', 'https://dorado.example.com/a'),
      linkTab('b', '商品营销看板', 'https://bi.example.com/b'),
    ];
    const labels = disambiguateDockTabLabels(tabs);
    expect(labels.get('a')).toBe('Dorado Console');
    expect(labels.get('b')).toBe('商品营销看板');
  });

  it('differentiates identical titles using URL hints or numeric fallbacks', () => {
    const tabs = [
      linkTab('t1', '任务运行详情', 'https://dorado.example.com/tasks?history_id=3206289'),
      linkTab('t2', '任务运行详情', 'https://dorado.example.com/tasks?history_id=3206290'),
      linkTab('d1', '日志页', 'https://dorado.example.com/logs'),
      linkTab('d2', '日志页', 'https://dorado.example.com/logs'),
    ];
    const labels = disambiguateDockTabLabels(tabs);
    expect(labels.get('t1')).toBe('任务运行详情 · 3206289');
    expect(labels.get('t2')).toBe('任务运行详情 · 3206290');
    expect(labels.get('d1')).toBe('日志页 · 1');
    expect(labels.get('d2')).toBe('日志页 · 2');
  });

  it('compacts shared long prefixes so narrow tabs expose the distinguishing tail', () => {
    const tabs = [
      linkTab('p1', '任务运行日志 - 3206289', 'https://dorado.example.com/1'),
      linkTab('p2', '任务运行日志 - 3206290', 'https://dorado.example.com/2'),
    ];
    const labels = disambiguateDockTabLabels(tabs);
    expect(labels.get('p1')).toBe('任务…3206289');
    expect(labels.get('p2')).toBe('任务…3206290');
  });
});
