import { normalizeTokenUsage } from '../observability/token-normalize.js';
import { deepSeekChatEndpoint } from './compatible-chat-text.js';
import { exchangeTextStream, readTextEvents, safeTextPrefix } from './text-stream-transport.js';
import { actualTextModel, bodySchema as object, type InferenceResult, type TextOptions } from './text-transport.js';

export type DeepSeekChatStream=Readonly<{provider:'deepseek';model:string;input:string;stream:true;includeUsage:boolean}>;

function check(ok:unknown):asserts ok {
  if(!ok)throw new Error('Unsupported DeepSeek text frame');
}

/** One plain answer, then a finish/usage chunk, the provider sentinel and EOF. */
export function runDeepSeekChatStream(req:DeepSeekChatStream,secret:string,options:TextOptions,
  send:(delta:string)=>Promise<void>):Promise<InferenceResult> {
  return exchangeTextStream({
    endpoint:deepSeekChatEndpoint,
    headers:{authorization:'Bearer '+secret},
    payload:{model:req.model,messages:[{role:'user',content:req.input}],max_tokens:options.maxOutputTokens,
      stream:true,stream_options:{include_usage:true}},
  },options.signal,async body=>{
    const state:{actual:string|null;id:string|null;final:null|{finish:'completed'|'incomplete';usage:unknown};done:boolean}=
      {actual:null,id:null,final:null,done:false};
    let text='',held='',encoded=0,seenRole=false;
    await readTextEvents(body,options.signal,async frame=>{
      check(!state.done&&frame.event==='message'&&frame.id===undefined);
      if(frame.data==='[DONE]'){
        check(state.final);
        state.done=true;
        return;
      }
      check(!state.final);
      const event:unknown=JSON.parse(frame.data);
      check(object(event)&&event.error==null&&event.object==='chat.completion.chunk'&&
        typeof event.id==='string'&&/^[a-zA-Z0-9_-]{1,160}$/.test(event.id)&&
        (state.id===null||state.id===event.id)&&Array.isArray(event.choices)&&event.choices.length===1);
      state.id=event.id;
      const model=actualTextModel(event.model);
      check(model&&(state.actual===null||state.actual===model));
      state.actual=model;
      const choice:unknown=event.choices[0];
      check(object(choice)&&choice.index===0&&object(choice.delta));
      const delta=choice.delta;
      check(Object.keys(delta).every(key=>key==='role'||key==='content'||key==='reasoning_content')&&
        (delta.reasoning_content==null||typeof delta.reasoning_content==='string')&&
        (delta.content==null||typeof delta.content==='string'));
      if(delta.role!==undefined){
        check(delta.role==='assistant'&&!seenRole&&!text);
        seenRole=true;
      }
      if(choice.finish_reason!==null){
        check((choice.finish_reason==='stop'||choice.finish_reason==='length')&&text.trim()&&
          !delta.content&&!delta.reasoning_content&&delta.role===undefined&&(event.usage==null||object(event.usage)));
        state.final={finish:choice.finish_reason==='stop'?'completed':'incomplete',usage:event.usage};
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
