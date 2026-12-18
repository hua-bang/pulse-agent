// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadHighlighter } from '../../../../utils/syntaxHighlighter';
import { renderMarkdown } from './markdown';
import { setWebFileUrlResolver, toFileUrl } from '../../../../utils/fileUrl';

// This block runs first, while the highlighter is still unloaded.
describe('chat Markdown before the highlighter loads', () => {
  it('shows plain code, then highlights it once the highlighter loads', async () => {
    const source = '```typescript\nconst early = 1;\n```';
    const plain = renderMarkdown(source);

    expect(plain).toContain('data-lang="typescript"');
    expect(plain).toContain('const early = 1;');
    expect(plain).not.toContain('hljs-keyword');

    await loadHighlighter();

    expect(renderMarkdown(source)).toContain('hljs-keyword');
  });
});

describe('chat Markdown syntax highlighting', () => {
  beforeAll(async () => {
    await loadHighlighter();
  });

  it('highlights a supported TypeScript fence', () => {
    const html = renderMarkdown('```typescript\nconst answer: number = 42;\n```');

    expect(html).toContain('data-lang="typescript"');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('hljs-built_in');
  });

  it('preserves highlighting for languages from the full common set', () => {
    const html = renderMarkdown('```ruby\nclass Greeter\nend\n```');

    expect(html).toContain('data-lang="ruby"');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('hljs-title');
  });

  it('renders an unsupported language safely through auto-detection', () => {
    const html = renderMarkdown('```brainfuck\n++>---<\n```');

    expect(html).toContain('data-lang="brainfuck"');
    expect(html).toContain('&gt;');
    expect(html).toContain('&lt;');
    expect(html).not.toContain('++>---<');
  });
});

describe('chat Markdown links', () => {
  it('preserves VS Code protocol links for editor handoff', () => {
    const html = renderMarkdown('[open file](vscode://file/root/project/src/App.tsx:12:3)');

    expect(html).toContain('href="vscode://file/root/project/src/App.tsx:12:3"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('preserves VS Code Insiders protocol links for editor handoff', () => {
    const html = renderMarkdown('[open file](vscode-insiders://file/root/project/src/App.tsx:12:3)');

    expect(html).toContain('href="vscode-insiders://file/root/project/src/App.tsx:12:3"');
  });
});

describe('Markdown preview soft line breaks', () => {
  it('preserves the existing chat line-break default', () => {
    expect(renderMarkdown('first\nsecond')).toBe('<p>first<br>\nsecond</p>\n');
  });

  it('allows note previews to keep soft breaks without changing explicit hard breaks', () => {
    expect(renderMarkdown('first\nsecond', { softBreaks: false })).toBe('<p>first\nsecond</p>\n');
    expect(renderMarkdown('first  \nsecond', { softBreaks: false })).toBe('<p>first<br>\nsecond</p>\n');
  });

  it('keeps both render modes isolated in the settled-content cache', () => {
    const content = 'same note\ndifferent preview mode';
    const soft = renderMarkdown(content, { softBreaks: false });
    const chat = renderMarkdown(content);
    expect(soft).not.toContain('<br>');
    expect(chat).toContain('<br>');
    expect(renderMarkdown(content, { softBreaks: false })).toBe(soft);
    expect(renderMarkdown(content, { softBreaks: true })).toBe(chat);
  });

  it('uses the same mode when streaming bypasses the settled cache', () => {
    expect(renderMarkdown('first\nsecond', { softBreaks: false, streaming: true }))
      .toBe('<p>first\nsecond</p>\n');
    expect(renderMarkdown('first\nsecond', { streaming: true }))
      .toContain('<br>');
  });
});

describe('note Markdown variant', () => {
  const content = '```ts\nconst x = 1;\n```\n\n| A | B |\n|---|---|\n| one | two |';

  it('emits the note editor block structure instead of chat chrome', () => {
    const html = renderMarkdown(content, { variant: 'note' });
    const host = document.createElement('div');
    host.innerHTML = html;

    const block = host.querySelector('.note-code-block')!;
    expect(block.hasAttribute('data-code-block')).toBe(true);
    expect(block.querySelector(':scope > pre > code.hljs')?.textContent).toBe('const x = 1;\n');
    expect(block.querySelector(':scope > button[data-action="copy-code"]')).not.toBeNull();
    expect(host.querySelector(':scope > table.note-table td')?.textContent).toBe('one');
    expect(html).not.toMatch(/chat-code-block|chat-md-table-scroll/);
  });

  it('keeps chat and note markup isolated in the settled-content cache', () => {
    const note = renderMarkdown(content, { variant: 'note' });
    const chat = renderMarkdown(content);
    expect(chat).toContain('chat-code-block-header');
    expect(chat).toContain('chat-md-table-scroll');
    expect(renderMarkdown(content, { variant: 'note' })).toBe(note);
    expect(renderMarkdown(content, { variant: 'chat' })).toBe(chat);
  });
});

describe('chat Markdown workspace images', () => {
  afterEach(() => setWebFileUrlResolver(null));

  const imageSrc = (html: string) => {
    const container = document.createElement('div');
    container.innerHTML = html;
    return container.querySelector('img')?.getAttribute('src');
  };

  it('serves desktop paths through the host file scheme', () => {
    expect(imageSrc(renderMarkdown('![截图](/Users/test/assets/screenshot.png)')))
      .toBe('pulse-canvas://local/Users/test/assets/screenshot.png');
  });

  it('resolves local and remote images through the authenticated Web file endpoint', () => {
    setWebFileUrlResolver(path => `https://host.test/v1/files?${new URLSearchParams({ uri: path, raw: '1', token: 'test-token' })}`);
    for (const path of ['/Users/test/assets/a.png', 'pulse-remote:///ws-test/assets/a.png', 'assets/a.png']) {
      const src = imageSrc(renderMarkdown(`![截图](${path})`))!;
      const url = new URL(src);
      expect(url.origin + url.pathname).toBe('https://host.test/v1/files');
      expect(url.searchParams.get('uri')).toBe(path);
      expect(url.searchParams.get('token')).toBe('test-token');
    }
  });

  it.each(['/Users/test/My Shot.png', '/Users/test/截图.png', '/Users/test/100% ready.png'])(
    'decodes Markdown URL escaping once for %s', (path) => {
      const source = `![image](<${path}>)`;
      expect(imageSrc(renderMarkdown(source))).toBe(toFileUrl(path));
      setWebFileUrlResolver(value => `https://host.test/v1/files?${new URLSearchParams({ uri: value })}`);
      expect(new URL(imageSrc(renderMarkdown(source))!).searchParams.get('uri')).toBe(path);
    },
  );

  it('preserves already encoded desktop file URLs', () => {
    const url = 'pulse-canvas://local/Users/test/My%20Shot.png';
    expect(imageSrc(renderMarkdown(`![image](${url})`))).toBe(url);
  });

  it('does not cache a resolved URL across host or workspace changes', () => {
    const source = '![截图](assets/changing-host.png)';
    setWebFileUrlResolver(() => 'https://first.test/v1/files?token=old');
    expect(imageSrc(renderMarkdown(source))).toContain('https://first.test/');
    setWebFileUrlResolver(() => 'https://second.test/v1/files?token=new');
    expect(imageSrc(renderMarkdown(source))).toBe('https://second.test/v1/files?token=new');
    setWebFileUrlResolver(null);
    expect(imageSrc(renderMarkdown(source))).toBe('pulse-canvas://local/assets/changing-host.png');
  });

  it('preserves public image URLs and rejects unsafe image schemes', () => {
    setWebFileUrlResolver(() => 'https://should-not-be-used.test');
    for (const url of ['https://example.com/a.png', '//example.com/a.png', 'data:image/png;base64,aGVsbG8=']) {
      expect(imageSrc(renderMarkdown(`![image](${url})`))).toBe(url);
    }
    expect(renderMarkdown('![image](javascript:alert%281%29)')).not.toContain('<img');
  });
});

describe('chat Markdown local file links', () => {
  it('renders explicit local file:/// links as clickable anchors', () => {
    const html = renderMarkdown(
      '[筛选菜单实测截图](file:///Users/bytedance/Code/folio-table/output/playwright/controls/17-toolbar-filter-popover.png)',
    );
    const container = document.createElement('div');
    container.innerHTML = html;
    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    expect(anchor?.textContent).toBe('筛选菜单实测截图');
    expect(anchor?.getAttribute('href')).toBe(
      'file:///Users/bytedance/Code/folio-table/output/playwright/controls/17-toolbar-filter-popover.png',
    );
  });

  it('still rejects unsafe protocols and remote file:// host URLs', () => {
    for (const bad of [
      '[xss](javascript:alert(1))',
      '[smb](file://evil.example/share/secret.txt)',
    ]) {
      const container = document.createElement('div');
      container.innerHTML = renderMarkdown(bad);
      expect(container.querySelector('a')).toBeNull();
    }
  });
});
