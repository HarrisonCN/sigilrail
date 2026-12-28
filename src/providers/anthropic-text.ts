import { normalizeTokenUsage } from '../observability/token-normalize.js';
import type { ModelInference } from './model-hub-config.js';
import { actualTextModel, bodySchema, exchangeText, type TextOptions } from './text-transport.js';

export const anthropicMessagesEndpoint='https://api.anthropic.com/v1/messages';
export const anthropicMessagesVersion='2023-06-01';

export type AnthropicTextTurn = Readonly<{role:'user'|'assistant';content:string}>;
type AnthropicTextBlock = Readonly<{type:'text';text:string}>;
type AnthropicMessage = AnthropicTextTurn|Readonly<{role:'user';content:readonly AnthropicTextBlock[]}>;
export type AnthropicDialogue<T extends AnthropicMessage = AnthropicMessage> = Readonly<{
  provider:'anthropic';
  model:string;
  input:readonly T[];
  // A leading system message or Responses instructions is caller text, not Gateway policy.
  system?:string;
}>;

export function runAnthropicText(args: ModelInference | AnthropicDialogue, secret: string, options: TextOptions) {
  return exchangeText({
    endpoint: anthropicMessagesEndpoint,
    headers: { 'x-api-key': secret, 'anthropic-version': anthropicMessagesVersion },
    payload: {
      model: args.model,
      max_tokens: options.maxOutputTokens,
      messages: typeof args.input === 'string' ? [{ role: 'user', content: args.input }] : args.input,
      ...('system' in args ? {system:args.system} : {}),
    },
  }, options.signal, out => {
    if (!bodySchema(out) || out.type !== 'message' || out.role !== 'assistant' || !Array.isArray(out.content)
      || typeof out.stop_reason !== 'string') return { status: 'unknown', reason: 'malformed-response' };
    const usage = normalizeTokenUsage('anthropic', out);
    if (out.stop_reason === 'refusal') return { status: 'failed', reason: 'provider-failed', usage };
    const parts = out.content.flatMap((part: unknown) =>
      bodySchema(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []);
    return {
      status: out.stop_reason === 'end_turn' || out.stop_reason === 'stop_sequence' ? 'completed' : 'incomplete',
      requestedModel: args.model, actualModel: actualTextModel(out.model), text: parts.join('\n'), usage,
    };
  });
}
