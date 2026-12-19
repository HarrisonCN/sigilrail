import { normalizeTokenUsage } from '../observability/token-normalize.js';
import type { SseEvent } from '../transport/sse-parser.js';
import { exchangeTextStream, readTextEvents, safeTextPrefix } from './text-stream-transport.js';
import { openAiResponsesEndpoint, type OpenAiUserTextPartsMessage } from './openai-text.js';
import { xaiResponsesEndpoint } from './xai-text.js';
import { actualTextModel, bodySchema as object, type InferenceResult, type TextOptions } from './text-transport.js';

type Delta = (safe: string) => Promise<void>;
export type OpenAiStreamRequest = Readonly<{
  provider:'openai';model:string;input:string|readonly [OpenAiUserTextPartsMessage];stream:true;
}>;
export type ResponsesTextStreamRequest = OpenAiStreamRequest | Readonly<{
  provider:'xai';model:string;input:string;stream:true;
}>;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unsupported Responses event');
}

const identifier = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(v);
const single = (value: unknown) => Array.isArray(value) && value.length === 1 ? value[0] as unknown : undefined;
const textPart = (part: unknown, text: string) => object(part) && part.type === 'output_text' && part.text === text;

// This is a deliberately narrow single-message dialect. Never proxy an event
// object. In particular, instructions, tool calls and reasoning are not text.
async function readEvents(body: ReadableStream<Uint8Array>, secret: string, model: string,
  signal: AbortSignal, send: Delta, xai:boolean): Promise<InferenceResult> {
  let sequence: number | undefined, phase = 'start';
  let responseId = '', messageId = '', providerModel: string | null = null;
  let text = '', held = '', encoded = 0, reasoningId = '';
  let terminal: InferenceResult | undefined;

  const assistant = (item: unknown) => object(item) && item.id === messageId && item.type === 'message' &&
    item.role === 'assistant' && item.status === 'completed' && textPart(single(item.content), text);
  const reasoning = (item:unknown) => object(item) && item.id===reasoningId && item.type==='reasoning';
  const empty = (value:unknown)=>Array.isArray(value)&&value.length===0;
  const stateless = (r:Record<string,unknown>)=>!xai||
    ((r.store===undefined||r.store===false)&&(r.background===undefined||r.background===false)&&
      r.previous_response_id==null&&(r.tools===undefined||empty(r.tools)));
  async function accept(frame: SseEvent) {
    if (frame.data === '[DONE]') {
      check(!xai && terminal && phase !== 'end');
      phase = 'end';
      return;
    }
    check(!terminal);
    const e: unknown = JSON.parse(frame.data);
    check(object(e) && typeof e.type === 'string' &&
      (xai ? frame.event===e.type && frame.id===undefined : frame.event==='message' || frame.event===e.type));
    const n = e.sequence_number;
    check(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && (sequence === undefined ? !xai || n===0 : n===sequence+1));
    sequence = n;
    const r = e.response;
    if (phase === 'start') {
      check(e.type === 'response.created' && object(r) && r.object === 'response' && identifier(r.id) &&
        r.status === 'in_progress' && empty(r.output) && stateless(r));
      responseId = r.id;
      providerModel = actualTextModel(r.model);
      check(providerModel);
      phase = 'created';
      return;
    }
    if (e.type === 'response.in_progress' || e.type === 'response.completed' ||
      e.type === 'response.failed' || e.type === 'response.incomplete') {
      check(object(r) && r.object === 'response' && r.id === responseId && r.model === providerModel &&
        r.status === e.type.slice(9) && stateless(r));
      if (e.type === 'response.in_progress') {
        check(phase === 'created' && Array.isArray(r.output) && !r.output.length);
        phase = 'progress';
        return;
      }
      const normalized = normalizeTokenUsage('openai-responses', {usage:r.usage});
      const usage = xai && (!object(r.usage)||typeof r.usage.total_tokens!=='number')
        ? {...normalized,totalTokens:null} : normalized;
      if (e.type === 'response.failed') {
        terminal = {status:'failed', reason:'provider-failed', usage};
      } else if (e.type === 'response.incomplete') {
        terminal = {status:'incomplete', requestedModel:model, actualModel:providerModel, text:'', usage};
      } else {
        check(phase === 'item-done' && r.error == null && r.incomplete_details == null);
        // Check the final response against the prior item and answer boundaries.
        // Reasoning may be supplied by the provider but is never retained or emitted.
        if (reasoningId) check(Array.isArray(r.output)&&r.output.length===2&&reasoning(r.output[0])&&assistant(r.output[1]));
        else check(assistant(single(r.output)));
        if (xai && object(r.usage)) check(r.usage.num_server_side_tools_used===undefined||r.usage.num_server_side_tools_used===0);
        terminal = {status:'completed', requestedModel:model, actualModel:providerModel, text, usage};
      }
      return;
    }
    if (xai && e.output_index===0) {
      // Grok can send one reasoning item before the answer. Parse only its
      // bounded envelope/identity; never accumulate summary or opaque content.
      if (e.type==='response.output_item.added'&&object(e.item)&&e.item.type==='reasoning') {
        check((phase==='created'||phase==='progress')&&identifier(e.item.id));
        reasoningId=e.item.id;
        phase='reasoning';
        return;
      }
      if (phase==='reasoning') {
        if (e.type==='response.output_item.done') {
          check(reasoning(e.item));
          phase='reasoning-done';
          return;
        }
        check(e.item_id===reasoningId&&typeof e.summary_index==='number'&&Number.isSafeInteger(e.summary_index)&&
          e.summary_index>=0&&e.summary_index<32&&
          (e.type==='response.reasoning_summary_part.added'||e.type==='response.reasoning_summary_part.done'||
           e.type==='response.reasoning_summary_text.delta'||e.type==='response.reasoning_summary_text.done'));
        return;
      }
    }
    check(e.output_index === (reasoningId ? 1 : 0));
    if (e.type === 'response.output_item.added') {
      const item = e.item;
      check((phase === 'created' || phase === 'progress' || phase === 'reasoning-done') && object(item) &&
        identifier(item.id) && item.id!==reasoningId &&
        item.type === 'message' && item.role === 'assistant' && item.status === 'in_progress' &&
        Array.isArray(item.content) && !item.content.length);
      messageId = item.id;
      phase = 'item';
      return;
    }
    if (e.type === 'response.output_item.done') {
      check(phase === 'part-done' && assistant(e.item));
      phase = 'item-done';
      return;
    }
    check(e.content_index === 0 && e.item_id === messageId && !!messageId);
    switch (e.type) {
      case 'response.content_part.added':
        check(phase === 'item' && textPart(e.part, ''));
        phase = 'text';
        return;
      case 'response.output_text.delta': {
        check(phase === 'text' && typeof e.delta === 'string' && !/[\uD800-\uDFFF]/u.test(e.delta));
        encoded += Buffer.byteLength(JSON.stringify(e.delta)) - 2;
        check(encoded <= 32 * 1024);
        text += e.delta;
        const candidate = held + e.delta;
        const cut = safeTextPrefix(candidate, secret);
        held = candidate.slice(cut);
        if (cut) await send(candidate.slice(0,cut));
        return;
      }
      case 'response.output_text.done':
        check(phase === 'text' && e.text === text && text.trim());
        phase = 'text-done';
        return;
      case 'response.content_part.done':
        check(phase === 'text-done' && textPart(e.part, text));
        phase = 'part-done';
        return;
      default: check(false);
    }
  }

  await readTextEvents(body,signal,accept);
  check(terminal);
  if (held && terminal.status === 'completed') await send(held);
  return terminal;
}

/** Fixed endpoint, no redirects, retries, continuation or caller-controlled headers. */
export async function runResponsesStream(request: ResponsesTextStreamRequest, secret: string, options: TextOptions,
  send: Delta): Promise<InferenceResult> {
  return exchangeTextStream({
    endpoint:request.provider==='xai'?xaiResponsesEndpoint:openAiResponsesEndpoint,
    headers:{authorization:'Bearer '+secret},
    payload:{model:request.model,input:request.input,stream:true,store:false,max_output_tokens:options.maxOutputTokens},
  },options.signal,body=>readEvents(body,secret,request.model,options.signal,send,request.provider==='xai'));
}
