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

/** Keep terminal decoration and shell arguments in the raw log only. */
export function workerProgressLines(lines: string[], zh: boolean): string[] {
  const result: string[] = [];
  for (const raw of lines) {
    let line = raw.trim().replace(/^(?:\[?\d+;\d+H)+/, '').trim();
    if (!/[\p{L}]/u.test(line) || /[⠁-⣿]|[•·━─]{3}|^\? for shortcuts|context left|esc to interrupt|^[$❯›>]|^```/i.test(line)) continue;
    const command = line.match(/^(▶ )?(?:Bash:|Shell:|(?:\/bin\/)?(?:zsh|bash|sh) -\w*c\s)(.*)/i);
    if (command) {
      const body = command[2];
      const action = /\b(?:vitest|jest|pytest|test|playwright)\b/.test(body) ? (zh ? '运行测试' : 'Run tests')
        : /\b(?:pnpm|npm|yarn) (?:run )?build\b/.test(body) ? (zh ? '构建项目' : 'Build project')
        : /\bgit (?:status|diff|log)\b/.test(body) ? (zh ? '检查 Git 变更' : 'Inspect Git changes')
        : /\b(?:rg|grep|cat|sed|head|tail)\s/.test(body) ? (zh ? '查看代码' : 'Inspect code')
        : (zh ? '执行命令' : 'Run command');
      line = (command[1] ?? '') + action;
    } else {
      line = line.replace(/^(▶ )?(Read|Edit|Write):\s*(.+)$/i, (_, prefix, verb: string, file: string) => {
        const labels: Record<string, string> = { read: '读取', edit: '编辑', write: '写入' };
        return `${prefix ?? ''}${zh ? labels[verb.toLowerCase()] : verb}: ${file.split(/[\\/]/).pop()}`;
      });
      if (/^(?:cd |\/|~\/)|\/Users\/|\/home\/|^\s*\[\d+[A-Z]/.test(line)) continue;
    }
    line = line.slice(0, 180);
    if (line !== result[result.length - 1]) result.push(line);
  }
  return result;
}
