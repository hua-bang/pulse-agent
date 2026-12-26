export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatInlineMarkdown(escaped: string): string {
  const codeSpans: string[] = [];
  const withPlaceholders = escaped.replace(/`([^`]+)`/g, (_m, code: string) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code class="pulse-h5-inline-code">${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  const formatted = withPlaceholders
    .replace(
      /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g,
      '<img class="pulse-h5-reader-img" src="$2" alt="$1" loading="lazy" />',
    )
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
    )
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
  return formatted.replace(/\u0000CODE(\d+)\u0000/g, (_m, i: string) => codeSpans[Number(i)] ?? '');
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

export function renderSimpleMarkdown(md: string): string {
  const lines = escapeHtml(md).split('\n');
  let html = '';
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('```')) {
      html += inCode ? '</code></pre>' : '<pre class="pulse-h5-code"><code>';
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      html += `${line}\n`;
      continue;
    }
    const nextLine = lines[i + 1] ?? '';
    if (line.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(nextLine)) {
      const headers = splitTableRow(line);
      html += '<div class="chat-md-table-scroll"><table><thead><tr>';
      html += headers.map((h) => `<th>${formatInlineMarkdown(h)}</th>`).join('');
      html += '</tr></thead><tbody>';
      i += 1;
      while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim() !== '') {
        i += 1;
        const cells = splitTableRow(lines[i]);
        html += `<tr>${cells.map((c) => `<td>${formatInlineMarkdown(c)}</td>`).join('')}</tr>`;
      }
      html += '</tbody></table></div>';
      continue;
    }
    const inline = formatInlineMarkdown(line);
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) html += '<hr class="pulse-h5-hr" />';
    else if (inline.startsWith('### ')) html += `<h4>${inline.slice(4)}</h4>`;
    else if (inline.startsWith('## ')) html += `<h3>${inline.slice(3)}</h3>`;
    else if (inline.startsWith('# ')) html += `<h2>${inline.slice(2)}</h2>`;
    else if (inline.startsWith('&gt; ')) html += `<blockquote class="pulse-h5-quote">${inline.slice(5)}</blockquote>`;
    else if (/^\s*[-*]\s+/.test(inline)) html += `<div class="pulse-h5-li">• ${inline.replace(/^\s*[-*]\s+/, '')}</div>`;
    else if (/^\s*\d+\.\s+/.test(inline)) html += `<div class="pulse-h5-li">${inline.trim()}</div>`;
    else if (inline.trim() === '') html += '<div class="pulse-h5-gap"></div>';
    else html += `<p>${inline}</p>`;
  }
  if (inCode) html += '</code></pre>';
  return html;
}
