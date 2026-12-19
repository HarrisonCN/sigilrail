import { normalizeTokenUsage } from '../observability/token-normalize.js';
import type { ModelInference } from './model-hub-config.js';
import { actualTextModel, bodySchema, exchangeText, type InferenceResult, type TextOptions } from './text-transport.js';

interface Dialect {
  endpoint: string;
  tokenLimit: 'max_tokens' | 'max_completion_tokens';
  allowsMissingObject?: boolean;
  incomplete?: readonly string[];
  refusals?: readonly string[];
  usage?: (response: Record<string, unknown>) => unknown;
}

/** Kimi can report cache reads at the top level and in prompt details. Do not double count. */
export function moonshotUsage(out: Record<string, unknown>): unknown {
  if (!bodySchema(out.usage)) return undefined;
  const usage = out.usage;
  const detail = bodySchema(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
  const legacy = usage.cached_tokens;
  const modern = detail.cached_tokens;
  const cacheRead = modern === undefined ? legacy : legacy === undefined || modern === legacy ? modern : null;
  const cacheWrite = detail.cache_write_tokens;
  const input = usage.prompt_tokens;
  const contradictory = typeof cacheRead === 'number' && typeof cacheWrite === 'number' && typeof input === 'number' &&
    cacheRead >= 0 && cacheWrite >= 0 && cacheRead + cacheWrite > input;
  return { ...usage, prompt_tokens_details: {
    ...detail, cached_tokens: contradictory ? null : cacheRead, cache_write_tokens: contradictory ? null : cacheWrite,
  } };
}

function chat(dialect: Dialect) {
  return Object.freeze({
    run: (args: ModelInference, secret: string, options: TextOptions) =>
      exchangeText({
        endpoint: dialect.endpoint,
        headers: { authorization: `Bearer ${secret}` },
        payload: { model: args.model, messages: [{ role: 'user', content: args.input }],
          [dialect.tokenLimit]: options.maxOutputTokens, stream: false },
      }, options.signal, (out): InferenceResult => {
        if (!bodySchema(out) || out.error != null || typeof out.id !== 'string' || out.id.length === 0 ||
          !(out.object === 'chat.completion' || (dialect.allowsMissingObject && out.object === undefined)) ||
          !Array.isArray(out.choices) || out.choices.length !== 1) return { status: 'unknown', reason: 'malformed-response' };
        const choice: unknown = out.choices[0];
        if (!bodySchema(choice) || choice.index !== 0 || typeof choice.finish_reason !== 'string') {
          return { status: 'unknown', reason: 'malformed-response' };
        }
        const reason = choice.finish_reason;
        const usage = normalizeTokenUsage('openai-chat', dialect.usage ? dialect.usage(out) : out.usage);
        if (reason === 'content_filter' || dialect.refusals?.includes(reason)) {
          return { status: 'failed', reason: 'provider-failed', usage };
        }
        const incomplete = reason === 'length' || reason === 'tool_calls' || dialect.incomplete?.includes(reason);
        if ((!incomplete && reason !== 'stop') || !bodySchema(choice.message) || choice.message.role !== 'assistant' ||
          (typeof choice.message.content !== 'string' && !(incomplete && choice.message.content == null))) {
          return { status: 'unknown', reason: 'malformed-response' };
        }
        // Never forward reasoning_content, tool arguments, search data, or raw provider errors.
        return { status: incomplete ? 'incomplete' : 'completed', requestedModel: args.model,
          actualModel: actualTextModel(out.model), text: typeof choice.message.content === 'string' ? choice.message.content : '', usage };
      }),
  });
}

/** Compiled vendor dialects. No request or configuration can supply a base URL or extra fields. */
export const deepSeekChatEndpoint='https://api.deepseek.com/chat/completions';
export const moonshotChatEndpoint='https://api.moonshot.ai/v1/chat/completions';
export const qwenChatEndpoint='https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions';
export const zaiChatEndpoint='https://api.z.ai/api/paas/v4/chat/completions';
export const compatibleChatAdapters = Object.freeze({
  deepseek: chat({
    endpoint: deepSeekChatEndpoint,
    tokenLimit: 'max_tokens', incomplete: ['insufficient_system_resource'],
  }),
  moonshot: chat({
    endpoint: moonshotChatEndpoint,
    tokenLimit: 'max_completion_tokens', usage: moonshotUsage,
  }),
  qwen: chat({
    endpoint: qwenChatEndpoint,
    tokenLimit: 'max_tokens',
  }),
  zai: chat({
    endpoint: zaiChatEndpoint,
    tokenLimit: 'max_tokens', allowsMissingObject: true, refusals: ['sensitive'],
  }),
});
