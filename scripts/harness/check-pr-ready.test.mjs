import { describe, expect, it } from 'vitest';
import { evaluatePrReadiness, extractReviewSeverity } from './check-pr-ready.mjs';

describe('check-pr-ready', () => {
  it('extracts P0/P1/P2 severity tags from Codex badges and inline labels', () => {
    expect(
      extractReviewSeverity(
        '**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Fix reconnect**',
      ),
    ).toBe('P1');
    expect(extractReviewSeverity('![P2 Badge](https://example.com) Check selector')).toBe('P2');
    expect(extractReviewSeverity('**[P0]** Security regression')).toBe('P0');
    expect(extractReviewSeverity('Looks good to me!')).toBeNull();
  });

  it('keeps unresolved P1 threads blocking even after a newer commit or reply exists', () => {
    const result = evaluatePrReadiness({
      pr: {
        number: 1368,
        title: 'fix(remote): auto-reopen',
        headRefOid: 'def456',
        commits: [
          { oid: 'abc123', committedDate: '2026-12-05T03:26:31Z' },
          { oid: 'def456', committedDate: '2026-12-05T03:35:00Z' },
        ],
        statusCheckRollup: [{ name: 'Quality', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      },
      reviewThreads: [
        {
          id: 'PRRT_1',
          isResolved: false,
          path: 'apps/canvas-workspace/src/main/remote/workspace-files.ts',
          line: 222,
          comments: {
            nodes: [
              {
                databaseId: 101,
                author: { login: 'chatgpt-codex-connector' },
                body: '![P1 Badge](https://img.shields.io/badge/P1-orange) Include workspaces repo',
                createdAt: '2026-12-05T03:28:43Z',
              },
            ],
          },
        },
      ],
    });

    expect(result.ok).toBe(false);
    expect(result.unresolvedBlockingFindings).toHaveLength(1);
    expect(result.unresolvedBlockingFindings[0].severity).toBe('P1');
  });

  it('clears a finding only when its review thread is explicitly resolved', () => {
    const result = evaluatePrReadiness({
      pr: {
        number: 1369,
        title: 'fix(remote): follow-up addressed',
        headRefOid: 'def456',
        commits: [{ oid: 'def456', committedDate: '2026-12-05T03:35:00Z' }],
        statusCheckRollup: [
          { name: 'Quality', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'perf', status: 'COMPLETED', conclusion: 'SKIPPED' },
        ],
      },
      reviewThreads: [
        {
          id: 'PRRT_2',
          isResolved: true,
          path: 'a.ts',
          line: 10,
          comments: {
            nodes: [
              {
                databaseId: 101,
                author: { login: 'chatgpt-codex-connector' },
                body: '![P1 Badge](https://img.shields.io/badge/P1-orange) Fixed and resolved',
                createdAt: '2026-12-05T03:28:43Z',
              },
            ],
          },
        },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.checks.passed).toBe(2);
    expect(result.unresolvedBlockingFindings).toHaveLength(0);
  });

  it('rejects cancelled or stale checks instead of counting them as passed', () => {
    const result = evaluatePrReadiness({
      pr: {
        number: 1369,
        title: 'chore(harness): test cancelled checks',
        headRefOid: 'abc123',
        commits: [{ oid: 'abc123', committedDate: '2026-12-05T03:14:33Z' }],
        statusCheckRollup: [
          { name: 'Quality', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'web-h5', status: 'COMPLETED', conclusion: 'CANCELLED' },
        ],
      },
      reviewThreads: [],
    });

    expect(result.ok).toBe(false);
    expect(result.checks.passed).toBe(1);
    expect(result.checks.failed).toEqual([{ name: 'web-h5', conclusion: 'CANCELLED' }]);
  });

  it('treats P2 as advisory by default and blocking under strictP2, and blocks pending checks', () => {
    const base = {
      pr: {
        number: 1367,
        title: 'fix(h5): folder toolbar',
        headRefOid: 'abc123',
        commits: [{ oid: 'abc123', committedDate: '2026-12-05T03:14:33Z' }],
        statusCheckRollup: [
          { name: 'Quality', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { name: 'web-h5', status: 'IN_PROGRESS', conclusion: '' },
        ],
      },
      reviewThreads: [
        {
          id: 'PRRT_3',
          isResolved: false,
          path: 'mobile.css',
          line: 339,
          comments: {
            nodes: [
              {
                databaseId: 202,
                author: { login: 'chatgpt-codex-connector' },
                body: '![P2 Badge](https://img.shields.io/badge/P2-yellow) Target actual toolbar',
                createdAt: '2026-12-05T03:17:04Z',
              },
            ],
          },
        },
      ],
    };

    const nonStrict = evaluatePrReadiness(base);
    expect(nonStrict.ok).toBe(false);
    expect(nonStrict.checks.pending).toHaveLength(1);
    expect(nonStrict.unresolvedAdvisoryFindings).toHaveLength(1);
    expect(nonStrict.unresolvedBlockingFindings).toHaveLength(0);

    const strict = evaluatePrReadiness({
      ...base,
      pr: { ...base.pr, statusCheckRollup: [{ name: 'Quality', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
      strictP2: true,
    });
    expect(strict.ok).toBe(false);
    expect(strict.unresolvedBlockingFindings).toHaveLength(1);
  });
});
