import { normalizeTokenUsage } from '../observability/token-normalize.js';
import type { SseEvent } from '../transport/sse-parser.js';
import { exchangeTextStream, readTextEvents, safeTextPrefix } from './text-stream-transport.js';
import { openAiResponsesEndpoint, type OpenAiUserTextPartsMessage } from './openai-text.js';
import { actualTextModel, bodySchema as object, type InferenceResult, type TextOptions } from './text-transport.js';

type Delta = (safe: string) => Promise<void>;
export type OpenAiStreamRequest = Readonly<{
  provider:'openai';model:string;input:string|readonly [OpenAiUserTextPartsMessage];stream:true;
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
  signal: AbortSignal, send: Delta): Promise<InferenceResult> {
  let sequence: number | undefined, phase = 'start';
  let responseId = '', messageId = '', providerModel: string | null = null;
  let text = '', held = '', encoded = 0;
  let terminal: InferenceResult | undefined;

  const assistant = (item: unknown) => object(item) && item.id === messageId && item.type === 'message' &&
    item.role === 'assistant' && item.status === 'completed' && textPart(single(item.content), text);
  async function accept(frame: SseEvent) {
    if (frame.data === '[DONE]') {
      check(terminal && phase !== 'end');
      phase = 'end';
      return;
    }
    check(!terminal);
    const e: unknown = JSON.parse(frame.data);
    check(object(e) && typeof e.type === 'string' && (frame.event === 'message' || frame.event === e.type));
    const n = e.sequence_number;
    check(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && (sequence === undefined || n === sequence + 1));
    sequence = n;
    const r = e.response;
    if (phase === 'start') {
      check(e.type === 'response.created' && object(r) && r.object === 'response' && identifier(r.id) &&
        r.status === 'in_progress' && Array.isArray(r.output) && !r.output.length);
      responseId = r.id;
      providerModel = actualTextModel(r.model);
      check(providerModel);
      phase = 'created';
      return;
    }
    if (e.type === 'response.in_progress' || e.type === 'response.completed' ||
      e.type === 'response.failed' || e.type === 'response.incomplete') {
      check(object(r) && r.object === 'response' && r.id === responseId && r.model === providerModel &&
        r.status === e.type.slice(9));
      if (e.type === 'response.in_progress') {
        check(phase === 'created' && Array.isArray(r.output) && !r.output.length);
        phase = 'progress';
        return;
      }
      const usage = normalizeTokenUsage('openai-responses', {usage:r.usage});
      if (e.type === 'response.failed') {
        terminal = {status:'failed', reason:'provider-failed', usage};
      } else if (e.type === 'response.incomplete') {
        terminal = {status:'incomplete', requestedModel:model, actualModel:providerModel, text:'', usage};
      } else {
        check(phase === 'item-done' && r.error == null && r.incomplete_details == null && assistant(single(r.output)));
        terminal = {status:'completed', requestedModel:model, actualModel:providerModel, text, usage};
      }
      return;
    }
    check(e.output_index === 0);
    if (e.type === 'response.output_item.added') {
      const item = e.item;
      check((phase === 'created' || phase === 'progress') && object(item) && identifier(item.id) &&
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
export async function runResponsesStream(request: OpenAiStreamRequest, secret: string, options: TextOptions,
  send: Delta): Promise<InferenceResult> {
  return exchangeTextStream({
    endpoint:openAiResponsesEndpoint,
    headers:{authorization:'Bearer '+secret},
    payload:{model:request.model,input:request.input,stream:true,store:false,max_output_tokens:options.maxOutputTokens},
  },options.signal,body=>readEvents(body,secret,request.model,options.signal,send));
}
