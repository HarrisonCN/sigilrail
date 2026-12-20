import { normalizeTokenUsage } from '../observability/token-normalize.js';
import { geminiModelId, type ModelInference } from './model-hub-config.js';
import { actualTextModel, bodySchema, exchangeText, type InferenceResult, type TextOptions } from './text-transport.js';

export const geminiModelsEndpoint='https://generativelanguage.googleapis.com/v1beta/models/';
type GeminiTextPart = Readonly<{text:string}>;
type GeminiHistory = Readonly<{
  contents: readonly Readonly<{role:'user'|'model';parts:readonly GeminiTextPart[]}>[];
  systemInstruction?: Readonly<{parts:readonly GeminiTextPart[]}>;
}>;
export type GeminiDialogue = Readonly<{provider:'gemini';model:string;input:GeminiHistory}>;

export const geminiTextPayload=(input:string|GeminiHistory,maxOutputTokens:number)=>({
  ...(typeof input==='string' ? {contents:[{role:'user',parts:[{text:input}]}]} : input),
  generationConfig:{maxOutputTokens,candidateCount:1},
});

export function runGeminiText(args: ModelInference | GeminiDialogue, secret: string, options: TextOptions): Promise<InferenceResult> {
  // The model occupies one path component. It cannot change the hostname or API method.
  if (!geminiModelId.test(args.model)) return Promise.resolve({ status: 'failed', reason: 'provider-rejected' } as const);
  return exchangeText({
    endpoint: geminiModelsEndpoint + encodeURIComponent(args.model) + ':generateContent',
    headers: { 'x-goog-api-key': secret },
    payload: geminiTextPayload(args.input,options.maxOutputTokens),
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
