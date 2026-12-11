import { describe, expect, it } from 'vitest';
import { extractCompactResultPreview, parseWorkerStepLine } from '../workerCardSteps';

describe('workerCardSteps', () => {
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
});
