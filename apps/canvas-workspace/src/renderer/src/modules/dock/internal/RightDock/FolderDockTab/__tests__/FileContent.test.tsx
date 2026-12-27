// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileContent } from '../FileContent';
import { I18nProvider } from '../../../../../../i18n';
import { copyTextToClipboard } from '../../../../../../utils/clipboard';
import { loadHighlighter } from '../../../../../../utils/syntaxHighlighter';

vi.mock('../../../../../../utils/clipboard', () => ({ copyTextToClipboard: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
const content = '# Preview\n\n```ts\nconst value = 1;\n```';
const render = (source: boolean) => act(() => root.render(
  <I18nProvider><FileContent path="note.md" content={content} source={source} /></I18nProvider>,
));
const copyButton = () => {
  const button = host.querySelector<HTMLButtonElement>('[data-action="copy-code"]');
  if (!button) throw new Error('Missing rendered copy button');
  return button;
};
// Load first, so the highlighter's one-time re-render cannot reset the copy label.
beforeAll(async () => {
  await loadHighlighter();
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(copyTextToClipboard).mockResolvedValue(undefined);
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe('file Markdown preview public integration', () => {
  it('renders Markdown and copies code through the public preview surface', async () => {
    render(false);
    expect(host.querySelector('.folder-browser__markdown .chat-md h1')?.textContent).toBe('Preview');
    await act(async () => copyButton().click());
    expect(copyTextToClipboard).toHaveBeenCalledWith('const value = 1;\n');
    expect(copyButton().textContent).toBe('Copied');
  });

  it('restores the copy label when clipboard access fails', async () => {
    vi.mocked(copyTextToClipboard).mockRejectedValue(new Error('denied'));
    render(false);
    await act(async () => copyButton().click());
    expect(copyButton().textContent).toBe('Copy');
  });

  it('switches to literal source and back without retaining code-preview markup', () => {
    render(false);
    render(true);
    expect(host.querySelector('.folder-browser__markdown')).toBeNull();
    expect(host.querySelector('.folder-browser__code code')?.textContent).toBe(content);
    render(false);
    expect(host.querySelector('h1')?.textContent).toBe('Preview');
  });

  it('highlights non-Markdown code files through the shared lazy highlighter', () => {
    act(() => root.render(
      <I18nProvider>
        <FileContent path="demo.ts" content="export const answer = 42;" source={false} />
      </I18nProvider>,
    ));
    const codeEl = host.querySelector('.folder-browser__code code.hljs');
    expect(codeEl?.textContent).toBe('export const answer = 42;');
    expect(codeEl?.querySelector('.hljs-keyword')?.textContent).toBe('export');
  });
});
