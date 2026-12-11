---
name: issue-autofix
description: Autonomously claim, investigate, fix, validate, and open a CI-verified PR for a GitHub issue labeled `auto-fix`, then deliver the PR summary to the user's Today inbox for merge approval.
description_zh: 自动接单带 `auto-fix` 标签的 GitHub Issue：防重占位、隔离分支修复、验证 CI 并提 PR，最后推送到「今日」收件箱等用户拍板合并。
version: 1.0.0
author: Pulse Coder Team
---

# Autonomous Issue Auto-Fix

Use this skill when a background heartbeat trigger detects a new `auto-fix` issue, or when the user asks Pulse Agent to autonomously fix an issue and open a PR.

For diagnosis, minimal root-cause fixes, regression tests, and validation rules, follow `.pulse-coder/skills/fix-pulse-agent-issue/SKILL.md`. This skill adds the autonomous claim, PR handoff, CI gate, and Today inbox delivery protocol around it.

## Hard boundaries

- Never merge a PR into `master` or `main` automatically unless the user explicitly authorized auto-merge in the same request.
- Never push directly to `master` or `main`. Always work on an isolated branch (`fix/issue-<number>`).
- Never claim an issue that already has an open PR or already carries `agent-fixing`.
- If the issue lacks enough information to reproduce or verify a fix, do not guess. Label it `agent-needs-info`, post one focused question on the issue, remove `auto-fix`, and report the blocker to the Today inbox.

## Recommended Heartbeat Probe (Zero-Token Pull)

Register a 5–10 minute `heartbeat` trigger via `trigger_create_heartbeat`:

- Command probe:
  ```bash
  gh issue list -R <owner/repo> --label auto-fix --state open --json number,title,updatedAt
  ```
- Condition: `on_change` (skips with 0 tokens when no new `auto-fix` issues appear).

## Workflow

### 1. Claim and deduplicate

1. Verify the repository identity (`git remote get-url origin`) matches the issue's `<owner/repo>`.
2. Check if an open PR already references `#<number>`:
   ```bash
   gh pr list -R <owner/repo> --state open --search "#<number>" --json number,url,headRefName
   ```
   If an open PR already exists, skip duplicate creation and notify the user in the Today inbox.
3. Immediately swap labels to prevent duplicate heartbeat runs:
   ```bash
   gh issue edit <number> -R <owner/repo> --remove-label auto-fix --add-label agent-fixing
   gh issue comment <number> -R <owner/repo> --body "Pulse Agent 已接单，正在排查并准备修复 PR。"
   ```

### 2. Inspect issue and prepare clean branch

1. Read the full issue and comments:
   ```bash
   gh issue view <number> -R <owner/repo> --json number,title,body,state,labels,comments,url
   ```
2. If the issue is closed or lacks a testable problem statement, stop, switch label from `agent-fixing` to `agent-needs-info`, comment one focused question, and notify the Today inbox.
3. Fetch latest default branch and create an isolated branch without disturbing unrelated dirty work:
   ```bash
   git fetch origin master
   git checkout -b fix/issue-<number> origin/master
   ```
   If the current worktree is dirty, use a separate git worktree (`git worktree add`) and run `pnpm bootstrap:worktree` before building or testing.

### 3. Diagnose, fix, and validate (reuse `fix-pulse-agent-issue`)

1. Follow steps 2–6 of `.pulse-coder/skills/fix-pulse-agent-issue/SKILL.md` (or dispatch a coding worker via `worker_dispatch` with those exact acceptance criteria).
2. Reproduce the bug or add a regression test first, implement the smallest complete fix, and run scoped lint, typecheck, and unit tests.

### 4. Open PR and verify CI to green

1. Commit, push `fix/issue-<number>`, and open a PR with `Fixes #<number>` in the body (or `Related to #<number>` if partial):
   ```bash
   gh pr create --head fix/issue-<number> --base master --title "fix(...): <summary> (#<number>)" --body "..."
   ```
2. Wait for CI and automated reviews using the repository gate:
   ```bash
   gh pr checks <pr-number> --watch
   node scripts/harness/check-pr-ready.mjs <pr-number>
   ```
3. If required checks fail or any P0/P1 automated review finding appears, inspect the exact failure, fix the root cause, push, and re-verify until `READY TO MERGE`.

### 5. Report to Issue and Today Inbox

1. Post the verified PR link and short root-cause summary on the issue.
2. Add an actionable item to the user's Today inbox via `inbox_add_item`:
   - `bucket: "needs-you"`
   - `title`: `Issue #<number> 修复 PR #<pr-number> 已就绪`
   - `summary`: 1–2 plain-language sentences covering root cause, fix, and CI status (`READY TO MERGE`)
   - `actions`: e.g. `合并 PR #<pr-number>` (`primary: true`) and `稍后再看`
3. Remove `agent-fixing` only after the PR is merged or if the run aborted cleanly.
