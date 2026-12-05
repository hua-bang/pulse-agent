import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { cachedAsSchema } from './schema-cache.js';

describe('cachedAsSchema', () => {
  it('returns the same AI SDK Schema instance and jsonSchema for repeated Zod schema calls', async () => {
    const inputSchema = z.object({
      filePath: z.string(),
      limit: z.number().optional(),
    });

    const first = cachedAsSchema(inputSchema);
    const second = cachedAsSchema(inputSchema);

    expect(second).toBe(first);
    expect(second.jsonSchema).toBe(first.jsonSchema);
    expect(first.validate).toBeTypeOf('function');

    const ok = await first.validate!({ filePath: '/tmp/a.ts' });
    expect(ok.success).toBe(true);
    const bad = await first.validate!({ filePath: 123 });
    expect(bad.success).toBe(false);
  });

  it('passes an already-converted Schema through unchanged', () => {
    const inputSchema = z.object({ query: z.string() });
    const converted = cachedAsSchema(inputSchema);
    expect(cachedAsSchema(converted)).toBe(converted);
  });
});
