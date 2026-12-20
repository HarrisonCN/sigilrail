import { normalizeTokenUsage } from '../observability/token-normalize.js';
import { geminiModelId, type ModelInference, type NativeTextDialogue } from './model-hub-config.js';
import { actualTextModel, bodySchema, exchangeText, type InferenceResult, type TextOptions } from './text-transport.js';

export const geminiModelsEndpoint='https://generativelanguage.googleapis.com/v1beta/models/';
export const geminiTextPayload=(input:string,maxOutputTokens:number)=>({
  contents:[{role:'user',parts:[{text:input}]}],generationConfig:{maxOutputTokens,candidateCount:1},
});

export type GeminiDialogue = NativeTextDialogue<'gemini'>;

export function runGeminiText(args: ModelInference | GeminiDialogue, secret: string, options: TextOptions): Promise<InferenceResult> {
  // The model occupies one path component. It cannot change the hostname or API method.
  if (!geminiModelId.test(args.model)) return Promise.resolve({ status: 'failed', reason: 'provider-rejected' } as const);
  return exchangeText({
    endpoint: geminiModelsEndpoint + encodeURIComponent(args.model) + ':generateContent',
    headers: { 'x-goog-api-key': secret },
    payload: typeof args.input === 'string' ? geminiTextPayload(args.input,options.maxOutputTokens) : {
      contents: args.input.map(turn => ({
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{text:turn.content}],
      })),
      ...('system' in args ? {systemInstruction:{parts:[{text:args.system}]}} : {}),
      generationConfig: {maxOutputTokens:options.maxOutputTokens,candidateCount:1},
    },
  }, options.signal, out => {
    if (!bodySchema(out)) return { status: 'unknown', reason: 'malformed-response' };
    const usage = normalizeTokenUsage('gemini', out);
    if (bodySchema(out.promptFeedback) && typeof out.promptFeedback.blockReason === 'string' &&
        out.promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED' && out.promptFeedback.blockReason.length > 0) {
      return { status: 'failed', reason: 'provider-failed', usage };
    }
    const candidate: unknown = Array.isArray(out.candidates) && out.candidates.length === 1 ? out.candidates[0] : undefined;
    if (!bodySchema(candidate) || typeof candidate.finishReason !== 'string') return { status: 'unknown', reason: 'malformed-response' };
    if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'MODEL_ARMOR'].includes(candidate.finishReason)) {
      return { status: 'failed', reason: 'provider-failed', usage };
    }
    if (!bodySchema(candidate.content) || !Array.isArray(candidate.content.parts)) return { status: 'unknown', reason: 'malformed-response' };
    const parts = candidate.content.parts.flatMap((part: unknown) =>
      bodySchema(part) && (part.thought === undefined || part.thought === false) && typeof part.text === 'string' ? [part.text] : []);
    return {
      status: candidate.finishReason === 'STOP' ? 'completed' : 'incomplete',
      requestedModel: args.model, actualModel: actualTextModel(out.modelVersion), text: parts.join('\n'), usage,
    };
  });
}
