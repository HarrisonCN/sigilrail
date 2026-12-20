import { normalizeTokenUsage } from '../observability/token-normalize.js';
import { deepSeekChatEndpoint, moonshotChatEndpoint, moonshotUsage, qwenChatEndpoint, zaiChatEndpoint } from './compatible-chat-text.js';
import { exchangeTextStream, readTextEvents, safeTextPrefix } from './text-stream-transport.js';
import { actualTextModel, bodySchema as object, type InferenceResult, type TextOptions } from './text-transport.js';

type DeepSeekHistoryModel='deepseek-flash'|'deepseek-v4-pro';
type QwenHistoryModel='qwen-plus'|'qwen-plus-2025-12-01';
type CompatibleHistoryTurn=Readonly<{role:'system'|'user'|'assistant';content:string}>;
export type CompatibleChatStream=Readonly<{stream:true;includeUsage:boolean}>
  & (Readonly<{provider:'deepseek'|'moonshot'|'qwen'|'zai';model:string;input:string}>
    | Readonly<{provider:'deepseek';model:DeepSeekHistoryModel;input:readonly CompatibleHistoryTurn[]}>
    | Readonly<{provider:'qwen';model:QwenHistoryModel;input:readonly CompatibleHistoryTurn[]}>);

export function isDeepSeekHistoryModel(model:string): model is DeepSeekHistoryModel {
  return model==='deepseek-flash'||model==='deepseek-v4-pro';
}

export function isQwenHistoryModel(model:string): model is QwenHistoryModel {
  return model==='qwen-plus'||model==='qwen-plus-2025-12-01';
}

const endpoints={deepseek:deepSeekChatEndpoint,moonshot:moonshotChatEndpoint,qwen:qwenChatEndpoint,zai:zaiChatEndpoint} as const;

function check(ok:unknown):asserts ok {
  if(!ok)throw new Error('Unsupported compatible Chat text frame');
}

function checkAnswerOnlyUsage(usage:unknown) {
  if(!object(usage))return;
  const details=usage.completion_tokens_details;
  check(details==null||object(details)&&(details.reasoning_tokens==null||details.reasoning_tokens===0));
}

/** Bounded text framing; each vendor retains its own terminal usage contract. */
export function runCompatibleChatStream(req:CompatibleChatStream,secret:string,options:TextOptions,
  send:(delta:string)=>Promise<void>):Promise<InferenceResult> {
  const history=typeof req.input!=='string';
  const moonshot=req.provider==='moonshot',qwen=req.provider==='qwen',zai=req.provider==='zai';
  if(history&&!(qwen&&isQwenHistoryModel(req.model)||req.provider==='deepseek'&&isDeepSeekHistoryModel(req.model))){
    return Promise.resolve({status:'failed',reason:'provider-rejected'});
  }
  const separateUsage=moonshot||qwen;
  const tokenLimit=moonshot?'max_completion_tokens':'max_tokens';
  return exchangeTextStream({
    endpoint:endpoints[req.provider],
    headers:{authorization:'Bearer '+secret},
    payload:{model:req.model,messages:typeof req.input==='string' ? [{role:'user',content:req.input}] : req.input,
      [tokenLimit]:options.maxOutputTokens,
      // Pin the provider-specific setting for dialogue, not legacy single turns.
      ...(history?(qwen?{enable_thinking:false}:{thinking:{type:'disabled'}}):{}),
      stream:true,
      // Z.ai includes usage in its final choice frame without this request parameter.
      ...(zai?{}:{stream_options:{include_usage:true}})},
  },options.signal,async body=>{
    const state:{actual:string|null;id:string|null;final:null|{finish:'completed'|'incomplete';usage:unknown};done:boolean}=
      {actual:null,id:null,final:null,done:false};
    let text='',held='',encoded=0,seenRole=false,seenUsage=false;
    await readTextEvents(body,options.signal,async frame=>{
      check(!state.done&&frame.event==='message'&&frame.id===undefined);
      if(frame.data==='[DONE]'){
        check(state.final);
        state.done=true;
        return;
      }
      const event:unknown=JSON.parse(frame.data);
      check(object(event)&&event.error==null&&
        (event.object==='chat.completion.chunk'||(zai&&event.object===undefined))&&
        typeof event.id==='string'&&/^[a-zA-Z0-9_-]{1,160}$/.test(event.id)&&
        (state.id===null||state.id===event.id)&&Array.isArray(event.choices));
      state.id=event.id;
      const model=actualTextModel(event.model);
      check(model&&(state.actual===null||state.actual===model));
      state.actual=model;
      if(state.final){
        // Kimi and Qwen put authoritative totals in one separate, empty-choices frame.
        // Never conflate this with DeepSeek's finish-frame accounting, or count choice-level usage twice.
        check(separateUsage&&!seenUsage&&event.choices.length===0&&object(event.usage));
        if(history)checkAnswerOnlyUsage(event.usage);
        seenUsage=true;
        state.final.usage=moonshot?moonshotUsage(event):event.usage;
        return;
      }
      check(event.choices.length===1);
      const choice:unknown=event.choices[0];
      check(object(choice)&&choice.index===0&&object(choice.delta));
      const delta=choice.delta;
      // DashScope serializes some unused compatibility fields as null.
      // No actual tool, refusal, audio, or opaque reasoning payload is a text frame.
      check(Object.keys(delta).every(key=>key==='role'||key==='content'||key==='reasoning_content'||
        (qwen&&delta[key]===null&&(key==='tool_calls'||key==='function_call'||key==='refusal')))&&
        (delta.reasoning_content==null||typeof delta.reasoning_content==='string')&&
        (delta.content==null||typeof delta.content==='string'));
      // A dialogue never asks for, accepts, or carries private reasoning.
      check(!history||!delta.reasoning_content);
      const role=qwen&&delta.role===null?undefined:delta.role;
      if(role!==undefined){
        check(role==='assistant'&&(qwen||zai||!seenRole&&!text));
        seenRole=true;
      }
      if(choice.finish_reason!==null){
        check((choice.finish_reason==='stop'||choice.finish_reason==='length')&&
          (text.trim()||((separateUsage||zai)&&choice.finish_reason==='length'))&&
          !delta.content&&!delta.reasoning_content&&(role===undefined||zai)&&(event.usage==null||(!qwen&&object(event.usage))));
        if(history)checkAnswerOnlyUsage(event.usage);
        state.final={finish:choice.finish_reason==='stop'?'completed':'incomplete',usage:separateUsage?undefined:event.usage};
        return;
      }
      check(event.usage==null);
      // A known reasoning frame is only parsed within the bounded transport.
      // Never append the reasoning field to the outgoing text or usage result.
      if(typeof delta.content!=='string')return;
      check(!/[\uD800-\uDFFF]/u.test(delta.content));
      encoded+=Buffer.byteLength(JSON.stringify(delta.content))-2;
      check(encoded<=32*1024);
      text+=delta.content;
      const combined=held+delta.content,cut=safeTextPrefix(combined,secret);
      held=combined.slice(cut);
      if(cut)await send(combined.slice(0,cut));
    });
    const final=state.final;
    check(final&&state.done);
    const normalized=normalizeTokenUsage('openai-chat',final.usage);
    const usage=object(final.usage)&&typeof final.usage.total_tokens==='number'
      ? normalized : {...normalized,totalTokens:null};
    if(held)await send(held);
    return {status:final.finish,requestedModel:req.model,actualModel:state.actual,text,usage};
  });
}
