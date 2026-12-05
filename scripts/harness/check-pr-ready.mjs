#!/usr/bin/env node
/**
 * PR readiness gate: checks that the current HEAD's CI checks are passing AND
 * that no unresolved high-severity review threads (P0/P1 by default; P2 with
 * --strict-p2) remain on the PR.
 *
 * Usage:
 *   node scripts/harness/check-pr-ready.mjs <pr-number> [--repo owner/repo] [--strict-p2] [--json]
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SEVERITY_BADGE_RE = /\b(P[012])\s+Badge\b|\*\*\[(P[012])\]\*\*|\b(P[012])\s*[:：]/i;
const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL']);
const PENDING_STATUSES = new Set(['QUEUED', 'IN_PROGRESS', 'PENDING', 'EXPECTED', 'WAITING', 'REQUESTED']);

export function extractReviewSeverity(body) {
  if (typeof body !== 'string' || !body.trim()) return null;
  const match = SEVERITY_BADGE_RE.exec(body);
  const tag = match?.[1] ?? match?.[2] ?? match?.[3];
  return tag ? tag.toUpperCase() : null;
}

function summarizeCommentTitle(body) {
  const firstLine = String(body || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/<[^>]+>/g, '').replace(/[*_`]/g, '').trim())
    .find(Boolean);
  return firstLine || '(no summary)';
}

function normalizeThreads({ reviewThreads, reviewComments }) {
  if (Array.isArray(reviewThreads)) {
    return reviewThreads.map((thread) => {
      const comments = Array.isArray(thread.comments?.nodes)
        ? thread.comments.nodes
        : Array.isArray(thread.comments)
          ? thread.comments
          : [];
      const root = comments[0] ?? {};
      return {
        id: thread.id ?? root.databaseId ?? root.id ?? null,
        isResolved: Boolean(thread.isResolved),
        path: thread.path ?? root.path ?? '',
        line: thread.line ?? thread.originalLine ?? root.line ?? root.original_line ?? null,
        author: root.author?.login ?? root.user?.login ?? 'unknown',
        body: root.body ?? '',
        createdAt: root.createdAt ?? root.created_at ?? '',
      };
    });
  }

  return (reviewComments ?? [])
    .filter((comment) => !comment.in_reply_to_id)
    .map((comment) => ({
      id: comment.id ?? null,
      isResolved: Boolean(comment.resolved),
      path: comment.path ?? '',
      line: comment.line ?? comment.original_line ?? null,
      author: comment.user?.login ?? comment.author?.login ?? 'unknown',
      body: comment.body ?? '',
      createdAt: comment.created_at ?? comment.createdAt ?? '',
    }));
}

/**
 * Evaluates PR readiness from structured GitHub PR metadata and review threads.
 *
 * A check passes ONLY for explicit passing conclusions (`SUCCESS`, `SKIPPED`,
 * `NEUTRAL`). Cancelled, stale, failed, or unrecognized conclusions block merge.
 * A P0/P1 (or P2 under `strictP2`) review finding stays blocking until its
 * GitHub review thread is explicitly resolved (`isResolved: true`).
 */
export function evaluatePrReadiness({ pr, reviewThreads, reviewComments = [], strictP2 = false }) {
  const headOid = pr.headRefOid || pr.commits?.at(-1)?.oid || '';
  const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];

  const failedChecks = [];
  const pendingChecks = [];
  const passedChecks = [];

  for (const check of checks) {
    const name = check.name || check.context || 'unnamed-check';
    const status = String(check.status || '').toUpperCase();
    const conclusion = String(check.conclusion || check.state || '').toUpperCase();
    if (PENDING_STATUSES.has(status) || (status !== 'COMPLETED' && conclusion === '')) {
      pendingChecks.push({ name, status: status || 'PENDING' });
    } else if (PASSING_CONCLUSIONS.has(conclusion)) {
      passedChecks.push({ name, conclusion });
    } else {
      failedChecks.push({ name, conclusion: conclusion || status || 'UNKNOWN' });
    }
  }

  const threads = normalizeThreads({ reviewThreads, reviewComments });
  const unresolvedFindings = [];
  for (const thread of threads) {
    const severity = extractReviewSeverity(thread.body);
    if (!severity) continue;
    if (thread.isResolved) continue;
    const blocking = severity === 'P0' || severity === 'P1' || (strictP2 && severity === 'P2');
    unresolvedFindings.push({
      id: thread.id,
      severity,
      blocking,
      author: thread.author,
      path: thread.path,
      line: thread.line,
      summary: summarizeCommentTitle(thread.body),
      createdAt: thread.createdAt,
    });
  }

  const blockingFindings = unresolvedFindings.filter((f) => f.blocking);
  const advisoryFindings = unresolvedFindings.filter((f) => !f.blocking);
  const ok = failedChecks.length === 0 && pendingChecks.length === 0 && blockingFindings.length === 0;

  return {
    ok,
    number: pr.number,
    title: pr.title || '',
    headOid,
    checks: {
      total: checks.length,
      passed: passedChecks.length,
      pending: pendingChecks,
      failed: failedChecks,
    },
    unresolvedBlockingFindings: blockingFindings,
    unresolvedAdvisoryFindings: advisoryFindings,
  };
}

function runGhJson(args) {
  const res = spawnSync('gh', args, { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`gh ${args.join(' ')} failed: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return JSON.parse(res.stdout);
}

function fetchReviewThreads(repoSlug, prNumber) {
  const [owner, name] = repoSlug.split('/');
  const threads = [];
  let cursor = null;
  for (;;) {
    const args = [
      'api',
      'graphql',
      '-F',
      `owner=${owner}`,
      '-F',
      `name=${name}`,
      '-F',
      `number=${Number(prNumber)}`,
      ...(cursor ? ['-F', `cursor=${cursor}`] : []),
      '-f',
      `query=
        query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
          repository(owner: $owner, name: $name) {
            pullRequest(number: $number) {
              reviewThreads(first: 100, after: $cursor) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  id
                  isResolved
                  path
                  line
                  originalLine
                  comments(first: 1) {
                    nodes {
                      databaseId
                      body
                      createdAt
                      author { login }
                    }
                  }
                }
              }
            }
          }
        }`,
    ];
    const data = runGhJson(args);
    const conn = data?.data?.repository?.pullRequest?.reviewThreads;
    if (!conn) break;
    threads.push(...(conn.nodes ?? []));
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  return threads;
}

function parseCliArgs(argv) {
  let prNumber = null;
  let repo = null;
  let strictP2 = false;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo' && argv[i + 1]) repo = argv[++i];
    else if (arg === '--strict-p2') strictP2 = true;
    else if (arg === '--json') json = true;
    else if (/^\d+$/.test(arg) && !prNumber) prNumber = arg;
  }
  if (!prNumber) {
    throw new Error('Usage: node scripts/harness/check-pr-ready.mjs <pr-number> [--repo owner/repo] [--strict-p2] [--json]');
  }
  return { prNumber, repo, strictP2, json };
}

function main() {
  const { prNumber, repo, strictP2, json } = parseCliArgs(process.argv.slice(2));
  const repoFlags = repo ? ['-R', repo] : [];
  const pr = runGhJson([
    'pr',
    'view',
    prNumber,
    ...repoFlags,
    '--json',
    'number,title,headRefOid,commits,statusCheckRollup,url',
  ]);
  const repoSlug =
    repo ||
    (() => {
      const m = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(pr.url || '');
      if (!m) throw new Error('Could not infer owner/repo from PR URL; pass --repo owner/repo.');
      return m[1];
    })();
  const reviewThreads = fetchReviewThreads(repoSlug, prNumber);
  const report = evaluatePrReadiness({ pr, reviewThreads, strictP2 });

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`PR #${report.number}: ${report.title}`);
    console.log(
      `Checks: ${report.checks.passed}/${report.checks.total} passed, ${report.checks.pending.length} pending, ${report.checks.failed.length} failed`,
    );
    if (report.checks.failed.length) {
      for (const c of report.checks.failed) console.log(`  [FAIL] ${c.name} (${c.conclusion})`);
    }
    if (report.checks.pending.length) {
      for (const c of report.checks.pending) console.log(`  [PENDING] ${c.name} (${c.status})`);
    }
    if (report.unresolvedBlockingFindings.length) {
      console.log(`Unresolved blocking review findings (${report.unresolvedBlockingFindings.length}):`);
      for (const f of report.unresolvedBlockingFindings) {
        console.log(`  [${f.severity}] ${f.path}:${f.line ?? '?'} (${f.author}) — ${f.summary}`);
      }
    }
    if (report.unresolvedAdvisoryFindings.length) {
      console.log(`Unresolved advisory review findings (${report.unresolvedAdvisoryFindings.length}):`);
      for (const f of report.unresolvedAdvisoryFindings) {
        console.log(`  [${f.severity}] ${f.path}:${f.line ?? '?'} (${f.author}) — ${f.summary}`);
      }
    }
    console.log(report.ok ? 'READY TO MERGE' : 'NOT READY: resolve failing/pending checks and blocking review findings');
  }

  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
