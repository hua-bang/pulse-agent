#!/usr/bin/env node
/**
 * PR readiness gate: checks that the current HEAD's CI checks are green AND
 * that no unresolved high-severity review comments (P0/P1 by default; P2 with
 * --strict-p2) remain on the PR.
 *
 * Usage:
 *   node scripts/harness/check-pr-ready.mjs <pr-number> [--repo owner/repo] [--strict-p2] [--json]
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SEVERITY_BADGE_RE = /\b(P[012])\s+Badge\b|\*\*\[(P[012])\]\*\*|\b(P[012])\s*[:：]/i;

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

/**
 * Evaluates PR readiness from structured GitHub PR metadata.
 *
 * A review comment is treated as addressed if:
 *   - a commit was pushed AFTER the comment was created, OR
 *   - there is a later reply in the same thread (`in_reply_to_id === comment.id`).
 */
export function evaluatePrReadiness({ pr, reviewComments = [], strictP2 = false }) {
  const headOid = pr.headRefOid || pr.commits?.at(-1)?.oid || '';
  const lastCommitDate =
    pr.commits?.at(-1)?.committedDate || pr.commits?.at(-1)?.commit?.committer?.date || '';
  const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];

  const failedChecks = [];
  const pendingChecks = [];
  const passedChecks = [];

  for (const check of checks) {
    const name = check.name || check.context || 'unnamed-check';
    const status = String(check.status || '').toUpperCase();
    const conclusion = String(check.conclusion || check.state || '').toUpperCase();
    if (['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'ERROR', 'STARTUP_FAILURE'].includes(conclusion)) {
      failedChecks.push({ name, conclusion });
    } else if (
      ['QUEUED', 'IN_PROGRESS', 'PENDING', 'EXPECTED', 'WAITING'].includes(status) ||
      ['PENDING', ''].includes(conclusion)
    ) {
      pendingChecks.push({ name, status: status || conclusion || 'PENDING' });
    } else {
      passedChecks.push({ name, conclusion });
    }
  }

  const repliesByRoot = new Map();
  for (const c of reviewComments) {
    if (c.in_reply_to_id) {
      const list = repliesByRoot.get(c.in_reply_to_id) ?? [];
      list.push(c);
      repliesByRoot.set(c.in_reply_to_id, list);
    }
  }

  const unresolvedFindings = [];
  for (const comment of reviewComments) {
    if (comment.in_reply_to_id) continue;
    const severity = extractReviewSeverity(comment.body);
    if (!severity) continue;
    const blocking = severity === 'P0' || severity === 'P1' || (strictP2 && severity === 'P2');
    const createdAt = comment.created_at || '';
    const hasNewerCommit = Boolean(lastCommitDate && createdAt && lastCommitDate > createdAt);
    const hasReply = (repliesByRoot.get(comment.id) ?? []).length > 0;
    if (!hasNewerCommit && !hasReply) {
      unresolvedFindings.push({
        id: comment.id,
        severity,
        blocking,
        author: comment.user?.login || 'unknown',
        path: comment.path || '',
        line: comment.line ?? comment.original_line ?? null,
        summary: summarizeCommentTitle(comment.body),
        createdAt,
      });
    }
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
  const reviewComments = runGhJson(['api', `repos/${repoSlug}/pulls/${prNumber}/comments`, '--paginate']);
  const report = evaluatePrReadiness({ pr, reviewComments, strictP2 });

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
