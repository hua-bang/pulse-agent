import { describe, expect, it } from 'vitest';
import {
  buildWorkerTimelineItems,
  extractCompactResultPreview,
  parseWorkerStepLine,
  workerProgressLines,
} from '../workerCardSteps';

describe('workerCardSteps', () => {
  it('projects plain PTY commands into collapsible command steps', () => {
    const items = buildWorkerTimelineItems(
      undefined,
      ['git status --short --branch', 'rg "worker" apps/canvas-workspace'],
      false,
      true,
    );

    expect(items.map((item) => item.label)).toEqual(['检查 Git 变更', '查看代码']);
    expect(items[0]?.detail).toContain('git status --short --branch');
  });
  it('parses tool, done, error, and follow-up worker lines into semantic step items', () => {
    expect(parseWorkerStepLine('▶ Bash: pnpm test', true)).toEqual({
      tone: 'active',
      verb: 'Bash',
      detail: 'pnpm test',
    });
    expect(parseWorkerStepLine('▶ Read: src/app.ts', false)).toEqual({
      tone: 'ok',
      verb: 'Read',
      detail: 'src/app.ts',
    });
    expect(parseWorkerStepLine('✗ Exit code 1', false)).toEqual({
      tone: 'error',
      verb: 'Error',
      detail: 'Exit code 1',
    });
    expect(parseWorkerStepLine('✓ All tests passed', false)).toEqual({
      tone: 'ok',
      verb: 'Done',
      detail: 'All tests passed',
    });
  });

  it('compacts long multi-paragraph markdown into a bounded 2-line preview with truncation flag', () => {
    const short = extractCompactResultPreview('All 8 tests passed.');
    expect(short).toEqual({ preview: 'All 8 tests passed.', truncated: false });

    const longMd = [
      '## Summary',
      '- Updated `MobileWorkerTerminal` with Orca dark chrome and floating pill',
      '- Fixed H5 canvas node fullscreen overlap',
      '```ts',
      'const x = 1;',
      '```',
      'Additional details that would normally stretch the chat card to 40+ lines and push the conversation off screen on mobile and desktop viewports.',
    ].join('\n');
    const compact = extractCompactResultPreview(longMd, 120);
    expect(compact.truncated).toBe(true);
    expect(compact.preview.length).toBeLessThanOrEqual(121);
    expect(compact.preview).toContain('Summary');
    expect(compact.preview).not.toContain('```');
  });

  it('coalesces consecutive AGY file reads into one semantic timeline group and formats durations', () => {
    const items = buildWorkerTimelineItems(
      [
        { id: 's1', kind: 'tool', toolName: 'read_file', detail: '/repo/a.ts', status: 'done', durationMs: 300 },
        { id: 's2', kind: 'tool', toolName: 'view_file', detail: '/repo/b.ts', status: 'done', durationMs: 400 },
        { id: 's3', kind: 'tool', toolName: 'read_file', detail: '/repo/c.ts', status: 'done', durationMs: 500 },
        { id: 's4', kind: 'tool', toolName: 'run_command', detail: 'gh pr checks 1429', status: 'running' },
      ],
      [],
      true,
      true,
    );
    expect(items).toEqual([
      {
        id: 's1',
        tone: 'ok',
        label: '读取 3 个文件',
        detail: 'a.ts, b.ts, c.ts',
        durationLabel: '1.2s',
        count: 3,
      },
      {
        id: 's4',
        tone: 'active',
        label: '核对 PR / CI',
        detail: 'gh pr checks 1429',
        durationLabel: undefined,
      },
    ]);
  });

  it('appends live terminal progress lines after a takeover note instead of freezing the timeline', () => {
    const items = buildWorkerTimelineItems(
      [
        { id: 's1', kind: 'tool', toolName: 'read_file', detail: '/repo/a.ts', status: 'done', durationMs: 200 },
        { id: 's2', kind: 'note', detail: 'Switched to interactive terminal', status: 'done' },
      ],
      ['▶ Bash: pnpm test', 'Tests passing now'],
      true,
      true,
    );
    expect(items.map((item) => item.label)).toEqual([
      '读取文件',
      '已切入交互终端',
      '运行测试',
      'Tests passing now',
    ]);
    expect(items.at(-1)?.tone).toBe('active');
  });
});

it('filters terminal decorations before taking the three latest useful steps', () => {
  expect(
    workerProgressLines(
      [
        '▶ Read: /Users/name/hello.ts',
        '••1••2••3',
        '? for shortcuts',
        '▶ Bash: /bin/zsh -lc pnpm test',
        '▶ Bash: pnpm test',
        '验证完成',
      ],
      true,
    ),
  ).toEqual(['▶ 读取: hello.ts', '▶ 运行测试', '验证完成']);
  expect(workerProgressLines(['▶ Bash: cd /Users/private', '123', '/home/me', '⠸ Working'], false)).toEqual([
    '▶ Run command',
  ]);
  expect(
    workerProgressLines(
      ['▶ read_file: /repo/WorkerDispatchCard.tsx', '▶ run_command: gh pr checks 1429'],
      true,
    ),
  ).toEqual(['▶ 读取: WorkerDispatchCard.tsx', '▶ 核对 PR / CI']);
});
