import { asSchema, type FlexibleSchema, type Schema } from 'ai';

/**
 * Memoize AI SDK `asSchema()` conversion per schema object.
 *
 * Raw Zod schemas passed to `streamText` or `measureDeferredTokens` are
 * otherwise converted to JSON Schema from scratch on every agent-loop step.
 * AI SDK's returned `Schema` caches `.jsonSchema` internally and passes
 * `isSchema()` in O(1), while preserving `validate()` unchanged.
 */
const schemaCache = new WeakMap<object, Schema<unknown>>();

export function cachedAsSchema(inputSchema: unknown): Schema<unknown> {
  if (inputSchema && typeof inputSchema === 'object') {
    let cached = schemaCache.get(inputSchema);
    if (!cached) {
      cached = asSchema(inputSchema as FlexibleSchema<unknown>);
      schemaCache.set(inputSchema, cached);
    }
    return cached;
  }
  return asSchema(inputSchema as FlexibleSchema<unknown>);
}
