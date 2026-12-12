/** Count-only adapters. No identity assertions, pricing, SDK objects or content are retained. */
export type TokenUsageSource = 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini' | 'ollama' | 'mcp' | 'otel';
export interface TokenCounts {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  cachedInputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}

type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Fields : undefined;
const own = (o: Fields | undefined, k: string): unknown => o && Object.hasOwn(o, k) ? o[k] : undefined;
const nested = (o: Fields | undefined, k: string) => fields(own(o, k));
const count = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? (v === 0 ? 0 : v) : null;
const at = (o: Fields | undefined, k: string) => count(own(o, k));
const sum = (a: number | null, b: number | null) => a === null || b === null ? null : count(a + b);
const subset = (n: number | null, total: number | null) => n !== null && total !== null && n > total ? null : n;

function inclusive(
  input: number | null,
  output: number | null,
  total: number | null,
  reasoning: number | null = null,
  cached: number | null = null,
  read: number | null = null,
  write: number | null = null,
): TokenCounts {
  // A contradictory provider total is unknown; do not silently replace it with a derived figure.
  if (total !== null && ((input !== null && total < input) || (output !== null && total < output) ||
    (input !== null && output !== null && (sum(input, output) === null || total < input + output)))) total = null;
  return {
    inputTokens: input, outputTokens: output, totalTokens: total,
    reasoningTokens: subset(reasoning, output), cachedInputTokens: subset(cached, input),
    cacheReadTokens: subset(read, input), cacheWriteTokens: subset(write, input),
  };
}

// A source may omit optional categories entirely. Preserve null in the category, but do not
// include a malformed category in a derived subtotal (e.g. negative cache-write usage).
function withOptional(base: number | null, ...parts: unknown[]): number | null {
  for (const p of parts) if (p !== undefined && p !== null) base = sum(base, count(p));
  return base;
}

function primaryTotal(u: Fields | undefined, k: string, a: number | null, b: number | null) {
  const value = own(u, k);
  return value === undefined ? sum(a, b) : count(value);
}

function wrapper(u: Fields | undefined, key: string): Fields | undefined {
  return own(u, key) === undefined ? u : nested(u, key);
}

/** Normalize one reported usage object (or a known vendor envelope). Never add subset counters to totals. */
export function normalizeTokenUsage(source: TokenUsageSource, raw: unknown): TokenCounts {
  const r = fields(raw);
  switch (source) {
    case 'openai-chat':
    case 'openai-responses': {
      const chat = source === 'openai-chat';
      const u = wrapper(nested(r, 'response') ?? r, 'usage');
      const inputKey = chat ? 'prompt_tokens' : 'input_tokens';
      const outputKey = chat ? 'completion_tokens' : 'output_tokens';
      const input = at(u, inputKey), output = at(u, outputKey);
      const detail = nested(u, inputKey + '_details');
      // DeepSeek Chat reports the same subset using a legacy top-level alias.
      // If both are present they must agree; cache misses are not writes.
      const current = own(detail, 'cached_tokens');
      const legacy = chat ? own(u, 'prompt_cache_hit_tokens') : undefined;
      const cached = current !== undefined && legacy !== undefined && count(current) !== count(legacy)
        ? null : count(current === undefined ? legacy : current);
      return inclusive(input, output, primaryTotal(u, 'total_tokens', input, output),
        at(nested(u, outputKey + '_details'), 'reasoning_tokens'), cached, cached, at(detail, 'cache_write_tokens'));
    }
    case 'anthropic': {
      const u = wrapper(nested(r, 'message') ?? r, 'usage');
      const read = own(u, 'cache_read_input_tokens'), write = own(u, 'cache_creation_input_tokens');
      const input = withOptional(at(u, 'input_tokens'), read, write);
      const output = at(u, 'output_tokens');
      return inclusive(input, output, sum(input, output), null, count(read), count(read), count(write));
    }
    case 'gemini': {
      const u = wrapper(r, 'usageMetadata');
      const thought = own(u, 'thoughtsTokenCount');
      const input = withOptional(at(u, 'promptTokenCount'), own(u, 'toolUsePromptTokenCount'));
      const output = withOptional(at(u, 'candidatesTokenCount'), thought);
      const cached = at(u, 'cachedContentTokenCount');
      return inclusive(input, output, primaryTotal(u, 'totalTokenCount', input, output), count(thought), cached, cached);
    }
    case 'ollama': {
      const input = at(r, 'prompt_eval_count'), output = at(r, 'eval_count');
      return inclusive(input, output, sum(input, output));
    }
    case 'otel': {
      // The transport decodes and scopes the span; this accepts its flat GenAI attribute map.
      const u = wrapper(r, 'attributes');
      const input = at(u, 'gen_ai.usage.input_tokens'), output = at(u, 'gen_ai.usage.output_tokens');
      const read = at(u, 'gen_ai.usage.cache_read.input_tokens');
      return inclusive(input, output, sum(input, output), at(u, 'gen_ai.usage.reasoning.output_tokens'),
        read, read, at(u, 'gen_ai.usage.cache_creation.input_tokens'));
    }
    case 'mcp': {
      // MCP tool usage is a convention, not a standardized provider or billing assertion.
      const meta = nested(r, '_meta');
      const u = nested(meta, 'usage') ?? nested(meta, 'llm/usage') ?? nested(r, 'usage') ??
        nested(nested(r, 'structuredContent'), 'usage') ?? r;
      const alias = (...keys: string[]) => {
        for (const key of keys) {
          const v = own(u, key);
          if (v !== undefined) return count(v);
        }
        return null;
      };
      const input = alias('inputTokens', 'input_tokens', 'prompt_tokens');
      const output = alias('outputTokens', 'output_tokens', 'completion_tokens');
      const reportedTotal = own(u, 'totalTokens') ?? own(u, 'total_tokens');
      return inclusive(input, output, reportedTotal === undefined ? sum(input, output) : count(reportedTotal),
        alias('reasoningTokens', 'reasoning_tokens'), alias('cachedInputTokens', 'cached_input_tokens'),
        alias('cacheReadTokens', 'cache_read_tokens'), alias('cacheWriteTokens', 'cache_write_tokens'));
    }
  }
}

const KEYS = ['inputTokens', 'outputTokens', 'reasoningTokens', 'cachedInputTokens',
  'cacheReadTokens', 'cacheWriteTokens'] as const satisfies readonly (keyof TokenCounts)[];

/**
 * An attempt-local accumulator for a trusted, already-framed usage-only stream.
 * It knows no vendor event framing or retry semantics. The caller must supply a
 * stable zero-based sequence and a fresh instance per attempt. It keeps six counters,
 * one sequence and a terminal flag, regardless of stream length.
 */
export class TokenCountStream {
  private positions = 0;
  private result: 'complete' | 'incomplete' | undefined;
  private counts: TokenCounts = inclusive(null, null, null);
  private gap = false;

  constructor(private readonly mode: 'cumulative' | 'delta') {}

  add(sequence: number, patch: unknown): 'accepted' | 'duplicate' | 'invalid' {
    if (this.result || !Number.isSafeInteger(sequence) || sequence < 0 || sequence >= Number.MAX_SAFE_INTEGER) return 'invalid';
    if (sequence < this.positions) return 'duplicate';
    const raw = fields(patch);
    if (!raw) return 'invalid';
    const candidate = { ...this.counts };
    let observed = false;
    for (const k of KEYS) {
      const v = own(raw, k);
      if (v === null || v === undefined) continue;
      const n = count(v);
      if (n === null) return 'invalid';
      const previous = candidate[k];
      const next = this.mode === 'delta' && previous !== null ? sum(previous, n) : n;
      if (next === null || (this.mode === 'cumulative' && previous !== null && previous > next)) return 'invalid';
      candidate[k] = next;
      observed = true;
    }
    if (!observed || subset(candidate.reasoningTokens, candidate.outputTokens) !== candidate.reasoningTokens ||
      [candidate.cachedInputTokens, candidate.cacheReadTokens, candidate.cacheWriteTokens]
        .some(v => subset(v, candidate.inputTokens) !== v)) return 'invalid';
    candidate.totalTokens = sum(candidate.inputTokens, candidate.outputTokens);
    if (candidate.totalTokens === null && candidate.inputTokens !== null && candidate.outputTokens !== null) return 'invalid';
    this.gap ||= this.mode === 'delta' && sequence > this.positions;
    this.positions = sequence + 1;
    this.counts = candidate;
    return 'accepted';
  }

  finish(finalUsage: boolean): { counts: TokenCounts; completeness: 'complete' | 'incomplete' } {
    this.result ??= finalUsage && !this.gap && this.counts.totalTokens !== null ? 'complete' : 'incomplete';
    return { counts: { ...this.counts }, completeness: this.result };
  }
}
