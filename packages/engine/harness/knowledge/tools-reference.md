# Built-in Tools Reference

The default tool set every host inherits (unless overridden). Verified against `src/tools/*`; shared limits live in `src/config/index.ts`.

## Assembly

`tools/index.ts`: `BuiltinTools` is a readonly tuple of 13 tools; `BuiltinToolsMap` keys by each tool's runtime `name`; `getFinalToolsMap(custom)` spreads custom over built-ins — same-name custom tools silently win. `deferDemoTool` is in the array/map but NOT in the named-export block. A commented-out `SkillTool` import marks a planned-but-unwired tool.

## Reference Cards

- **read** — `filePath`, `offset?` (0-based), `limit?`. Whole file without offset/limit; otherwise `"  N→line"` numbering (1-based). Truncated output. Throws on missing file, directory (points to `ls`), binary content (a NUL byte in the first 8 KB), out-of-range offset. Async fs. Dedup-wrapped by the loop.
- **write** — `filePath`, `content`. `mkdir -p` then overwrite, always (async fs). Returns `{success, created, bytes}`. No truncation; fs errors propagate.
- **edit** — `filePath`, `oldString`, `newString`, `replaceAll?`. Default mode requires an exact AND unique match ("old_string is not unique…" otherwise); `replaceAll` replaces every occurrence. Returns replacement count + 200-char context preview around the first replacement (async fs).
- **grep** — runs `rg` via async `execFile` with an argument array (no shell, non-blocking; previously `execSync` (`shell:/bin/bash`) with a built shell string whose arguments were quoted only when they contained space/`$`/`*`, so a pattern like `x;touch /tmp/pwned` reached the shell unescaped — command injection plus event-loop blocking; `src/tools/grep.test.ts` pins that the injecting pattern does not execute). `outputMode` files_with_matches/count/content, `-i`, `-U`, glob/type filters; `offset/headLimit` applied in-process. rg exit 1 = "(no matches found)"; other failures throw with stderr. When `rg` is missing, falls back to GNU `grep` through the same async `execFile` path (`src/tools/grep.ts`).
- **ls** — `path?` (default `.`). Async `readdir`, names only, no recursion/stats. Dedup-wrapped by the loop.
- **bash** — `command`, `timeout?` (default 120 000 ms, max 600 000, out-of-range throws), `cwd?`. Async `spawn` on `/bin/bash`; stdout/stderr capped at 10 MB each (pipe keeps draining, excess dropped with a truncation note). On POSIX the shell owns a detached process group, so timeout or `abortSignal` sends `SIGTERM` and then `SIGKILL` after 2 000 ms to the full descendant tree; Windows falls back to the direct child. Never throws for command failure — reports `{output, error?, exitCode}`.
- **tavily / tavily_extract / tavily_crawl / tavily_map** — shared `tavilyPost`: `TAVILY_API_KEY` required (throws), `TAVILY_API_BASE_URL` default `https://api.tavily.com`, optional project header. Per-call timeout default 120 000 ms, clamped 1–600 000. `tavily` (search) loads immediately; the other three are `defer_loading: true` (Canvas loads `tavily_extract` eagerly through its tool policy). `tavily` defaults to `search_depth: "basic"` and 5 results, and passes the optional `searchDepth`, `topic`, `timeRange`, `includeDomains`, and `excludeDomains`; results carry `publishedDate` when Tavily returns one (mostly `topic: "news"`). Guard: `src/tools/tavily.test.ts`. Non-OK HTTP throws with parsed detail.
- **generate_image** — `defer_loading: true`. Providers: openai (`images` / `responses` / `responses_stream` / `auto` via `OPENAI_IMAGE_API_MODE`, default `responses`) and gemini (`GEMINI_API_KEY`, v1beta or Vertex by base URL). `auto` tries images then FALLS BACK to responses on any error, embedding the prior error in the final message. Writes the image under `.pulse-coder/generated-images/` by default; localhost endpoints bypass the env proxy via a local undici Agent. Timeout default 300 000 ms (`OPENAI_IMAGE_TIMEOUT_MS`).
- **clarify** — `question`, `context?`, `defaultAnswer?`, `timeout?` (default `CLARIFICATION_TIMEOUT` = 300 000 ms, env-overridable). Requires `ToolExecutionContext.onClarificationRequest` (throws without it). Races callback vs timeout; on timeout returns `{answer: defaultAnswer, timedOut: true}` if a default exists, else rethrows.
- **deferred_demo** — `defer_loading: true` demo echo; exercises the deferred-tool mechanism, no I/O.

## Cross-Cutting

- Built-in `edit` and `write` share an in-memory queue per resolved file path (`src/tools/utils.ts`). The queue covers the complete read/check/modify/write operation, including write's existence check and parent creation. Distinct paths can proceed concurrently. Failures release the queue. Keys use `realpath`; a missing target uses its nearest existing real ancestor plus the missing suffix. This coordinates stable file and directory symlinks and relative/absolute aliases. `src/tools/file-mutation.test.ts` holds a snapshot to prove that two successful edits retain both changes, and checks mixed edit/write calls, failure recovery, and independent files.
- This queue belongs to one loaded engine module instance. It is not a cross-process lock or a filesystem transaction. Shell commands, plugins with their own file writes, other engine copies/workers, and external editors do not join it. Hard-link aliases, dangling symlinks, and path/symlink replacement during an operation are outside its identity guarantee. `write` still intentionally replaces all content in queue order; the queue does not merge conflicting intent or make disk writes atomic.

- **No `*Sync` filesystem or process call anywhere in `src/tools/*`**, enforced by `src/tools/file-tools.test.ts` (it scans the non-comment source). History: `read`/`edit`/`write`/`ls` stayed on `*Sync` fs after the bash fix while this rule already claimed none existed. The engine runs on GUI main threads (Electron hosts): the `bash` tool's original `execSync` froze the `canvas-workspace` UI outright. Two wrong-root-cause fixes (a pulse-sandbox interrupt, PTY coalescing) were reverted before the real blocking call was found — confirm the actual blocking call before patching adjacent paths. From the same async rewrite: decode collected raw `Buffer`s once at the end, never per pipe chunk — per-chunk decoding corrupted multi-byte CJK output.
- `ToolExecutionContext`: `onClarificationRequest?`, `abortSignal?`, `runContext?`, `toolCallId?`, `nestedTools?`, `llm?` — all optional; among built-ins `bash` and `clarify` consume it, and sub-agent tools use `nestedTools`, `llm`, `abortSignal` and `runContext`.
- `defer_loading` / `deferLoading` (both casings honored by the tool-search plugin's filters) hides a tool UNTIL tool-search loads it — but only when the plugin is in defer mode. With the default `PULSE_CODER_TOOL_SEARCH_THRESHOLD=10` (percent of `CONTEXT_WINDOW_TOKENS`), deferred schemas totalling below the threshold load ALL upfront, so `defer_loading` tools are directly visible and the search tools are not exposed.
- `truncateOutput` (`utils.ts`): caps at `MAX_TOOL_OUTPUT_LENGTH` = 30 000 chars, keeping head + tail and inserting `... [truncated N characters] ...` in the middle — never a blind cutoff. Used by read/edit/grep/bash and all Tavily tools.
- The loop wraps `read`/`ls` with access dedup for the lifetime of one `loop()` call — a soft "already accessed" note on a repeat of the same path AND range, not a block. A `write`/`edit` of a path clears its entries, so re-reading changed content carries no note (`src/core/loop.test.ts`).

### Ordinary tool suitability

Host allowlists remain explicit; composability is separate from permission to
perform a side effect. Existing Engine tools were checked for result shape and
interaction requirements:

| Tools | Recommendation |
|---|---|
| `read`, `grep`, `ls`, `deferred_demo` | Suitable for script reads and aggregation. |
| `tavily`, `tavily_extract`, `tavily_crawl`, `tavily_map` | Suitable data results; network requests do not consistently honor the outer AbortSignal. |
| `write`, `edit`, `bash` | Callable with existing host approvals; shell execution honors cancellation. Do not grant automatically with query tools. |
| `generate_image` | Structured file result is callable; long request timeout and cancellation need host consideration. |
| `clarify` | Keep direct: human interaction can outlast the script deadline. |

For Canvas, read/search/list/count and DOM/page readers are good allowlist
candidates. Node/edge/artifact/memory mutations can compose when host approval is
preserved. Many Canvas tools return JSON strings; scripts must parse those
strings before accessing fields. Keep human questions, streamed visual rendering,
and launching/messaging other agents direct until their interaction and completion
contracts support nested calls. Creating a terminal node returns creation status,
not completed command output; terminal execution currently lacks abort propagation.
MCP App tools register with `codemode: false`: Codemode returns JSON/text only
and cannot create the App instance or UI card, so they stay direct-only.
The default 60-second script budget includes approvals and tools; a host's
300-second approval wait is not guaranteed to finish within it.
