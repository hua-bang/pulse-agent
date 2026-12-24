import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { promises as fs } from 'fs';
import { ReadTool } from '../../tools/read';
import { truncateOutput } from '../../tools/utils';
import { MAX_TOOL_OUTPUT_LENGTH } from '../../config';

import {
  measurePayloadSize,
  offloadToolOutput,
  buildStub,
  type OffloadStore,
} from './offload';

describe('measurePayloadSize', () => {
  it('counts string lengths, ignoring JSON structural overhead', () => {
    expect(measurePayloadSize('abc')).toBe(3);
    // Only the string field counts; numbers/keys/braces do not.
    expect(measurePayloadSize({ content: 'abcd', totalLines: 999 })).toBe(4);
  });

  it('sums nested strings (arrays + objects)', () => {
    const value = { results: [{ content: 'aa' }, { content: 'bbb' }] };
    expect(measurePayloadSize(value)).toBe(5);
  });

  it('tolerates cycles', () => {
    const a: any = { s: 'x' };
    a.self = a;
    expect(measurePayloadSize(a)).toBe(1);
  });
});

describe('offloadToolOutput', () => {
  const dirs: string[] = [];
  const makeStore = (): { store: OffloadStore; dir: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'offload-test-'));
    dirs.push(dir);
    const store: OffloadStore = {
      dir,
      async write(fileName, content) {
        const filePath = join(dir, fileName);
        await fs.writeFile(filePath, content, 'utf-8');
        return filePath;
      },
    };
    return { store, dir };
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('leaves small outputs untouched', async () => {
    const { store } = makeStore();
    const res = await offloadToolOutput('small', { toolName: 'x', threshold: 100, store });
    expect(res).toBeNull();
  });

  it('offloads a large plain string and returns a stub pointing at the file', async () => {
    const { store } = makeStore();
    const big = 'A'.repeat(500);
    const res = await offloadToolOutput(big, { toolName: 'bash', threshold: 100, store });
    expect(res).not.toBeNull();
    expect(typeof res!.output).toBe('string');
    expect(res!.output).toContain('offloaded to disk');
    expect(res!.output).toContain(res!.path);
    // Full content is preserved losslessly on disk.
    expect(readFileSync(res!.path, 'utf-8')).toBe(big);
  });

  it('preserves object shape by replacing only the dominant string field', async () => {
    const { store } = makeStore();
    const output = { content: 'B'.repeat(500), totalLines: 42 };
    const res = await offloadToolOutput(output, { toolName: 'read', threshold: 100, store });
    expect(res).not.toBeNull();
    const out = res!.output as { content: string; totalLines: number };
    // Metadata survives; only the big field became a stub.
    expect(out.totalLines).toBe(42);
    expect(out.content).toContain('offloaded to disk');
    expect(readFileSync(res!.path, 'utf-8')).toBe('B'.repeat(500));
  });

  it('offloads whole object as JSON when no single field exceeds threshold', async () => {
    const { store } = makeStore();
    // Two medium fields: aggregate 120 > threshold 100, but neither alone > 100.
    const output = { a: 'a'.repeat(60), b: 'b'.repeat(60) };
    const res = await offloadToolOutput(output, { toolName: 'tavily', threshold: 100, store });
    expect(res).not.toBeNull();
    expect(typeof res!.output).toBe('string');
    expect(res!.path.endsWith('.json')).toBe(true);
    const persisted = JSON.parse(readFileSync(res!.path, 'utf-8'));
    expect(persisted).toEqual(output);
  });

  it.each([false, true])('preserves MCP content shape and error status (%s), with all original data on disk', async (isError) => {
    const { store } = makeStore();
    const output = {
      content: [{ type: 'image', data: 'X'.repeat(40000), mimeType: 'image/png' }],
      structuredContent: { result: 'S'.repeat(40000) },
      _meta: { resource: 'metadata' },
      isError,
    };
    const res = await offloadToolOutput(output, { toolName: 'mcp', threshold: 30000, store });
    expect(res!.output).toEqual({ content: [{ type: 'text', text: expect.stringContaining('offloaded to disk') }], isError });
    expect(measurePayloadSize(res!.output)).toBeLessThan(30000);
    expect(JSON.parse(readFileSync(res!.path, 'utf-8'))).toEqual(output);
    expect(output.content[0].type).toBe('image');
  });

  it('does not offload an already-capped read result at exactly the threshold', async () => {
    const { store } = makeStore();
    // read caps content at MAX_TOOL_OUTPUT_LENGTH; payload equals threshold, not over.
    const output = { content: 'C'.repeat(30_000), totalLines: 1 };
    const res = await offloadToolOutput(output, { toolName: 'read', threshold: 30_000, store });
    expect(res).toBeNull();
  });

  it('does not re-offload a real read of a long JSON line', async () => {
    const { store } = makeStore();
    const filePath = await store.write('long.json', JSON.stringify({ text: 'X'.repeat(40000) }));
    for (const range of [{}, { offset: 0, limit: 1 }]) {
      const output = await ReadTool.execute({ filePath, ...range });
      expect(output.content.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_LENGTH);
      expect(output.content).toContain('truncated');
      expect(await offloadToolOutput(output, { toolName: 'read', threshold: 30000, store })).toBeNull();
    }
  });

  it.each([30001, 39960, 129960, 1000000])('budgets the marker and reports exact omitted chars for %i chars', (length) => {
    const output = truncateOutput('H' + 'x'.repeat(length - 2) + 'T');
    expect(output.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_LENGTH);
    expect(output.startsWith('H')).toBe(true);
    expect(output.endsWith('T')).toBe(true);
    const match = output.match(/\n\n\.\.\. \[truncated (\d+) characters\] \.\.\.\n\n/)!;
    expect(Number(match[1])).toBe(length - (output.length - match[0].length));
  });

  it('preserves CodemodeResult envelope while offloading oversized output lines to txt', async () => {
    const { store } = makeStore();
    const calls = [{ id: 'p:1', parentToolCallId: 'p', name: 'canvas_read_node', status: 'succeeded', durationMs: 12 }];
    const output = { ok: true, output: ['A'.repeat(200), 'B'.repeat(200)], calls };
    const res = await offloadToolOutput(output, { toolName: 'codemode', threshold: 100, store });
    expect(res).not.toBeNull();
    expect(res!.path.endsWith('.txt')).toBe(true);
    expect(res!.output).toEqual({
      ok: true,
      output: [expect.stringContaining('offloaded to disk')],
      calls,
    });
    expect(readFileSync(res!.path, 'utf-8')).toBe(`${'A'.repeat(200)}\n${'B'.repeat(200)}`);
  });

  it('preserves CodemodeResult envelope while offloading oversized value to json', async () => {
    const { store } = makeStore();
    const calls = [{ id: 'p:1', parentToolCallId: 'p', name: 'query', status: 'succeeded' }];
    const output = { ok: true, output: ['summary'], value: { html: 'X'.repeat(400) }, calls };
    const res = await offloadToolOutput(output, { toolName: 'codemode', threshold: 100, store });
    expect(res).not.toBeNull();
    expect(res!.path.endsWith('.json')).toBe(true);
    expect(res!.output).toEqual({
      ok: true,
      output: [expect.stringContaining('offloaded to disk')],
      calls,
    });
    expect(JSON.parse(readFileSync(res!.path, 'utf-8'))).toEqual({
      output: ['summary'],
      value: { html: 'X'.repeat(400) },
    });
  });

  it('dedupes identical content to the same file name (content hash)', async () => {
    const { store } = makeStore();
    const big = 'D'.repeat(500);
    const first = await offloadToolOutput(big, { toolName: 'mcp', threshold: 100, store });
    const second = await offloadToolOutput(big, { toolName: 'mcp', threshold: 100, store });
    expect(first!.path).toBe(second!.path);
  });
});

describe('buildStub', () => {
  it('includes a head/tail preview and omission marker for large content', () => {
    const content = 'H'.repeat(1000) + 'MIDDLE' + 'T'.repeat(1000);
    const stub = buildStub({ toolName: 'x', content, filePath: '/tmp/x.txt', previewChars: 50 });
    expect(stub).toContain('chars omitted');
    expect(stub).toContain('/tmp/x.txt');
    expect(stub).not.toContain('MIDDLE');
  });
});
