import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BuiltinTools } from '../../tools/index.js';

// Legacy built-in tools not yet classified in plan-mode KNOWN_TOOL_META.
// New built-in tools must be explicitly classified in KNOWN_TOOL_META rather than added here.
const LEGACY_UNCLASSIFIED_BUILTIN_TOOLS = new Set([
  'tavily_extract',
  'tavily_crawl',
  'tavily_map',
  'deferred_demo',
]);

describe('plan-mode KNOWN_TOOL_META parity', () => {
  it('classifies every non-legacy BuiltinTools entry in KNOWN_TOOL_META', () => {
    const planModePath = path.join(process.cwd(), 'src/built-in/plan-mode-plugin/index.ts');
    const source = fs.readFileSync(planModePath, 'utf8');
    const blockMatch = source.match(/const KNOWN_TOOL_META:[^=]+=\s*\{([\s\S]*?)\n\};/);
    expect(blockMatch).toBeTruthy();

    const classifiedKeys = new Set(
      [...blockMatch![1].matchAll(/^\s{2}([a-zA-Z0-9_]+)\s*:\s*\{/gm)].map((match) => match[1]),
    );

    const missing = BuiltinTools.map((tool) => tool.name).filter(
      (name) => !classifiedKeys.has(name) && !LEGACY_UNCLASSIFIED_BUILTIN_TOOLS.has(name),
    );
    expect(missing).toEqual([]);
  });
});
