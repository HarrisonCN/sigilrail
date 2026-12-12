import { z } from 'zod';
import type { Response } from 'express';
import { ModelInferenceSchema, type ModelInference } from '../providers/model-hub-config.js';
import type { InferenceResult } from '../providers/text-transport.js';

export type SdkInference = 'chat' | 'responses';

const base = {model:z.string().max(138), stream:z.literal(false).optional()};
const chat = z.object({...base, messages:z.tuple([z.object({role:z.literal('user'), content:z.string()}).strict()])}).strict();
const responses = z.object({...base, input:z.string(), store:z.literal(false).optional()}).strict();

export function sdkInput(kind: SdkInference, body: unknown): ModelInference | undefined {
  const request = (kind === 'chat' ? chat : responses).safeParse(body);
  if (!request.success) return undefined;
  const [provider, model, ...extra] = request.data.model.split('/');
  if (extra.length) return undefined;
  const input = 'messages' in request.data ? request.data.messages[0].content : request.data.input;
  const parsed = ModelInferenceSchema.safeParse({provider, model, input});
  return parsed.success ? parsed.data : undefined;
}

export function sdkError(res: Response, status: number, code: string, message: string, attemptId?: string): void {
  if (attemptId) res.set({'x-request-id':attemptId, 'x-should-retry':'false'});
  res.status(status).json({error:{message, type:status < 500 ? 'invalid_request_error' : 'server_error', code, param:null}});
}

/** Never expose native provider identifiers, raw errors, hidden reasoning, or unknown usage as zero. */
export function sdkResult(kind: SdkInference, res: Response, request: ModelInference,
  outcome: InferenceResult, secret: string, attemptId: string, timedOut: boolean): void {
  if (outcome.status === 'unknown') return sdkError(res, timedOut ? 504 : 502, 'provider_outcome_unknown',
    'The provider outcome is unknown; do not retry automatically', attemptId);
  if (outcome.status === 'failed') return sdkError(res, 502, 'provider_failed', 'The provider did not return a completion', attemptId);
  // Current adapters have a generic incomplete state: do not pretend its cause was max tokens.
  if (outcome.status === 'incomplete' || !outcome.text.trim()) return sdkError(res, 422, 'provider_incomplete', 'The provider returned an incomplete result', attemptId);
  const model = request.provider + '/' + request.model;
  const created = Math.floor(Date.now()/1000);
  const {inputTokens, outputTokens, totalTokens, cachedInputTokens, reasoningTokens} = outcome.usage;
  const known = inputTokens !== null && outputTokens !== null && totalTokens !== null;
  const text = outcome.text.replaceAll(secret, '[REDACTED]');
  res.set('x-request-id', attemptId);
  if (kind === 'chat') {
    res.json({
      id:'chatcmpl-'+attemptId, object:'chat.completion', created, model,
      choices:[{index:0, message:{role:'assistant',content:text}, finish_reason:'stop', logprobs:null}],
      ...(known ? {usage:{prompt_tokens:inputTokens, completion_tokens:outputTokens, total_tokens:totalTokens,
        ...(cachedInputTokens === null ? {} : {prompt_tokens_details:{cached_tokens:cachedInputTokens}}),
        ...(reasoningTokens === null ? {} : {completion_tokens_details:{reasoning_tokens:reasoningTokens}})}} : {}),
    });
  } else {
    res.json({
      id:'resp_'+attemptId, object:'response', created_at:created, model, status:'completed',
      error:null, incomplete_details:null, parallel_tool_calls:false, tools:[], tool_choice:'none',
      output:[{id:'msg_'+attemptId, type:'message', role:'assistant', status:'completed',
        content:[{type:'output_text',text,annotations:[],logprobs:[]}]}],
      usage:known ? {input_tokens:inputTokens, output_tokens:outputTokens, total_tokens:totalTokens,
        input_tokens_details:{cached_tokens:cachedInputTokens}, output_tokens_details:{reasoning_tokens:reasoningTokens}} : null,
    });
  }
}
