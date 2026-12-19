import { normalizeTokenUsage } from '../observability/token-normalize.js';
import { SseParser, type SseEvent } from '../transport/sse-parser.js';
import { openAiResponsesEndpoint, type OpenAiUserTextPartsMessage } from './openai-text.js';
import { actualTextModel, bodySchema as object, maxResponseBytes, type InferenceResult, type TextOptions } from './text-transport.js';

type Delta = (safe: string) => Promise<void>;
export type OpenAiStreamRequest = Readonly<{
  provider:'openai';model:string;input:string|readonly [OpenAiUserTextPartsMessage];stream:true;
}>;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unsupported Responses event');
}

// Keep only a suffix that can still complete the exact credential. Do not send
// even the matching prefix before learning whether a subsequent delta completes it.
function safePrefix(value: string, secret: string): number {
  check(!value.includes(secret));
  for (let count = Math.min(value.length, secret.length - 1); count > 0; count--) {
    if (value.endsWith(secret.slice(0, count))) return value.length - count;
  }
  return value.length;
}

const identifier = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(v);
const single = (value: unknown) => Array.isArray(value) && value.length === 1 ? value[0] as unknown : undefined;
const textPart = (part: unknown, text: string) => object(part) && part.type === 'output_text' && part.text === text;

// This is a deliberately narrow single-message dialect. Never proxy an event
// object. In particular, instructions, tool calls and reasoning are not text.
async function readEvents(body: ReadableStream<Uint8Array>, secret: string, model: string,
  signal: AbortSignal, send: Delta): Promise<InferenceResult> {
  const reader = body.getReader();
  const utf8 = new TextDecoder('utf-8', {fatal:true});
  const pending: SseEvent[] = [];
  let bytes = 0, frames = 0, sequence: number | undefined, phase = 'start';
  let responseId = '', messageId = '', providerModel: string | null = null;
  let text = '', held = '', encoded = 0;
  let terminal: InferenceResult | undefined;
  const parser = new SseParser(event => {
    check(++frames <= 2048 && pending.length < 64 && Buffer.byteLength(event.data) <= 64 * 1024);
    pending.push(event);
  }, 64 * 1024);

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
        const cut = safePrefix(candidate, secret);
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

  try {
    for (;;) {
      signal.throwIfAborted();
      const {value,done} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      check(bytes <= maxResponseBytes);
      // Do not turn a single network chunk into an unbounded async work queue.
      for (let i=0; i<value.length; i+=2048) {
        parser.push(utf8.decode(value.subarray(i,i+2048),{stream:true}));
        for (const frame of pending) {
          signal.throwIfAborted();
          await accept(frame);
        }
        pending.length = 0;
      }
    }
    check(!utf8.decode() && !parser.incomplete && terminal);
    if (held && terminal.status === 'completed') await send(held);
    return terminal;
  } finally {
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}

/** Fixed endpoint, no redirects, retries, continuation or caller-controlled headers. */
export async function runResponsesStream(request: OpenAiStreamRequest, secret: string, options: TextOptions,
  send: Delta): Promise<InferenceResult> {
  let response: Response;
  try {
    response = await fetch(openAiResponsesEndpoint, {
      method:'POST', redirect:'manual', signal:options.signal,
      headers:{authorization:'Bearer '+secret,'content-type':'application/json',accept:'text/event-stream'},
      body:JSON.stringify({model:request.model,input:request.input,stream:true,store:false,max_output_tokens:options.maxOutputTokens}),
    });
  } catch { return {status:'unknown',reason:'transport'}; }

  if (response.status !== 200 || !response.body ||
    !/^text\/event-stream(?:\s*;\s*charset\s*=\s*"?utf-8"?)?\s*$/i.test(response.headers.get('content-type') ?? '') ||
    Number(response.headers.get('content-length')) > maxResponseBytes) {
    await response.body?.cancel().catch(()=>{});
    return [400,401,403,404,422,429].includes(response.status)
      ? {status:'failed',reason:'provider-rejected'} : {status:'unknown',reason:'transport'};
  }
  try {
    return await readEvents(response.body,secret,request.model,options.signal,send);
  } catch { return {status:'unknown',reason:'malformed-response'}; }
}
