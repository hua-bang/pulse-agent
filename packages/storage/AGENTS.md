# AGENTS.md - packages/storage

This package owns host-neutral persistence contracts and local adapters shared
by Canvas, its CLI, and other hosts. Read the root AGENTS and harness/README.md.
Before planning storage work beyond a local fix, read the target and phase order
in the repo-root spec `harness/spec/unified-storage/README.md`.

## Boundaries

- Public repositories describe domain operations, revisions, and typed failures;
  never expose SQL, database handles, Electron, or driver types to consumers.
- SQLite is an adapter. Keep transaction callbacks internal and synchronous;
  public operations are asynchronous so remote adapters can implement them.
- A mutation's records, revision, and change notification commit together.
  Reject stale revisions instead of silently overwriting newer state. The change
  log is bounded; an expired cursor must fail, never silently skip changes.
- User workspace deletion uses `workspaces.trashBundle`; preserve records,
  current pointers, and file intents until explicit restoration. There is no
  permanent workspace delete. A bundle change that also changes the workspace
  manifest passes its manifest commit to the same call, so both commit in one
  transaction. Trashed reads are hidden and writes reject; restore must
  invalidate all pre-deletion revisions.
- Markdown and attachments remain files. Persisted content snapshots and indexes
  are not independent editable copies of their source files.
- Preserve unknown node and plugin payload fields during migration and round trips; startup migrates divergent v1 node copies rather than aborting (`src/local.ts`).
- Workspace file IO is version-addressed through `src/workspace-files.ts` (local
  adapter `src/local-workspace-files.ts`); every write takes an
  `expectedVersion` condition and rejects with `revision_conflict`.
- Remote storage (`src/remote.ts`, HTTP adapter for the VPS daemon) implements
  the same domain contracts and cursor semantics; never add behavior only the
  local adapter honors.
- Tests use temporary databases and fixture files, never user runtime directories.
- Keep schema migration, integrity checks, and consistent backups in the adapter;
  hosts own when a legacy store is imported and switched over.

## Validation

Use `harness/validate/validation.yaml`. Public contract changes require Canvas
and canvas-cli consumer checks through the root validation overlay.
