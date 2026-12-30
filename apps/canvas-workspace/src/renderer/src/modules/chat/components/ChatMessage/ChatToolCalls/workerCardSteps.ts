import type { StructuredWorkerStep } from '@pulse-coder/canvas-agent-tools/worker-dispatch';
import { stripAnsiControlChars } from '@pulse-coder/canvas-agent-tools/worker-dispatch';

export interface WorkerStepItem {
  tone: 'ok' | 'active' | 'error' | 'note';
  verb: string;
  detail: string;
}

export interface WorkerTimelineItem {
  id: string;
  tone: 'ok' | 'active' | 'error' | 'note' | 'followup';
  label: string;
  detail: string;
  durationLabel?: string;
  count?: number;
}

/**
 * Parse a structured worker log line (`▶ Tool: detail`, `✓ ...`, `✗ ...`)
 * into a concise semantic step item.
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
  if (trimmed.startsWith('✗ ') || trimmed.startsWith('⚠ ')) {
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

function classifyShellAction(command: string, zh: boolean): string {
  if (/\b(?:vitest|jest|pytest|test|playwright)\b/.test(command)) {
    return zh ? '运行测试' : 'Run tests';
  }
  if (/\b(?:pnpm|npm|yarn) (?:run )?build\b/.test(command)) {
    return zh ? '构建项目' : 'Build project';
  }
  if (/\bgit (?:status|diff|log)\b/.test(command)) {
    return zh ? '检查 Git 变更' : 'Inspect Git changes';
  }
  if (/\bgh pr (?:checks|view|diff)\b/.test(command)) {
    return zh ? '核对 PR / CI' : 'Check PR / CI';
  }
  if (/\b(?:rg|grep|cat|sed|head|tail)\s/.test(command)) {
    return zh ? '查看代码' : 'Inspect code';
  }
  return zh ? '执行命令' : 'Run command';
}

/**
 * Strip shell invocation wrappers (`/bin/zsh -lc '...'`, `stty -echo;`,
 * `PYTHON_HISTORY=/dev/null`) so timeline rows surface the actual command.
 */
export function cleanShellCommand(raw: string): string {
  let text = raw.trim();
  const shellMatch = text.match(/^(?:\/usr\/bin\/env\s+)?(?:\/bin\/)?(?:zsh|bash|sh)\s+-\w*c\s+([\s\S]+)$/);
  if (shellMatch) {
    text = shellMatch[1]!.trim();
    if (
      (text.startsWith("'") && text.endsWith("'")) ||
      (text.startsWith('"') && text.endsWith('"'))
    ) {
      text = text.slice(1, -1).trim();
    }
  }
  text = text
    .replace(/^stty\s+-echo\s*;\s*/i, '')
    .replace(/^(?:[A-Z_][A-Z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text || raw.trim();
}

function shortFileName(raw: string): string {
  const clean = raw.trim().replace(/^…\//, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.pop() || clean;
}

type ToolGroupKind = 'read' | 'search' | 'edit' | 'command' | 'other';

function classifyTool(toolName: string): ToolGroupKind {
  const name = toolName.toLowerCase();
  if (/^(read|read_file|view_file|view_file_outline|view_code_item|list_dir|list_files)$/.test(name)) {
    return 'read';
  }
  if (/^(grep|grep_search|glob|find_by_name|search_web|web_search|codebase_search)$/.test(name)) {
    return 'search';
  }
  if (/^(edit|edit_file|write|write_file|write_to_file|replace_file_content|multi_replace_file_content|applypatch)$/.test(name)) {
    return 'edit';
  }
  if (/^(bash|shell|run_command|command_execution)$/.test(name)) {
    return 'command';
  }
  return 'other';
}

function labelToolAction(toolName: string, detail: string | undefined, zh: boolean): string {
  const kind = classifyTool(toolName);
  if (kind === 'command') {
    return detail ? classifyShellAction(detail, zh) : zh ? '执行命令' : 'Run command';
  }
  if (kind === 'read') return zh ? '读取文件' : 'Read file';
  if (kind === 'search') return zh ? '检索代码' : 'Search code';
  if (kind === 'edit') {
    return /write/i.test(toolName)
      ? zh
        ? '写入文件'
        : 'Write file'
      : zh
        ? '编辑文件'
        : 'Edit file';
  }
  return toolName;
}

export function formatStepDuration(durationMs?: number): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 100) return undefined;
  if (durationMs < 10_000) return `${(durationMs / 1000).toFixed(1)}s`;
  const sec = Math.round(durationMs / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

/**
 * Convert structured worker steps (or fallback log lines) into a clean semantic
 * timeline, coalescing consecutive read/search calls so cards stay scannable.
 */
export function buildWorkerTimelineItems(
  steps: readonly StructuredWorkerStep[] | undefined,
  logLines: readonly string[],
  isRunning: boolean,
  zh: boolean,
): WorkerTimelineItem[] {
  const hasStructuredSteps = Boolean(steps && steps.length > 0);
  const normalizedLogLines = hasStructuredSteps ? logLines : workerProgressLines(logLines, zh);
  const source: StructuredWorkerStep[] = hasStructuredSteps
    ? [...(steps ?? [])]
    : normalizedLogLines
        .map((line, index): StructuredWorkerStep | null => {
          const parsed = parseWorkerStepLine(line, isRunning && index === logLines.length - 1);
          if (!parsed.verb && !parsed.detail) return null;
          if (parsed.tone === 'error') {
            return { id: `log-${index}`, kind: 'error', detail: parsed.detail, status: 'error' };
          }
          if (parsed.verb === '→') {
            const isFollowUp = /^Follow-up:/i.test(parsed.detail);
            return {
              id: `log-${index}`,
              kind: isFollowUp ? 'followup' : 'note',
              detail: isFollowUp ? parsed.detail.replace(/^Follow-up:\s*/i, '') : parsed.detail,
              status: 'done',
            };
          }
          if (parsed.verb === 'Queued') {
            return { id: `log-${index}`, kind: 'followup', detail: parsed.detail, status: 'running' };
          }
          if (parsed.verb === 'Done') {
            return { id: `log-${index}`, kind: 'note', detail: parsed.detail, status: 'done' };
          }
          if (line.trim().startsWith('▶ ')) {
            return {
              id: `log-${index}`,
              kind: 'tool',
              toolName: parsed.verb,
              detail: parsed.detail || undefined,
              status: parsed.tone === 'active' ? 'running' : 'done',
            };
          }
          return null;
        })
        .filter((item): item is StructuredWorkerStep => item !== null);

  // After terminal takeover, getEncodedScrollback replaces logLines with live PTY output.
  // Project those meaningful terminal progress lines after the takeover note so the
  // timeline keeps updating instead of freezing at "Switched to interactive terminal".
  if (
    hasStructuredSteps &&
    logLines.length > 0 &&
    source.some((step) => step.kind === 'note' && /switched to interactive terminal/i.test(step.detail ?? '')) &&
    !logLines.some((line) => /switched to interactive terminal/i.test(line))
  ) {
    const existingDetails = new Set(source.map((step) => step.detail?.trim()).filter(Boolean));
    const terminalProgress = workerProgressLines(logLines, zh);
    terminalProgress.forEach((line, index) => {
      const cleaned = line.replace(/^▶\s*/, '').trim();
      if (!cleaned || existingDetails.has(cleaned)) return;
      existingDetails.add(cleaned);
      source.push({
        id: `term-${index}`,
        kind: 'note',
        detail: cleaned,
        status: isRunning && index === terminalProgress.length - 1 ? 'running' : 'done',
      });
    });
  }

  const items: WorkerTimelineItem[] = [];
  let i = 0;
  while (i < source.length) {
    const current = source[i];
    if (current.kind === 'thinking' || current.kind === 'text') {
      i += 1;
      continue;
    }
    if (current.kind === 'tool' && current.toolName) {
      const groupKind = classifyTool(current.toolName);
      if (groupKind === 'read' || groupKind === 'search') {
        const batch: StructuredWorkerStep[] = [current];
        let j = i + 1;
        while (j < source.length) {
          const next = source[j];
          if (
            next.kind === 'tool' &&
            next.toolName &&
            classifyTool(next.toolName) === groupKind &&
            next.status !== 'error' &&
            current.status !== 'error'
          ) {
            batch.push(next);
            j += 1;
          } else {
            break;
          }
        }
        if (batch.length >= 2) {
          const hasRunning = batch.some((s) => s.status === 'running');
          const totalDuration = batch.reduce((sum, s) => sum + (s.durationMs ?? 0), 0);
          const targets = Array.from(
            new Set(
              batch
                .map((s) => (s.detail ? (groupKind === 'read' ? shortFileName(s.detail) : s.detail) : ''))
                .filter(Boolean),
            ),
          );
          const preview =
            targets.length > 3
              ? `${targets.slice(0, 3).join(', ')} …`
              : targets.join(', ');
          const label =
            groupKind === 'read'
              ? zh
                ? `读取 ${batch.length} 个文件`
                : `Read ${batch.length} files`
              : zh
                ? `检索 ${batch.length} 次代码`
                : `Searched ${batch.length} queries`;
          items.push({
            id: batch[0].id,
            tone: hasRunning ? 'active' : 'ok',
            label,
            detail: preview,
            durationLabel: hasRunning ? undefined : formatStepDuration(totalDuration || undefined),
            count: batch.length,
          });
          i = j;
          continue;
        }
      }
      const label = labelToolAction(current.toolName, current.detail, zh);
      const rawDetail = current.detail ?? '';
      const detail =
        groupKind === 'command' && rawDetail
          ? cleanShellCommand(rawDetail)
          : rawDetail;
      items.push({
        id: current.id,
        tone: current.status === 'error' ? 'error' : current.status === 'running' ? 'active' : 'ok',
        label,
        detail,
        durationLabel: current.status === 'running' ? undefined : formatStepDuration(current.durationMs),
      });
      i += 1;
      continue;
    }

    if (current.kind === 'followup') {
      items.push({
        id: current.id,
        tone: 'followup',
        label: current.status === 'running'
          ? zh
            ? '已排队追问'
            : 'Queued follow-up'
          : zh
            ? '追加指令'
            : 'Follow-up',
        detail: current.detail ?? '',
      });
    } else if (current.kind === 'error') {
      items.push({
        id: current.id,
        tone: 'error',
        label: current.toolName === 'permission'
          ? zh
            ? '权限策略拦截'
            : 'Permission denied'
          : zh
            ? '执行异常'
            : 'Error',
        detail: current.detail ?? '',
      });
    } else {
      const switched = current.detail === 'Switched to interactive terminal';
      items.push({
        id: current.id,
        tone: current.status === 'running' ? 'active' : 'note',
        label: switched
          ? zh
            ? '已切入交互终端'
            : 'Switched to interactive terminal'
          : current.detail ?? '',
        detail: switched ? '' : '',
      });
    }
    i += 1;
  }
  return items;
}

/** Keep terminal decoration and shell arguments in the raw log only. */
export function workerProgressLines(lines: readonly string[], zh: boolean): string[] {
  const result: string[] = [];
  for (const raw of lines) {
    let line = stripAnsiControlChars(raw).trim().replace(/^(?:\[?\d+;\d+H)+/, '').trim();
    if (!/[\p{L}]/u.test(line) || /[⠁-⣿]|[•·━─]{3}|^\? for shortcuts|context left|esc to interrupt|^[$❯›>]|^```/i.test(line)) continue;
    const command = line.match(
      /^(▶ )?(?:Bash:|Shell:|run_command:|(?:\/bin\/)?(?:zsh|bash|sh) -\w*c\s)(.*)/i,
    );
    if (command) {
      const body = command[2];
      const action = classifyShellAction(body, zh);
      line = (command[1] ?? '') + action;
    } else {
      const fileMatch = line.match(
        /^(▶ )?(Read|read_file|view_file|Edit|edit_file|replace_file_content|Write|write_file|write_to_file)(?::\s*(.+))?$/i,
      );
      if (fileMatch) {
        const [, prefix, verb, file] = fileMatch;
        const lower = verb.toLowerCase();
        const isRead = lower.includes('read') || lower.includes('view');
        const isEdit = lower.includes('edit') || lower.includes('replace');
        const verbLabel = isRead
          ? zh
            ? '读取'
            : 'Read'
          : isEdit
            ? zh
              ? '编辑'
              : 'Edit'
            : zh
              ? '写入'
              : 'Write';
        line = file
          ? `${prefix ?? ''}${verbLabel}: ${shortFileName(file)}`
          : `${prefix ?? ''}${verbLabel}`;
      } else if (/^(▶ )?run_command$/i.test(line)) {
        line = `${line.startsWith('▶ ') ? '▶ ' : ''}${zh ? '执行命令' : 'Run command'}`;
      } else if (/^(?:cd |\/|~\/)|\/Users\/|\/home\/|^\s*\[\d+[A-Z]/.test(line)) {
        continue;
      } else if (
        /^(?:git|rg|grep|find|cat|sed|head|tail|ls|pwd|pnpm|npm|yarn|pytest|vitest|jest)\b/i.test(line)
      ) {
        line = `▶ Bash: ${line}`;
      }
    }
    line = line.slice(0, 180);
    if (line !== result[result.length - 1]) result.push(line);
  }
  return result;
}
