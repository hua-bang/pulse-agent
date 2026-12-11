export interface WorkerStepItem {
  tone: 'ok' | 'active' | 'error' | 'note';
  verb: string;
  detail: string;
}

/**
 * Parse a structured worker log line (`▶ Tool: detail`, `✓ ...`, `✗ ...`)
 * into a concise Orca-style semantic step item.
 */
export function parseWorkerStepLine(line: string, isLatestActive: boolean): WorkerStepItem {
  const trimmed = line.trim();
  if (trimmed.startsWith('▶ ')) {
    const body = trimmed.slice(2).trim();
    const colon = body.indexOf(':');
    if (colon > 0 && colon < 28) {
      return {
        tone: isLatestActive ? 'active' : 'ok',
        verb: body.slice(0, colon).trim(),
        detail: body.slice(colon + 1).trim(),
      };
    }
    return { tone: isLatestActive ? 'active' : 'ok', verb: body, detail: '' };
  }
  if (trimmed.startsWith('✗ ')) {
    return { tone: 'error', verb: 'Error', detail: trimmed.slice(2).trim() };
  }
  if (trimmed.startsWith('✓ ')) {
    return { tone: 'ok', verb: 'Done', detail: trimmed.slice(2).trim() };
  }
  if (trimmed.startsWith('→ ')) {
    return { tone: 'note', verb: '→', detail: trimmed.slice(2).trim() };
  }
  if (trimmed.startsWith('⏳ ')) {
    return { tone: 'active', verb: 'Queued', detail: trimmed.slice(2).trim() };
  }
  return { tone: 'note', verb: '', detail: trimmed };
}

/**
 * Collapse arbitrary Markdown output into a strict 2-line plain-text summary so
 * completed Worker cards never expand into a giant wall of text in the chat feed.
 */
export function extractCompactResultPreview(
  markdown: string,
  maxChars = 160,
): { preview: string; truncated: boolean } {
  const cleaned = markdown
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .replace(/[*_~>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return { preview: '', truncated: false };
  const hasMultipleParagraphs = markdown.trim().split('\n').length > 2;
  if (cleaned.length <= maxChars && !hasMultipleParagraphs) {
    return { preview: cleaned, truncated: false };
  }
  if (cleaned.length <= maxChars) {
    return { preview: cleaned, truncated: true };
  }
  return { preview: `${cleaned.slice(0, maxChars).trimEnd()}…`, truncated: true };
}
