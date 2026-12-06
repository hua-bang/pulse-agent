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
or `mobile.css`) require real-app end-to-end verification before claiming completion:

1. Run `node apps/canvas-workspace/harness/tools/verify-h5-real.mjs --ensure-build`
   from the repository root (pass `--browser both` when WebKit is installed, or
   `--dev` during rapid iteration). It launches a real ephemeral
   `@pulse-coder/vps-daemon` serving `dist/web`, seeds schema-valid workspace
   metadata, canvas nodes, and conversation history via `/v1/storage/rpc`, verifies
   `/v1/agent/status` `cwd` parity, asserts 0 `pageerror`s and 0 failed `/v1/*`
   requests across mobile (`390x844`) Chat, Drawer, Bind Primary Host sheet, Cards,
   and Canvas (Frame child hit-test + half-screen Agent drawer), and verifies no
   mobile shell/handle leaks on PC Web (`1280x800`).
2. Inspect the actual captured PNG pixels across all three mobile tabs before
   reporting visual changes. Check topbar alignment, icon sizing, clipping,
   overlap, and canvas framing.
3. Never substitute hand-written mock HTML pages or schematics for real product
   screenshots. Mock prototypes are allowed only for upfront design exploration
   when explicitly labeled as prototypes, never as post-implementation evidence.
4. Automated Chromium/WebKit verification covers protocol, metadata, selector, and
   layout regressions, but cannot emulate real iOS Safari virtual keyboard animations
   or physical multi-touch inertia. Touch-gesture or iOS keyboard changes still
   require a quick physical-device check over Local LAN Share.

## Real-App Multi-Client Collaboration Verification

Changes affecting multi-device sync (`src/main/remote/`, `src/main/terminal/pty-manager.ts`,
`src/renderer/src/modules/coding-agent/`, `src/renderer/src/platform/web-host/webPtyClient.ts`,
or `apps/vps-daemon/` chat-room / PTY / storage sync) can and should be verified locally on
Linux with a real daemon and multiple real browser contexts:

- Run `node apps/canvas-workspace/harness/tools/verify-collab-real.mjs --ensure-build`
  (or `--suite canvas|chat|pty` while iterating). It launches one ephemeral
  `@pulse-coder/vps-daemon` serving `dist/web`, opens PC Web (`1280x800`, two clients)
  and Mobile H5 (`390x844`) Chromium contexts, and verifies live Canvas node sync,
  live Chat-room `contentBlocks` streaming sync across PC Web and H5, bidirectional
  PTY sync, reload detach without `SIGHUP` / `Resume previous session`, scrollback
  replay, and automatic rebind when a peer commits a new `sessionId`.
- Also run `pnpm --dir apps/canvas-workspace exec vitest run src/main/remote/multi-client-pty.test.ts`
  for Desktop (`connectRemotePty`) + Web (`createWebPtyClient`) protocol-level sync.

## Pre-Push Governance and Bundle Budget

Before pushing renderer or main changes, check these fast-fail gates locally:

- **UI reuse governance** (`ui-reuse-governance.test.ts`): do not add raw
  `<button>` tags, raw `border-radius` literals (use `var(--radius-pill)` /
  `var(--radius-lg)`), or raw color/shadow literals in renderer components. Use
  `ui/Button` (`variant: 'primary' | 'secondary' | 'danger' | 'icon'`).
- **Web-host override ratchet** (`web-host-governance.test.ts`): never grow
  `mobile.css` `!important` count or line count, `.innerHTML` assignments, or
  external `querySelector` hijacking of desktop chrome (`.right-dock`,
  `.folder-browser`, `.floating-toolbar`) in `platform/web-host/`.
- **File size governance** (`file-size-governance.test.ts`): keep new production
  `.ts`/`.tsx` files at or below 500 lines and never grow baselined files.
- **Desktop bundle budget**: `totalJsKB` runs with near-zero headroom. Keep
  desktop-optional UI lazy; new Web/H5 UI belongs in lazy Web-only React modules
  (also 0 KB desktop impact), NOT new `innerHTML` templates or `mobile.css`
  `!important` overrides.

## Follow Through After a PR/MR Push

Creating or updating a PR/MR is not the end of validation.

1. Record the pushed HEAD commit and run `node scripts/harness/check-pr-ready.mjs <pr-number>`
   (pass `--strict-p2` for high-risk UI/remote changes). Do not reuse green results
   from an older push or merge while automated reviews (such as
   `chatgpt-codex-connector`) are still running or have unresolved P0/P1 findings.
2. Distinguish passed, running/queued, failed, skipped/cancelled, and required-but-
   missing checks. If required checks are still running, report that CI is pending
   rather than claiming completion.
3. For a failure or P0/P1 review finding, read the exact job output or review line
   before proposing a fix. Capture the command, error, measured value, baseline, or
   threshold that actually failed, then reproduce it locally where practical.
4. Fix the root cause. Do not default to weakening performance thresholds, updating
   baselines to hide a regression, deleting valid tests, or skipping a required
   check. Sweep sibling code for the same cause when the failure reveals a repeated
   pattern.
5. Run the failed check and the selected Harness acceptance locally, push the fix,
   then re-run `node scripts/harness/check-pr-ready.mjs <pr-number>` on the new HEAD.

Only report the PR/MR as complete when `check-pr-ready.mjs` passes on the current
HEAD (all required checks green and no unresolved P0/P1 findings), the user
explicitly accepts a pending run, or an external CI failure is documented as a
blocker with evidence. Include the PR/MR link, current commit, final CI state,
review disposition, local evidence, and any remaining running, skipped, or missing
checks.
