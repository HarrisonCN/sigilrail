import type { ModelInference } from './model-hub-config.js';
import { decodeResponsesText } from './openai-text.js';
import { exchangeText, type TextOptions } from './text-transport.js';

export const xaiResponsesEndpoint='https://api.x.ai/v1/responses';

/** Grok global Responses API. max_output_tokens limits visible output at this provider. */
export function runXaiText(args: ModelInference, secret: string, options: TextOptions) {
  return exchangeText({
    endpoint: xaiResponsesEndpoint,
    headers: { authorization: `Bearer ${secret}` },
    payload: { model: args.model, input: args.input, max_output_tokens: options.maxOutputTokens, store: false },
  }, options.signal, out => decodeResponsesText(args.model, out));
}
