import type { ModelMessage } from 'ai';

/**
 * Flat per-attachment cost. Providers bill images/files by dimensions or
 * pages, not by base64 length, so counting the encoded payload as text
 * overestimates by orders of magnitude.
 */
const MEDIA_PART_TOKENS = 1600;

const safeStringify = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
};

/**
 * ASCII runs average about four characters per token; CJK and other
 * non-ASCII text is close to one token per character. Counting both at four
 * characters per token underestimated Chinese history by roughly 3-4x.
 */
export function estimateTextTokens(text: string): number {
  let ascii = 0;
  let wide = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) < 0x80) ascii++;
    else wide++;
  }
  return Math.ceil(ascii / 4 + wide);
}

function estimateToolOutputTokens(output: unknown): number {
  if (!output || typeof output !== 'object') return estimateTextTokens(safeStringify(output));
  const typed = output as { type?: string; value?: unknown };
  if ((typed.type === 'text' || typed.type === 'error-text') && typeof typed.value === 'string') {
    return estimateTextTokens(typed.value);
  }
  if (typed.type === 'content' && Array.isArray(typed.value)) {
    return typed.value.reduce<number>((sum, item) => sum + estimatePartTokens(item), 0);
  }
  return estimateTextTokens(safeStringify(typed.value ?? output));
}

interface PartTokenCacheEntry {
  type: unknown;
  text: unknown;
  toolName: unknown;
  input: unknown;
  output: unknown;
  outputType: unknown;
  outputValue: unknown;
  tokens: number;
}

const partTokenCache = new WeakMap<object, PartTokenCacheEntry>();
const stringMessageTokenCache = new WeakMap<object, { content: string; tokens: number }>();

function estimatePartTokens(part: unknown): number {
  if (!part || typeof part !== 'object') return estimateTextTokens(safeStringify(part));
  const typed = part as Record<string, unknown>;
  const outputObj = typed.output && typeof typed.output === 'object'
    ? (typed.output as { type?: unknown; value?: unknown })
    : undefined;
  const cached = partTokenCache.get(part);
  if (
    cached
    && cached.type === typed.type
    && cached.text === typed.text
    && cached.toolName === typed.toolName
    && cached.input === typed.input
    && cached.output === typed.output
    && cached.outputType === outputObj?.type
    && cached.outputValue === outputObj?.value
  ) {
    return cached.tokens;
  }

  let tokens: number;
  switch (typed.type) {
    case 'text':
    case 'reasoning':
      tokens = estimateTextTokens(String(typed.text ?? ''));
      break;
    case 'image':
    case 'file':
    case 'media':
    case 'image-data':
    case 'file-data':
    case 'image-url':
    case 'file-url':
      tokens = MEDIA_PART_TOKENS;
      break;
    case 'tool-call':
      tokens = estimateTextTokens(`${String(typed.toolName ?? '')}${safeStringify(typed.input)}`);
      break;
    case 'tool-result':
      tokens = estimateTextTokens(String(typed.toolName ?? '')) + estimateToolOutputTokens(typed.output);
      break;
    default:
      tokens = estimateTextTokens(safeStringify(part));
      break;
  }

  partTokenCache.set(part, {
    type: typed.type,
    text: typed.text,
    toolName: typed.toolName,
    input: typed.input,
    output: typed.output,
    outputType: outputObj?.type,
    outputValue: outputObj?.value,
    tokens,
  });
  return tokens;
}

export function estimateMessageTokens(message: ModelMessage): number {
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') {
    const cached = stringMessageTokenCache.get(message);
    if (cached && cached.content === content) {
      return cached.tokens;
    }
    const tokens = estimateTextTokens(content) + 4;
    stringMessageTokenCache.set(message, { content, tokens });
    return tokens;
  }
  if (Array.isArray(content)) {
    let body = 0;
    for (let i = 0; i < content.length; i++) {
      body += estimatePartTokens(content[i]);
    }
    // Role and framing overhead per message.
    return body + 4;
  }
  return estimateTextTokens(safeStringify(content)) + 4;
}

export function estimateTokens(messages: ModelMessage[]): number {
  let total = 0;
  for (let i = 0; i < messages.length; i++) {
    total += estimateMessageTokens(messages[i]);
  }
  return total;
}
