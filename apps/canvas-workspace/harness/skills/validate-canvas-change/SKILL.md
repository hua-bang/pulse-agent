---
name: validate-canvas-change
description: Select and run proportionate validation for changes to apps/canvas-workspace. Use when iterating on Canvas Workspace code, finishing a feature or fix, preparing release evidence, or deciding whether a full performance report is necessary.
---

# Validate a Canvas Change

Use `apps/canvas-workspace/harness/validate/validation.yaml` as the command
source of truth. Run from the repository root.

## Choose the Level

- During iteration, run `node scripts/harness/run-harness-check.mjs` (default
  `quick`). Keep feedback
  fast and do not run the full performance report.
- When the change is functionally complete, run
  `node scripts/harness/run-harness-check.mjs --level standard`.
- Run `node scripts/harness/run-harness-check.mjs --level release` only for a performance-focused
  task, a performance-sensitive change, or release evidence.
- Do not use `--all` as routine acceptance for a local change. It intentionally
  selects `release` and performs a repository-wide sweep.

Treat changes to performance policies or collectors, Electron/Vite build and
packaging configuration, startup/bootstrap paths, and hot renderer interaction
paths as performance-sensitive. For an ordinary localized UI or logic change,
`standard` is the completion level unless the user explicitly requests
performance evidence.

Report the commands actually run and any release-only or manual checks skipped.

## Real-App H5 / Mobile Verification

Changes under `src/renderer/src/platform/web-host/` (mobile shell, touch gestures,
or `mobile.css`) require real-app mobile viewport verification before presenting
visual proof or claiming completion:

1. Run `node apps/canvas-workspace/harness/tools/verify-h5-real.mjs` from the
   repository root. It starts the real Vite web build (`vite.web.config.ts`)
   against a mock daemon, drives Playwright at `390x844` (`isMobile: true`,
   `hasTouch: true`, `deviceScaleFactor: 2`), verifies zero `pageerror`s, and
   captures real screenshots of the Chat, Cards, and Canvas tabs.
2. Inspect the actual captured PNG pixels across all three tabs before reporting
   success. Check topbar alignment, icon sizing, clipping, overlap, and canvas
   framing.
3. Never substitute hand-written mock HTML pages or schematics for real product
   screenshots. Mock prototypes are allowed only for upfront design exploration
   when explicitly labeled as prototypes, never as post-implementation evidence.

## Pre-Push Governance and Bundle Budget

Before pushing renderer or main changes, check these fast-fail gates locally:

- **UI reuse governance** (`ui-reuse-governance.test.ts`): do not add raw
  `<button>` tags, raw `border-radius` literals (use `var(--radius-pill)` /
  `var(--radius-lg)`), or raw color/shadow literals in renderer components. Use
  `ui/Button` (`variant: 'primary' | 'secondary' | 'danger' | 'icon'`).
- **File size governance** (`file-size-governance.test.ts`): keep new production
  `.ts`/`.tsx` files at or below 500 lines and never grow baselined files.
- **Desktop bundle budget**: `totalJsKB` runs with near-zero headroom. Files
  under `src/renderer/src/platform/web-host/` are Web/H5-only (0 KB desktop
  impact), but shared renderer changes should deduplicate inline SVGs and keep
  optional UI lazy so the CI `bundle` gate stays green.

## Follow Through After a PR/MR Push

Creating or updating a PR/MR is not the end of validation.

1. Record the pushed HEAD commit and inspect the checks or pipeline attached to that
   exact commit. Do not reuse green results from an older push.
2. Distinguish passed, running/queued, failed, skipped/cancelled, and required-but-
   missing checks. If required checks are still running, report that CI is pending
   rather than claiming completion.
3. For a failure, read the exact job and step output before proposing a fix. Capture
   the command, error, measured value, baseline, or threshold that actually failed,
   then reproduce the same command locally where practical.
4. Fix the root cause. Do not default to weakening performance thresholds, updating
   baselines to hide a regression, deleting valid tests, or skipping a required
   check. Sweep sibling code for the same cause when the failure reveals a repeated
   pattern.
5. Run the failed check and the selected Harness acceptance locally, push the fix,
   then inspect the new HEAD's replacement CI run.

Only report the PR/MR as complete when the current HEAD's required checks pass, the
user explicitly accepts a pending run, or an external CI failure is documented as a
blocker with evidence. Include the PR/MR link, current commit, final CI state, local
evidence, and any remaining running, skipped, or missing checks.
