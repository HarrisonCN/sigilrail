import { z } from 'zod';
import type { Response } from 'express';
import { geminiModelId, ModelInferenceSchema, type ModelInference } from '../providers/model-hub-config.js';
import { isDeepSeekHistoryModel, isQwenHistoryModel, type CompatibleChatStream } from '../providers/compatible-chat-stream.js';
import type { GeminiChatStream } from '../providers/gemini-chat-stream.js';
import type { AnthropicChatStream } from '../providers/anthropic-chat-stream.js';
import type { AnthropicDialogue, AnthropicTextTurn } from '../providers/anthropic-text.js';
import type { GeminiDialogue } from '../providers/gemini-text.js';
import type { ResponsesTextStreamRequest } from '../providers/responses-text-stream.js';
import type { OpenAiDialogue, OpenAiInputTextPart } from '../providers/openai-text.js';
import type { InferenceResult } from '../providers/text-transport.js';

export type SdkInference = 'chat' | 'responses';

export { streamResponsesText } from './omnigate-responses-stream.js';
export { streamTextChat } from './omnigate-chat-stream.js';
export type SdkStream = ResponsesTextStreamRequest | AnthropicChatStream | GeminiChatStream | CompatibleChatStream;
type SdkNonStream = Readonly<ModelInference> | OpenAiDialogue | AnthropicDialogue | GeminiDialogue;
export type SdkInput = (SdkNonStream & Readonly<{requestedOutputTokens?:number}>) | SdkStream;

const base = {model:z.string().max(138), stream:z.literal(false).optional()};
const text = ModelInferenceSchema.shape.input;
const inputTextParts=z.array(z.object({type:z.literal('input_text'),text}).strict()).min(1).max(8);
const freezeTextParts = (parts:readonly OpenAiInputTextPart[]) =>
  Object.freeze(parts.map(part=>Object.freeze(part)));
const message = z.object({role:z.enum(['user','assistant','system']), content:text}).strict();
const chatMessages = z.array(message).min(1).max(16);
const streamingChat = z.object({
  model:base.model,stream:z.literal(true),messages:chatMessages,
  stream_options:z.object({include_usage:z.boolean()}).strict().optional(),
}).strict();
// Only the documented Qwen Plus dialogue aliases use the existing bounded
// inference JSON envelope, instead of the other Chat paths' history caps.
const qwenStreamingChat = streamingChat.extend({
  messages:z.array(message.extend({content:z.string().min(1).max(16*1024)
    .refine(value=>value.trim().length>0)})).min(1),
});
const outputLimit=z.number().int().min(16).max(4096);
// The non-streaming Chat wire format uses type:text. Keep the existing
// streaming schema string-only; only validated user text parts are added.
const chatTextParts=z.array(z.object({type:z.literal('text'),text}).strict()).min(1).max(8);
const chatTextMessage=z.discriminatedUnion('role',[
  z.object({role:z.literal('user'),content:z.union([text,chatTextParts])}).strict(),
  z.object({role:z.literal('assistant'),content:text}).strict(),
  z.object({role:z.literal('system'),content:text}).strict(),
]);
const chat = z.object({...base, messages:z.array(chatTextMessage).min(1).max(16),
  max_tokens:outputLimit.optional(),max_completion_tokens:outputLimit.optional(),
}).strict().refine(value=>value.max_tokens===undefined||value.max_completion_tokens===undefined);
// The distinct Responses wire format admits input_text on user turns.
const responsesMessage=z.discriminatedUnion('role',[
  z.object({role:z.literal('user'),type:z.literal('message').optional(),
    content:z.union([text,inputTextParts])}).strict(),
  z.object({role:z.literal('assistant'),type:z.literal('message').optional(),content:text}).strict(),
  z.object({role:z.literal('system'),type:z.literal('message').optional(),content:text}).strict(),
]);
const responses = z.object({
  ...base, store:z.literal(false).optional(), instructions:text.optional(),
  max_output_tokens:outputLimit.optional(),
  input:z.union([text, z.array(responsesMessage).min(1).max(16)]),
}).strict();
// A leading system message is caller text; this subset still rejects a
// separate instructions field, request-specific output limit, stored
// continuation, and other item types.
const streaming = responses.omit({instructions:true,max_output_tokens:true}).extend({stream:z.literal(true)});

type ChatMessage = z.infer<typeof message>;

function singleUser(messages: readonly ChatMessage[]): string | undefined {
  return messages.length===1 && messages[0]!.role==='user' ? messages[0]!.content : undefined;
}

/** Normalize the non-streaming Chat wire format to the existing text
 * dialogue projection, never flattening a typed user array into a string. */
function chatInput(messages: readonly z.infer<typeof chatTextMessage>[]): OpenAiDialogue['input'] {
  const first=messages[0];
  if(messages.length===1 && first?.role==='user' && typeof first.content==='string') return first.content;
  return messages.map(item=>typeof item.content==='string' ? {role:item.role,content:item.content}
    : {role:'user',content:item.content.map(part=>({type:'input_text',text:part.text}))});
}

// Streaming Chat dialogue paths share a bounded ordered plain-text
// history. System text is caller input, not authorization.
function nativeChatHistory(messages: readonly ChatMessage[], maxBytes=8192) {
  const system=messages[0]?.role==='system' ? messages[0].content : undefined;
  const history=system===undefined ? messages : messages.slice(1);
  if(history.length%2!==1) return undefined;
  let bytes=system===undefined ? 0 : Buffer.byteLength(system);
  const turns:AnthropicTextTurn[]=[];
  for(const [i,turn] of history.entries()){
    if(turn.role!==(i%2===0 ? 'user' : 'assistant')) return undefined;
    bytes+=Buffer.byteLength(turn.content);
    if(bytes>maxBytes) return undefined;
    turns.push(Object.freeze({role:turn.role,content:turn.content}));
  }
  return {turns:Object.freeze(turns),system};
}

function anthropicHistory(model:string,{turns,system}:NonNullable<ReturnType<typeof nativeChatHistory>>): AnthropicDialogue<AnthropicTextTurn> {
  return Object.freeze({provider:'anthropic',model,input:turns,...(system===undefined?{}:{system})});
}

type NativeResponseTurn = AnthropicTextTurn|Readonly<{role:'user';content:readonly OpenAiInputTextPart[]}>;
type NativeHistory = {turns:readonly NativeResponseTurn[];system?:string|undefined};

function geminiHistory({turns,system}:NativeHistory): GeminiDialogue['input'] {
  // Keep the projection in this opt-in module. No asynchronous step is
  // introduced between the existing final authorization and dispatch.
  const parts=(text:string)=>Object.freeze([Object.freeze({text})]);
  const contents=Object.freeze(turns.map(turn=>Object.freeze({
    role:turn.role==='assistant' ? 'model' as const : 'user' as const,
    parts:typeof turn.content==='string' ? parts(turn.content) :
      Object.freeze(turn.content.map(part=>Object.freeze({text:part.text}))),
  })));
  return Object.freeze({contents,...(system===undefined ? {} : {systemInstruction:Object.freeze({parts:parts(system)})})});
}

function boundedOpenAiInput(input:OpenAiDialogue['input'], instructions?:string):OpenAiDialogue['input']|undefined {
  // One optional leading system message OR Responses instructions. Only complete
  // user/assistant pairs followed by the current user request are accepted.
  let bytes = instructions === undefined ? 0 : Buffer.byteLength(instructions);
  if (typeof input === 'string') return bytes+Buffer.byteLength(input)<=8192 ? input : undefined;
  const first = input[0]?.role === 'system' ? 1 : 0;
  if ((first && instructions !== undefined) || (input.length - first) % 2 !== 1) return undefined;
  for (const [i, item] of input.entries()) {
    if (i >= first && item.role !== ((i - first) % 2 === 0 ? 'user' : 'assistant')) return undefined;
    if (typeof item.content==='string') bytes+=Buffer.byteLength(item.content);
    else for(const part of item.content) bytes+=Buffer.byteLength(part.text);
    if(bytes>8192) return undefined;
  }
  // Keep the array even for one user message: its encoding is not the
  // strict quote profile's flat input.
  return Object.freeze(input.map(item=>typeof item.content==='string' ? Object.freeze(item)
    : Object.freeze({...item,content:freezeTextParts(item.content)})));
}

/** Translate only validated native/normalized SDK text. Keep the provider's block boundaries. */
function nativeResponsesHistory(input:OpenAiDialogue['input'], instructions?:string):NativeHistory|undefined {
  const bounded=boundedOpenAiInput(input,instructions);
  if(bounded===undefined) return undefined;
  if(typeof bounded==='string') return {turns:Object.freeze([Object.freeze({role:'user',content:bounded})]),system:instructions};
  let system=instructions;
  const turns:NativeResponseTurn[]=[];
  for(const item of bounded){
    if(item.role==='system'){
      if(typeof item.content!=='string') return undefined;
      system=item.content;
    } else if(typeof item.content==='string'){
      turns.push(Object.freeze({role:item.role,content:item.content}));
    } else if(item.role==='user'){
      turns.push(Object.freeze({role:'user',content:item.content}));
    } else return undefined;
  }
  return {turns:Object.freeze(turns),system};
}

function anthropicResponsesHistory(model:string,{turns,system}:NativeHistory):AnthropicDialogue {
  const input=Object.freeze(turns.map(turn=>typeof turn.content==='string' ? Object.freeze({role:turn.role,content:turn.content}) :
    Object.freeze({role:'user' as const,content:Object.freeze(turn.content.map(part=>Object.freeze({type:'text' as const,text:part.text})))})));
  return Object.freeze({provider:'anthropic',model,input,...(system===undefined?{}:{system})});
}

/** Parse once. Keep the existing flat payload for one Chat user or a Responses string. */
export function sdkInput(kind: SdkInference, body: unknown, allowStream = false): SdkInput | undefined {
  if (allowStream && kind === 'responses') {
    const candidate = streaming.safeParse(body);
    if (candidate.success) {
      const [provider, model, ...extra] = candidate.data.model.split('/');
      if (extra.length || (provider !== 'openai' && provider !== 'xai') || !model ||
          !ModelInferenceSchema.shape.model.safeParse(model).success) return undefined;
      const input = candidate.data.input;
      if (typeof input === 'string') return Object.freeze({provider, model, input, stream:true});
      if (provider!=='openai') return undefined;
      const history=boundedOpenAiInput(input);
      return history===undefined ? undefined : Object.freeze({provider,model,input:history,stream:true});
    }
  }
  if(allowStream && kind==='chat'){
    const alias=body!==null&&typeof body==='object'&&'model' in body ? body.model : undefined;
    const qwenDialogue=typeof alias==='string'&&alias.startsWith('qwen/')&&isQwenHistoryModel(alias.slice(5));
    const candidate=(qwenDialogue?qwenStreamingChat:streamingChat).safeParse(body);
    if(candidate.success){
      const [provider,model,...extra]=candidate.data.model.split('/');
      if(extra.length||(provider!=='anthropic'&&provider!=='gemini'&&provider!=='deepseek'&&provider!=='moonshot'&&provider!=='qwen'&&provider!=='zai')||!model||
        !(provider==='gemini'?geminiModelId.test(model):ModelInferenceSchema.shape.model.safeParse(model).success))return undefined;
      const {messages,stream_options}=candidate.data;
      const includeUsage=stream_options?.include_usage===true;
      const flat=singleUser(messages);
      if(flat!==undefined) return qwenDialogue&&!text.safeParse(flat).success ? undefined
        : Object.freeze({provider,model,input:flat,stream:true,includeUsage});
      if(provider!=='gemini'&&provider!=='anthropic'&&provider!=='deepseek'&&provider!=='qwen') return undefined;
      // The HTTP reader has already limited uncompressed JSON (including
      // roles, syntax and escapes) to 16 KiB or the lower operator maximum.
      const history=nativeChatHistory(messages,qwenDialogue?16*1024:8192);
      if(!history) return undefined;
      if(provider==='anthropic') return Object.freeze({...anthropicHistory(model,history),stream:true,includeUsage});
      if(provider==='deepseek'||provider==='qwen'){
        const input=history.system===undefined ? history.turns :
          Object.freeze([Object.freeze({role:'system' as const,content:history.system}),...history.turns]);
        if(provider==='deepseek') return isDeepSeekHistoryModel(model)
          ? Object.freeze({provider,model,input,stream:true,includeUsage}) : undefined;
        return isQwenHistoryModel(model) ? Object.freeze({provider,model,input,stream:true,includeUsage}) : undefined;
      }
      return Object.freeze({provider,model,input:geminiHistory(history),stream:true,includeUsage});
    }
  }
  const request = (kind === 'chat' ? chat : responses).safeParse(body);
  if (!request.success) return undefined;
  const [provider, model, ...extra] = request.data.model.split('/');
  if (extra.length) return undefined;
  const data = request.data;
  const instructions = 'instructions' in data ? data.instructions : undefined;
  // Only OpenAI Responses and the existing Moonshot native Chat adapter
  // have a supported corresponding completion-token field. Do not silently
  // weaken that option into another provider's potentially visible-only limit.
  if ('messages' in data && data.max_completion_tokens!==undefined &&
      provider!=='openai' && provider!=='moonshot') return undefined;
  const requestedOutputTokens='messages' in data ? data.max_tokens??data.max_completion_tokens :
    data.max_output_tokens;
  const withOutputLimit=(projection:SdkNonStream|undefined):SdkInput|undefined => projection===undefined ? undefined :
    requestedOutputTokens===undefined ? projection : Object.freeze({...projection,requestedOutputTokens});
  const input = 'messages' in data ? chatInput(data.messages) : data.input;
  if (typeof input === 'string' && instructions === undefined) {
    const parsed = ModelInferenceSchema.safeParse({provider, model, input});
    return withOutputLimit(parsed.success ? Object.freeze(parsed.data) : undefined);
  }
  if (!model || !ModelInferenceSchema.shape.model.safeParse(model).success) return undefined;
  if (provider === 'gemini' || provider === 'anthropic') {
    if (provider==='gemini' && !geminiModelId.test(model)) return undefined;
    // Both non-streaming SDK formats use the same validated text history.
    // Count each fragment before projection and retain native block boundaries.
    const history=nativeResponsesHistory(input,instructions);
    if (!history) return undefined;
    if (provider==='anthropic') return withOutputLimit(anthropicResponsesHistory(model,history));
    return withOutputLimit(Object.freeze({provider,model,input:geminiHistory(history)}));
  }
  if (provider !== 'openai') return undefined;

  const bounded=boundedOpenAiInput(input,instructions);
  return withOutputLimit(bounded===undefined ? undefined : Object.freeze({
    provider,model,input:bounded,...(instructions===undefined?{}:{instructions}),
  }));
}

export function sdkError(res: Response, status: number, code: string, message: string, attemptId?: string): void {
  if (attemptId) res.set({'x-request-id':attemptId, 'x-should-retry':'false'});
  res.status(status).json({error:{message, type:status < 500 ? 'invalid_request_error' : 'server_error', code, param:null}});
}

/** Never expose native provider identifiers, raw errors, hidden reasoning, or unknown usage as zero. */
export function sdkResult(kind: SdkInference, res: Response, request: SdkInput,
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
      ...('requestedOutputTokens' in request && request.requestedOutputTokens!==undefined
        ? {max_output_tokens:request.requestedOutputTokens} : {}),
      output:[{id:'msg_'+attemptId, type:'message', role:'assistant', status:'completed',
        content:[{type:'output_text',text,annotations:[],logprobs:[]}]}],
      usage:known ? {input_tokens:inputTokens, output_tokens:outputTokens, total_tokens:totalTokens,
        input_tokens_details:{cached_tokens:cachedInputTokens}, output_tokens_details:{reasoning_tokens:reasoningTokens}} : null,
    });
  }
}
