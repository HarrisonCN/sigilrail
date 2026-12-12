import { describe, expect, it } from 'vitest';
import { normalizeTokenUsage, TokenCountStream } from '../src/observability/token-normalize.js';

describe('count-only token adapters', () => {
  it('handles the OpenAI terminal chunk without adding cache or reasoning to totals', () => {
    expect(normalizeTokenUsage('openai-chat', { choices: [], usage: {
      prompt_tokens: 90, completion_tokens: 30, total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 48 }, completion_tokens_details: { reasoning_tokens: 9 },
    } })).toEqual({ inputTokens: 90, outputTokens: 30, totalTokens: 120, reasoningTokens: 9,
      cachedInputTokens: 48, cacheReadTokens: 48, cacheWriteTokens: null });
    expect(normalizeTokenUsage('openai-responses', { response: { status: 'failed', usage: {
      input_tokens: 90, output_tokens: 16, total_tokens: 106, input_tokens_details: {
        cached_tokens: 10, cache_write_tokens: 20, cache_write_tokens_details: { ttl_30m_tokens: 20 },
      }, output_tokens_details: { reasoning_tokens: 4 },
    } } })).toMatchObject({ totalTokens: 106, reasoningTokens: 4, cachedInputTokens: 10, cacheWriteTokens: 20 });
  });

  it('supports OpenRouter and DeepSeek Chat counters without treating cache misses as writes', () => {
    expect(normalizeTokenUsage('openai-chat', { usage: { prompt_tokens: 11, completion_tokens: 2,
      prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 7 }, cost: 0.01,
    } })).toMatchObject({ totalTokens: 13, cacheReadTokens: 3, cacheWriteTokens: 7 });
    expect(normalizeTokenUsage('openai-chat', { usage: { prompt_tokens: 12, completion_tokens: 3,
      prompt_cache_hit_tokens: 7, prompt_cache_miss_tokens: 5,
    } })).toMatchObject({ totalTokens: 15, cacheReadTokens: 7, cacheWriteTokens: null });
    expect(normalizeTokenUsage('openai-chat', { usage: { prompt_tokens: 12,
      prompt_tokens_details: { cached_tokens: 3 }, prompt_cache_hit_tokens: 7,
    } }).cacheReadTokens).toBeNull();
  });

  it('adds Anthropic distinct input categories and excludes redundant cache-write details', () => {
    expect(normalizeTokenUsage('anthropic', { usage: { input_tokens: 80, output_tokens: 20,
      cache_read_input_tokens: 40, cache_creation_input_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 5 },
    } })).toMatchObject({ inputTokens: 125, outputTokens: 20, totalTokens: 145, cacheReadTokens: 40, cacheWriteTokens: 5 });
    expect(normalizeTokenUsage('anthropic', { message: { usage: { input_tokens: 10, cache_read_input_tokens: 0 } } }))
      .toMatchObject({ inputTokens: 10, outputTokens: null, totalTokens: null, cacheReadTokens: 0, cacheWriteTokens: null });
  });

  it('includes separately reported Gemini tool-prompt and thought counts once', () => {
    expect(normalizeTokenUsage('gemini', { usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 50,
      candidatesTokenCount: 23, thoughtsTokenCount: 12, toolUsePromptTokenCount: 8, totalTokenCount: 143,
    } })).toMatchObject({ inputTokens: 108, outputTokens: 35, reasoningTokens: 12, cachedInputTokens: 50, totalTokens: 143 });
  });

  it('recognizes MCP tool metadata, Ollama final usage and OTel inclusive attributes', () => {
    expect(normalizeTokenUsage('mcp', { _meta: { 'llm/usage': { inputTokens: 17, outputTokens: 0 } } }))
      .toMatchObject({ inputTokens: 17, outputTokens: 0, totalTokens: 17 });
    expect(normalizeTokenUsage('ollama', { done: true, prompt_eval_count: 7, eval_count: 5 }))
      .toMatchObject({ inputTokens: 7, outputTokens: 5, totalTokens: 12 });
    expect(normalizeTokenUsage('otel', { attributes: { 'gen_ai.usage.input_tokens': 100, 'gen_ai.usage.output_tokens': 25,
      'gen_ai.usage.cache_read.input_tokens': 57, 'gen_ai.usage.cache_creation.input_tokens': 30,
      'gen_ai.usage.reasoning.output_tokens': 18,
    } })).toMatchObject({ inputTokens: 100, outputTokens: 25, totalTokens: 125, reasoningTokens: 18, cacheReadTokens: 57, cacheWriteTokens: 30 });
  });

  it('keeps missing, invalid, impossible and overflowed counts unknown', () => {
    expect(normalizeTokenUsage('openai-chat', { usage: null }).totalTokens).toBeNull();
    expect(normalizeTokenUsage('openai-chat', { usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 4,
      prompt_tokens_details: { cached_tokens: 6 }, completion_tokens_details: { reasoning_tokens: 1.5 },
    } })).toMatchObject({ totalTokens: null, cacheReadTokens: null, reasoningTokens: null });
    expect(normalizeTokenUsage('ollama', { prompt_eval_count: Number.MAX_SAFE_INTEGER, eval_count: 1 }).totalTokens).toBeNull();
    expect(normalizeTokenUsage('anthropic', { input_tokens: 5, output_tokens: 2, cache_creation_input_tokens: -1 }))
      .toMatchObject({ inputTokens: null, totalTokens: null, cacheWriteTokens: null });
    expect(normalizeTokenUsage('mcp', { inputTokens: '3', outputTokens: Infinity, request: 'sensitive' }))
      .toMatchObject({ inputTokens: null, outputTokens: null, totalTokens: null });
    expect(Object.values(normalizeTokenUsage('mcp', Object.create({ inputTokens: 9, outputTokens: 10 }))).every(v => v === null)).toBe(true);
  });
});

describe('bounded attempt-local usage accumulation', () => {
  it('replaces cumulative values and deduplicates replayed sequence positions', () => {
    const s = new TokenCountStream('cumulative');
    expect(s.add(0, { inputTokens: 8, outputTokens: 1 })).toBe('accepted');
    expect(s.add(0, { inputTokens: 8, outputTokens: 1 })).toBe('duplicate');
    expect(s.add(1, { outputTokens: 3 })).toBe('accepted');
    expect(s.add(2, { outputTokens: 2 })).toBe('invalid');
    expect(s.finish(true)).toMatchObject({ counts: { inputTokens: 8, outputTokens: 3, totalTokens: 11 }, completeness: 'complete' });
    expect(s.add(3, { outputTokens: 5 })).toBe('invalid');
  });

  it('sums delta counters once but never claims completeness after a gap or interruption', () => {
    const s = new TokenCountStream('delta');
    s.add(0, { inputTokens: 10, outputTokens: 2 });
    s.add(2, { outputTokens: 4, reasoningTokens: 2 });
    expect(s.add(1, { outputTokens: 10 })).toBe('duplicate');
    expect(s.finish(true)).toMatchObject({ counts: { totalTokens: 16, reasoningTokens: 2 }, completeness: 'incomplete' });
    const interrupted = new TokenCountStream('delta');
    interrupted.add(0, { inputTokens: 4, outputTokens: 1 });
    expect(interrupted.finish(false)).toMatchObject({ counts: { totalTokens: 5 }, completeness: 'incomplete' });
    expect(interrupted.finish(true).completeness).toBe('incomplete');
  });
});
