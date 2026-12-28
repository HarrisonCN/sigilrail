import { normalizeTokenUsage } from '../observability/token-normalize.js';
import { anthropicMessagesEndpoint, anthropicMessagesVersion, type AnthropicDialogue, type AnthropicTextTurn } from './anthropic-text.js';
import { exchangeTextStream, readTextEvents, safeTextPrefix } from './text-stream-transport.js';
import { actualTextModel, bodySchema as object, type InferenceResult, type TextOptions } from './text-transport.js';

export type AnthropicChatStream = (AnthropicDialogue<AnthropicTextTurn>|Readonly<{provider:'anthropic';model:string;input:string}>)
  & Readonly<{stream:true;includeUsage:boolean}>;

function check(condition:unknown):asserts condition {
  if(!condition)throw new Error('Unsupported Anthropic text event');
}

const tokenFields=['input_tokens','cache_read_input_tokens','cache_creation_input_tokens','output_tokens'] as const;
type TokenField=typeof tokenFields[number];
function counts(raw:unknown):Partial<Record<TokenField,number|null>> {
  if(raw==null)return {};
  check(object(raw));
  const result:Partial<Record<TokenField,number|null>>={};
  for(const key of tokenFields){
    if(!Object.hasOwn(raw,key))continue;
    const value=raw[key];
    check(value===null||typeof value==='number'&&Number.isSafeInteger(value)&&value>=0);
    result[key]=value;
  }
  return result;
}

/** One plain text block and one exact terminal sequence. Never relay provider frames. */
export function runAnthropicChatStream(req:AnthropicChatStream,secret:string,options:TextOptions,
  send:(delta:string)=>Promise<void>):Promise<InferenceResult> {
  return exchangeTextStream({
    endpoint:anthropicMessagesEndpoint,
    headers:{'x-api-key':secret,'anthropic-version':anthropicMessagesVersion},
    payload:{model:req.model,max_tokens:options.maxOutputTokens,
      messages:typeof req.input==='string' ? [{role:'user',content:req.input}] : req.input,
      ...('system' in req ? {system:req.system} : {}),stream:true},
  },options.signal,async body=>{
    const state:{phase:'start'|'message'|'text'|'block-end'|'ending'|'stop'}={phase:'start'};
    let actual:string|null=null, encoded=0, text='',held='';
    let initial:ReturnType<typeof counts>={}, final:ReturnType<typeof counts>={};
    let status:'completed'|'incomplete'='completed';
    const append=async (value:unknown)=>{
      check(typeof value==='string'&&!/[\uD800-\uDFFF]/u.test(value));
      encoded+=Buffer.byteLength(JSON.stringify(value))-2;
      check(encoded<=32*1024);
      text+=value;
      const combined=held+value;
      const cut=safeTextPrefix(combined,secret);
      held=combined.slice(cut);
      if(cut)await send(combined.slice(0,cut));
    };
    await readTextEvents(body,options.signal,async frame=>{
      check(state.phase!=='stop'&&frame.id===undefined);
      const event:unknown=JSON.parse(frame.data);
      check(object(event)&&event.type===frame.event);
      switch(event.type){
        case 'ping':return;
        case 'message_start':{
          const m=event.message;
          check(state.phase==='start'&&object(m)&&m.type==='message'&&m.role==='assistant'&&
            typeof m.id==='string'&&/^[a-zA-Z0-9_-]{1,160}$/.test(m.id)&&m.stop_reason===null&&
            Array.isArray(m.content)&&m.content.length===0);
          actual=actualTextModel(m.model);
          check(actual);
          initial=counts(m.usage);
          state.phase='message';
          return;
        }
        case 'content_block_start':
          check(state.phase==='message'&&event.index===0&&object(event.content_block)&&event.content_block.type==='text');
          state.phase='text';
          await append(event.content_block.text);
          return;
        case 'content_block_delta':
          check(state.phase==='text'&&event.index===0&&object(event.delta)&&event.delta.type==='text_delta');
          await append(event.delta.text);
          return;
        case 'content_block_stop':
          check(state.phase==='text'&&event.index===0&&text.trim());
          state.phase='block-end';
          return;
        case 'message_delta': {
          const delta=event.delta;
          check(state.phase==='block-end'&&object(delta)&&(delta.stop_reason==='end_turn'||delta.stop_reason==='max_tokens')&&
            delta.stop_sequence==null);
          status=delta.stop_reason==='end_turn'?'completed':'incomplete';
          final=counts(event.usage);
          for(const k of tokenFields.slice(0,-1)){
            // Negative or contradictory reports are not confirmed token usage.
            check(initial[k]==null||final[k]==null||initial[k]===final[k]);
          }
          check(initial.output_tokens==null||final.output_tokens==null||final.output_tokens>=initial.output_tokens);
          state.phase='ending';
          return;
        }
        case 'message_stop':
          check(state.phase==='ending');
          state.phase='stop';
          return;
        default:check(false);
      }
    });
    check(state.phase==='stop');
    // Do not infer the final generated count from the provisional start.
    const usage=normalizeTokenUsage('anthropic',{usage:{...initial,...final,output_tokens:final.output_tokens??null}});
    if(held)await send(held);
    return {status,requestedModel:req.model,actualModel:actual,text,usage};
  });
}
