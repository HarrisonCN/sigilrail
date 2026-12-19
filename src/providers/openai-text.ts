import { normalizeTokenUsage } from '../observability/token-normalize.js';
import type { ModelInference } from './model-hub-config.js';
import { bodySchema, exchangeText, type InferenceResult } from './text-transport.js';

export const openAiResponsesEndpoint = 'https://api.openai.com/v1/responses';
// Only the checked OpenAI SDK projection can send these additional fields.
// Instructions and historical messages are client text, not Gateway policy.
export type OpenAiInputTextPart = Readonly<{type:'input_text';text:string}>;
export type OpenAiUserTextPartsMessage = Readonly<{
  role:'user';
  content:readonly OpenAiInputTextPart[];
  type?:'message';
}>;
type OpenAiTextMessage = Readonly<{
  role:'user'|'assistant'|'system';
  content:string|readonly OpenAiInputTextPart[];
  type?:'message';
}>;
export type OpenAiDialogue = Readonly<{
  provider: 'openai';
  model: string;
  input: string | readonly OpenAiTextMessage[];
  instructions?: string;
}>;

/** Fixed, single-destination, non-streaming OpenAI text adapter. Never replays a request. */
export async function runOpenAiText(args: ModelInference | OpenAiDialogue, secret: string, options: {
  maxOutputTokens: number;
  signal: AbortSignal;
  quotedStandardText?: true;
}): Promise<InferenceResult> {
  return exchangeText({
    endpoint:openAiResponsesEndpoint,
    headers: { authorization: `Bearer ${secret}` },
    payload: {
      model: args.model, input: args.input, max_output_tokens: options.maxOutputTokens, store: false,
      ...('instructions' in args ? { instructions: args.instructions } : {}),
      ...(options.quotedStandardText ? { service_tier:'default', truncation:'disabled', tools:[] } : {}),
    },
  }, options.signal, out => decodeResponsesText(args.model, out));
}

/** The Responses dialect shared by the two compiled Responses adapters. */
export function decodeResponsesText(requestedModel: string, out: unknown): InferenceResult {
  if (!bodySchema(out) || out.object !== 'response') return { status: 'unknown', reason: 'malformed-response' };
  const usage = normalizeTokenUsage('openai-responses', out);
  if (out.status === 'failed' || out.status === 'cancelled') return { status: 'failed', reason: 'provider-failed', usage };
  if ((out.status !== 'completed' && out.status !== 'incomplete') || !Array.isArray(out.output)) {
    return { status: 'unknown', reason: 'malformed-response' };
  }
  const parts: string[] = [];
  for (const item of out.output) {
    if (!bodySchema(item) || item.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (!bodySchema(part)) continue;
      if (part.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
      else if (part.type === 'refusal' && typeof part.refusal === 'string') parts.push(part.refusal);
    }
  }
  const actualModel = typeof out.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(out.model) ? out.model : null;
  return { status: out.status, requestedModel, actualModel, text: parts.join('\n'), usage };
}
