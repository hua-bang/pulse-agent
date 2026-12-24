import { createHash } from 'crypto';

/**
 * Pure offloading logic, decoupled from the filesystem so it can be unit-tested.
 * The plugin wires a real `fs/promises`-backed {@link OffloadStore}; tests pass
 * an in-memory one.
 */

export interface OffloadStore {
  /** Absolute directory offloaded files live under. Used only for messaging. */
  dir: string;
  /**
   * Persist `content` under `fileName`. Implementations SHOULD be idempotent:
   * skip the write when a file with identical content already exists (the file
   * name is a content hash, so same name ⇒ same bytes). Never throw on a
   * best-effort basis — return the absolute path that was (or would be) written.
   */
  write(fileName: string, content: string): Promise<string>;
}

export interface OffloadOptions {
  toolName: string;
  threshold: number;
  store: OffloadStore;
  /** Chars kept from the head and from the tail in the inline preview. */
  previewChars?: number;
}

export interface OffloadResult {
  /** The value to hand back to the model in place of the original output. */
  output: unknown;
  /** Absolute path the full output was written to. */
  path: string;
  /** Textual payload size of the original output. */
  payloadSize: number;
}

const DEFAULT_PREVIEW_CHARS = 800;

/**
 * Sum of the lengths of every string reachable in `value`. This is the amount of
 * text that actually lands in the model's context — JSON structural characters
 * (braces, keys, commas) are ignored so a normal, already-capped tool result
 * isn't offloaded just because of wrapper overhead.
 */
export function measurePayloadSize(value: unknown, seen?: Set<object>): number {
  if (typeof value === 'string') return value.length;
  if (!value || typeof value !== 'object') return 0;
  const visited = seen ?? new Set<object>();
  if (visited.has(value)) return 0;
  visited.add(value);
  let total = 0;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      total += measurePayloadSize(value[i], visited);
    }
    return total;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (Object.hasOwn(record, key)) {
      total += measurePayloadSize(record[key], visited);
    }
  }
  return total;
}

/** Finds the top-level own string field with the greatest length, if any. */
function findLargestTopLevelStringField(
  obj: Record<string, unknown>,
): { key: string; value: string } | null {
  let best: { key: string; value: string } | null = null;
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string' && (!best || value.length > best.value.length)) {
      best = { key, value };
    }
  }
  return best;
}

function sanitizeToolName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'tool';
}

function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

/**
 * Builds the compact stub string that replaces a large payload. Contains a
 * head/tail preview plus the absolute path and instructions on how to read the
 * rest on demand.
 */
export function buildStub(params: {
  toolName: string;
  content: string;
  filePath: string;
  previewChars: number;
}): string {
  const { toolName, content, filePath, previewChars } = params;
  const chars = content.length;
  const lines = content.split('\n').length;

  let previewBlock: string;
  if (chars <= previewChars * 2) {
    previewBlock = content;
  } else {
    const head = content.slice(0, previewChars);
    const tail = content.slice(-previewChars);
    const omitted = chars - previewChars * 2;
    previewBlock = `${head}\n\n…[${formatCount(omitted)} chars omitted]…\n\n${tail}`;
  }

  return [
    `⚠️ Large \`${toolName}\` output offloaded to disk (${formatCount(chars)} chars / ${formatCount(lines)} lines). The full result is NOT in context.`,
    '',
    'Preview (head + tail):',
    previewBlock,
    '',
    `Full output saved to: ${filePath}`,
    'To inspect the rest, use the `read` tool with this filePath (plus offset/limit) or `grep` to search it. Do not read the whole file at once.',
  ].join('\n');
}

/**
 * Offloads `output` to disk when its textual payload exceeds `threshold`.
 * Returns `null` (no change) when the output is small enough to keep inline.
 *
 * Shape preservation: when the output is an object dominated by a single
 * top-level string field (e.g. `read` → `{ content, totalLines }`), only that
 * field is replaced with the stub so metadata survives. Otherwise (plain string,
 * array, or many medium fields) the whole value is serialized to disk and the
 * output becomes the stub string. MCP content envelopes remain content envelopes
 * so their SDK toModelOutput converter can still consume the result; the full
 * envelope (including structuredContent and metadata) is preserved on disk.
 */
export async function offloadToolOutput(
  output: unknown,
  opts: OffloadOptions,
): Promise<OffloadResult | null> {
  const { toolName, threshold, store } = opts;
  const previewChars = opts.previewChars ?? DEFAULT_PREVIEW_CHARS;

  const payloadSize = measurePayloadSize(output);
  if (payloadSize <= threshold) return null;

  const safeName = sanitizeToolName(toolName);

  // MCP tools retain their SDK toModelOutput converter after afterToolCall.
  // Replacing the envelope with a string makes that converter throw on
  // `'content' in result` during stream finalization, after UI tool completion.
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    if (Array.isArray(record.content) && record.content.every(
      (part) => part && typeof part === 'object' && typeof part.type === 'string',
    )) {
      const json = JSON.stringify(output, null, 2);
      const filePath = await store.write(`${safeName}-${contentHash(json)}.json`, json);
      const stub = buildStub({ toolName, content: json, filePath, previewChars });
      return {
        output: {
          content: [{ type: 'text', text: stub }],
          ...(typeof record.isError === 'boolean' ? { isError: record.isError } : {}),
        },
        path: filePath,
        payloadSize,
      };
    }

    // Codemode results carry structured `calls` metadata used by host UIs.
    // Preserve `{ ok, calls, error }` while offloading the oversized `output`
    // and/or `value` payload to disk.
    if (
      typeof record.ok === 'boolean' &&
      Array.isArray(record.output) &&
      record.output.every((line) => typeof line === 'string') &&
      Array.isArray(record.calls)
    ) {
      const hasValue = record.value !== undefined;
      const content = hasValue
        ? JSON.stringify({ output: record.output, value: record.value }, null, 2)
        : record.output.join('\n');
      const ext = hasValue ? 'json' : 'txt';
      const filePath = await store.write(`${safeName}-${contentHash(content)}.${ext}`, content);
      const stub = buildStub({ toolName, content, filePath, previewChars });
      const next: Record<string, unknown> = {
        ok: record.ok,
        output: [stub],
        calls: record.calls,
      };
      if (typeof record.error === 'string') next.error = record.error;
      return { output: next, path: filePath, payloadSize };
    }
  }

  // Case 1: object with one dominant, over-threshold top-level string field.
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    const largest = findLargestTopLevelStringField(record);
    if (largest && largest.value.length > threshold) {
      const fileName = `${safeName}-${contentHash(largest.value)}.txt`;
      const filePath = await store.write(fileName, largest.value);
      const stub = buildStub({ toolName, content: largest.value, filePath, previewChars });
      return {
        output: { ...record, [largest.key]: stub },
        path: filePath,
        payloadSize,
      };
    }
  }

  // Case 2: plain string.
  if (typeof output === 'string') {
    const fileName = `${safeName}-${contentHash(output)}.txt`;
    const filePath = await store.write(fileName, output);
    const stub = buildStub({ toolName, content: output, filePath, previewChars });
    return { output: stub, path: filePath, payloadSize };
  }

  // Case 3: array / many-field object — serialize the whole thing as JSON.
  const json = JSON.stringify(output, null, 2);
  const fileName = `${safeName}-${contentHash(json)}.json`;
  const filePath = await store.write(fileName, json);
  const stub = buildStub({ toolName, content: json, filePath, previewChars });
  return { output: stub, path: filePath, payloadSize };
}
