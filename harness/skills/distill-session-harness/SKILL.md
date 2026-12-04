---
name: distill-session-harness
description: Distill reusable engineering guards, verification tools, and recurring workflows from a completed agent session into existing repository Harness surfaces (Knowledge, Tool, Validate, Skills, and AGENTS.md). Use at the end of a multi-turn session where user corrections, silent regressions, or repeated checks revealed durable lessons.
---

# Distill a Session into Harness

Turn durable lessons from an agent session into repository assets at their exact owners. Follow [harness/DESIGN.md](../../DESIGN.md) for surface boundaries and Content Admission. Do not create a task log or a separate feedback store.

## When to Use

- The user corrected agent behavior or caught a missed verification step (for example, submitting synthetic previews instead of real-app screenshots).
- Debugging uncovered a non-obvious cross-layer invariant or silent failure boundary.
- A manual multi-step check was repeated and can become a small executable tool or validation rule.
- The user explicitly asks to distill a session into Skills, Knowledge, or Harness rules.

## Extract Reusable Signals

Review the session and keep only signals that will change future agent decisions:

| Signal type | Keep | Discard |
|---|---|---|
| User correction | Root cause + verifiable guard that prevents repeating the mistake | Apology, turn-by-turn narrative, one-off wording tweak |
| Bug / boundary fix | Implemented invariant, owning files, and regression test name | Temporary branch/PR numbers or intermediate failed attempts |
| Verification gap | Exact executable command, viewport/runtime preconditions, and pass criteria | Ad-hoc shell snippets that depend on local machine state |
| Recurring workflow | Stable multi-step protocol with clear trigger and done criteria | Single-use migration steps or feature-specific checklists |

## Route Each Signal to One Owner

Place every signal in the narrowest existing surface. Never duplicate the same rule across multiple layers.

| Signal | Destination |
|---|---|
| Implemented invariant, runtime contract, or named failure guard | Existing workspace `harness/knowledge/<topic>.md` |
| Repeatable check or real-app smoke script | Workspace `harness/tools/<script>.mjs` + binding in `harness/validate/validation.yaml` |
| Acceptance discipline or verification procedure | Existing workspace validation Skill (for example, `validate-canvas-change/SKILL.md`) |
| New recurring cross-workspace protocol | `harness/skills/<name>/SKILL.md` (only when existing skills cannot carry it) |
| High-signal always-on boundary or task route | Narrowest `AGENTS.md` (must pass Content Admission in `harness/DESIGN.md`) |

Product runtime skills under `.pulse-coder/skills/` are a separate layer for end-user agent sessions; do not mix repo harness protocols into them.

## Apply the Distillation

1. Read the target owner files first. Reuse existing sections and amend existing rules before adding new ones.
2. Verify every path, symbol, command, and test name against the current repository working tree. Never write speculative guards for unimplemented behavior.
3. Prefer an executable guard (unit test, governance test, or verification script) over prose alone. When a rule cannot run automatically in CI, bind it under `manual:` in `validation.yaml` and state the gap honestly.
4. Keep prose short, active, and concrete (ASD-STE100 style). Cite the enforcing test or tool next to each invariant.
5. Retire or update any existing guidance that the session's changes made obsolete.

## Verify

1. Run `node scripts/harness/check-harness.mjs` and confirm `harnessGaps: 0`.
2. Execute any new or modified verification tool end-to-end to prove it works against the current codebase.
3. Run `pnpm run lint` and any checks bound to the changed paths via `node scripts/harness/run-harness-check.mjs --level standard`.
4. Report the distilled items as a concise table mapping each session lesson to its owning file and verification result.
