import { once } from 'node:events';
import type { Response } from 'express';
import { runAnthropicChatStream, type AnthropicChatStream } from '../providers/anthropic-chat-stream.js';
import { runGeminiChatStream, type GeminiChatStream } from '../providers/gemini-chat-stream.js';
import { runCompatibleChatStream, type CompatibleChatStream } from '../providers/compatible-chat-stream.js';
import type { InferenceResult, TextOptions } from '../providers/text-transport.js';
import { writeResponseEvent } from './omnigate-responses-stream.js';

/** Convert a narrow provider dialect into standard Chat Completions chunks. */
export async function streamTextChat(res:Response,request:AnthropicChatStream|GeminiChatStream|CompatibleChatStream,secret:string,options:TextOptions,
  attemptId:string):Promise<InferenceResult> {
  const {signal}=options;
  const envelope={id:'chatcmpl-'+attemptId,object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),
    model:request.provider+'/'+request.model};
  let started=false,bytes=0;
  const emit=async(value:Record<string,unknown>|'[DONE]')=>{
    const frame='data: '+(typeof value==='string'?value:JSON.stringify(value))+'\n\n';
    bytes+=Buffer.byteLength(frame);
    if(bytes>768*1024)throw new Error('Stream at capacity');
    await writeResponseEvent(res,frame,signal);
  };
  const chunk=(delta:Record<string,unknown>,finish:'stop'|'length'|null)=>
    ({...envelope,choices:[{index:0,delta,logprobs:null,finish_reason:finish}],...(request.includeUsage?{usage:null}:{})});
  const send=async(content:string)=>{
    if(!started){
      started=true;
      res.set({'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store, no-transform',
        'X-Accel-Buffering':'no','x-request-id':attemptId,'x-should-retry':'false'});
      await emit(chunk({role:'assistant'},null));
    }
    await emit(chunk({content},null));
  };
  const result=request.provider==='anthropic'
    ? await runAnthropicChatStream(request,secret,options,send)
    : request.provider==='gemini' ? await runGeminiChatStream(request,secret,options,send)
      : await runCompatibleChatStream(request,secret,options,send);
  if(!res.headersSent)return result;
  try {
    if(result.status==='completed'||result.status==='incomplete'){
      await emit(chunk({},result.status==='completed'?'stop':'length'));
      if(request.includeUsage){
        const {inputTokens,outputTokens,totalTokens,cachedInputTokens,reasoningTokens}=result.usage;
        await emit({...envelope,choices:[],usage:inputTokens===null||outputTokens===null||totalTokens===null?null:{
          prompt_tokens:inputTokens,completion_tokens:outputTokens,total_tokens:totalTokens,
          ...(cachedInputTokens===null?{}:{prompt_tokens_details:{cached_tokens:cachedInputTokens}}),
          ...(reasoningTokens===null?{}:{completion_tokens_details:{reasoning_tokens:reasoningTokens}}),
        }});
      }
      await emit('[DONE]');
    } else {
      await emit({error:{message:'The stream did not complete; do not retry automatically',
        type:'server_error',code:result.status==='unknown'?'provider_outcome_unknown':'provider_failed',param:null}});
    }
    const delivered=once(res,'finish',{signal});
    res.end();
    await delivered;
  } catch {
    // No synthetic success or JSON fallback on a disconnected stream.
    res.destroy();
    if(result.status==='completed')return {...result,status:'incomplete',text:''};
  }
  return result;
}
