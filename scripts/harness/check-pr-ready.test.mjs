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

  it('blocks merge when an unresolved P1 review finding exists on the current commit', () => {
    const result = evaluatePrReadiness({
      pr: {
        number: 1368,
        title: 'fix(remote): auto-reopen',
        headRefOid: 'abc123',
        commits: [{ oid: 'abc123', committedDate: '2026-12-05T03:26:31Z' }],
        statusCheckRollup: [{ name: 'Quality', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      },
      reviewComments: [
        {
          id: 101,
          path: 'apps/canvas-workspace/src/main/remote/workspace-files.ts',
          line: 222,
          user: { login: 'chatgpt-codex-connector[bot]' },
          body: '![P1 Badge](https://img.shields.io/badge/P1-orange) Include workspaces repo',
          created_at: '2026-12-05T03:28:43Z',
        },
      ],
    });

    expect(result.ok).toBe(false);
    expect(result.unresolvedBlockingFindings).toHaveLength(1);
    expect(result.unresolvedBlockingFindings[0].severity).toBe('P1');
  });

  it('clears a finding when a newer commit or thread reply follows it', () => {
    const result = evaluatePrReadiness({
      pr: {
        number: 1369,
        title: 'fix(remote): follow-up addressed',
        headRefOid: 'def456',
        commits: [
          { oid: 'abc123', committedDate: '2026-12-05T03:26:31Z' },
          { oid: 'def456', committedDate: '2026-12-05T03:35:00Z' },
        ],
        statusCheckRollup: [{ name: 'Quality', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      },
      reviewComments: [
        {
          id: 101,
          path: 'a.ts',
          line: 10,
          user: { login: 'chatgpt-codex-connector[bot]' },
          body: '![P1 Badge](https://img.shields.io/badge/P1-orange) Fixed in next commit',
          created_at: '2026-12-05T03:28:43Z',
        },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.unresolvedBlockingFindings).toHaveLength(0);
  });

  it('treats P2 as advisory by default and blocking under strictP2, and blocks pending/failed checks', () => {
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
      reviewComments: [
        {
          id: 202,
          path: 'mobile.css',
          line: 339,
          user: { login: 'chatgpt-codex-connector[bot]' },
          body: '![P2 Badge](https://img.shields.io/badge/P2-yellow) Target actual toolbar',
          created_at: '2026-12-05T03:17:04Z',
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
