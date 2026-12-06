# AGENTS.md - apps/remote-server

> Local entry for `apps/remote-server`.
> Repository harness entry: `../../harness/README.md`.
> `CLAUDE.md` is a thin import shell of this file — edit here, never both.

## Module Positioning

`@pulse-coder/remote-server` is the optional HTTP runtime around `pulse-coder-engine`. It owns platform webhook ingress, internal automation routes, adapter streaming, shared engine/plugin wiring, remote session persistence, memory/worktree/vault context, Discord gateway startup, and local devtools observability.

Default mounted surface is defined in `src/server.ts`: `/health`, Feishu and Discord webhooks, `/internal/*`, `/api/devtools/*`, and static `/devtools/*`. Telegram and the generic Web chat/SSE API have source files but are not mounted by default.

**Local harness layout** — `harness/` is this workspace's repo-harness container (built 2026-07-11; before that it held only `validate/`):
- `harness/knowledge/` — `security-posture.md` (what an agent run / inbound request can reach, and where the trust boundaries actually are vs. where the docs claim), `core-lifecycle.md` (the webhook→answer trace + the proven invariants that hold it together), `known-defects.md` (confirmed-but-unfixed defects; the ProxyAgent bug is recorded as FIXED).
- `harness/tools/describe-remote-server.mjs` — static parity snapshot: env-var references ↔ `.env.example`, chat-command switch ↔ Discord passthrough, mounted routes. Run before touching env handling, the command router, or route mounts; exits non-zero on a NEW command missing from Discord passthrough.
- `harness/skills/` — safe-change procedures for the recurring extension shapes: `add-platform-adapter`, `add-chat-command`, `add-internal-route`.
- `harness/validate/validation.yaml` — path→check bindings for the repo runner.

> **Security note (2026-07-11):** the "signature-verified webhook flow" this
> file and `README.md` describe is TRUE for Discord (ED25519) but FALSE for
> Feishu — `FeishuAdapter.verifyRequest()` is a no-op `return true`, and the
> documented `FEISHU_ENCRYPT_KEY`/`FEISHU_VERIFICATION_TOKEN` are read
> nowhere. This is a real, unfixed vulnerability recorded (by owner decision:
> document, do not patch) in `harness/knowledge/security-posture.md §1`. Do
> not silently "clean it up" — it is an outward-facing security change with
> deliberate history.

## Progressive Reading Path

| Task | Read |
|---|---|
| Repository and harness context | `../../AGENTS.md`, `../../harness/README.md`, `../../harness/validate/validation.yaml` |
| Local runtime overview | `README.md`, `docs/runbook.md`, `docs/validation.md`, `harness/validate/validation.yaml` |
| Security posture / what an agent run can reach / trust boundaries | `harness/knowledge/security-posture.md` |
| Webhook lifecycle invariants (active-run guard, cancellation, clarification) | `harness/knowledge/core-lifecycle.md` |
| Confirmed-but-unfixed defects | `harness/knowledge/known-defects.md` |
| Current env / command / route registries | run `node harness/tools/describe-remote-server.mjs` (from this dir; `--json` for machines) |
| Add a platform adapter / chat command / internal route | `harness/skills/{add-platform-adapter,add-chat-command,add-internal-route}/SKILL.md` |
| Container deployment / isolating agent runs from the host | `deploy/docker/README.md`, `deploy/docker/compose.yml` |
| Package scripts and build shape | `package.json`, `tsup.config.ts`, `tsconfig.json` |
| Bootstrap and mounted routes | `src/index.ts`, `src/server.ts` |
| Webhook lifecycle | `src/core/dispatcher.ts`, `src/core/types.ts`, `src/core/active-run-store.ts`, `src/core/clarification-queue.ts` |
| Agent execution and run context | `src/core/agent-runner.ts`, `src/core/engine-singleton.ts` |
| Persistence and integrations | `src/core/session-store.ts`, `src/core/memory-integration.ts`, `src/core/worktree/integration.ts`, `src/core/vault/integration.ts`, `src/core/devtools.ts` |
| Slash commands | `src/core/chat-commands.ts`, `src/core/chat-commands/command-defs.ts`, `src/core/chat-commands/handlers/*` |
| Internal automation | `src/routes/internal.ts` |
| Platform behavior | Adapter contract is the four methods `verifyRequest`/`parseIncoming`/`ackRequest`/`createStreamHandle` (`src/core/types.ts`); `src/adapters/feishu/*`, `src/adapters/discord/*`, `src/routes/feishu.ts`, `src/routes/discord.ts` |
| Devtools API | `src/routes/devtools.ts`; `src/server.ts` serves `../devtools-web/dist` from the excluded auxiliary app (`DEVTOOLS_DIST_PATH` overrides). Do not delete that app. |
| Focused helper tests | `src/core/model-config.test.ts`, `src/core/attachments.test.ts`, `src/core/tools/analyze-image.test.ts` |

## Local Constraints

- Keep route handlers thin; delegate lifecycle work to dispatcher, runner, adapter, or service modules.
- Do not bypass platform signature verification, loopback checks, bearer-token checks, the sender allowlist (`src/core/sender-allowlist.ts`), or the per-`platformKey` active-run guard.
- Internal routes must remain loopback-only and protected by `INTERNAL_API_SECRET` in production.
- Stream user-visible output only through adapter `StreamHandle` callbacks; adapters own platform send/edit behavior.
- Keep mounted routes in `src/server.ts` and documented endpoints in sync. If a source route remains commented out, document it as implemented-but-not-mounted.
- Session, memory, worktree, vault, and devtools state live under user-level `~/.pulse-coder/*` paths. Do not treat `.pulse-coder/` repository config as harness source of truth.
- Runtime/API behavior changes should update `README.md`, `docs/runbook.md`, or validation docs when they change operator expectations.
- Never commit secrets or local runtime state.

## Common Commands

Run from the repository root unless noted.

```bash
pnpm --filter @pulse-coder/remote-server dev
pnpm --filter @pulse-coder/remote-server build
pnpm --filter @pulse-coder/remote-server start
```

`start` runs `dist/index.cjs`, so build first after source changes. PM2 helpers in `package.json` are operational commands, not default validation.

For docs-only changes, no build is required; check referenced paths and command names instead. `pnpm --filter @pulse-coder/remote-server test` runs the Vitest helper suites under `src/`; `pretest` builds `pulse-coder-plugin-kit` first so the `pulse-coder-plugin-kit/vault` import resolves.

## Validation Notes

- Default code checks: `pnpm --filter @pulse-coder/remote-server test`, then `pnpm --filter @pulse-coder/remote-server build`.
- Runtime smoke, when changing routes/dispatcher/runner/adapters and credentials are available: start `dev`, then call `/health`; for internal automation, also smoke `/internal/agent/run` from loopback with `INTERNAL_API_SECRET`.
- Escalate to engine, plugin-kit (its memory/langfuse modules included), or ACP checks when changes cross those integration boundaries.

## Key Files

- `src/index.ts`: initializes session, memory, worktree, vault, devtools, engine, Discord gateway, app server, and Discord commands.
- `src/server.ts`: Hono app factory and the source of truth for mounted HTTP routes.
- `src/core/dispatcher.ts`: signature-verified webhook flow, fast ack, slash-command handling, active-run guard, and streaming callbacks.
- `src/core/agent-runner.ts`: session lookup, attachment context, model override resolution, ACP fallback, engine run, compaction capture, and memory logging.
- `src/core/engine-singleton.ts`: shared engine plugins and remote custom tools.
- `src/routes/internal.ts`: loopback-only automation and Discord gateway internal endpoints.
- `src/routes/devtools.ts`: local devtools JSON API consumed by the optional `../devtools-web` UI.
