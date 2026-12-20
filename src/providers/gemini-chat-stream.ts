import { normalizeTokenUsage } from '../observability/token-normalize.js';
import { geminiModelsEndpoint, geminiTextPayload, type GeminiDialogue } from './gemini-text.js';
import { geminiModelId } from './model-hub-config.js';
import { exchangeTextStream, readTextEvents, safeTextPrefix } from './text-stream-transport.js';
import { actualTextModel, bodySchema as object, type InferenceResult, type TextOptions } from './text-transport.js';

export type GeminiChatStream=Readonly<{provider:'gemini';model:string;input:string|GeminiDialogue['input'];stream:true;includeUsage:boolean}>;

function check(ok:unknown):asserts ok {
  if(!ok)throw new Error('Unsupported Gemini stream frame');
}
const stopReason=(v:unknown)=>v==='STOP'||v==='MAX_TOKENS';
const usageKeys=['promptTokenCount','candidatesTokenCount','totalTokenCount','cachedContentTokenCount',
  'thoughtsTokenCount','toolUsePromptTokenCount'] as const;

/** A single text candidate, explicit finish reason and clean end of the HTTP body. */
export function runGeminiChatStream(req:GeminiChatStream,secret:string,options:TextOptions,
  send:(delta:string)=>Promise<void>):Promise<InferenceResult> {
  if(!geminiModelId.test(req.model))return Promise.resolve({status:'failed',reason:'provider-rejected'});
  return exchangeTextStream({
    endpoint:geminiModelsEndpoint+encodeURIComponent(req.model)+':streamGenerateContent?alt=sse',
    headers:{'x-goog-api-key':secret},
    payload:geminiTextPayload(req.input,options.maxOutputTokens),
  },options.signal,async body=>{
    const state:{actual:string|null;responseId:string|null;terminal:null|{finish:'completed'|'incomplete';metadata:unknown}}=
      {actual:null,responseId:null,terminal:null};
    let text='',held='',encoded=0;
    await readTextEvents(body,options.signal,async frame=>{
      check(!state.terminal&&frame.event==='message'&&frame.id===undefined);
      const event:unknown=JSON.parse(frame.data);
      check(object(event)&&event.error===undefined);
      if(event.responseId!==undefined){
        check(typeof event.responseId==='string'&&event.responseId.length>0&&event.responseId.length<=256&&
          (state.responseId===null||state.responseId===event.responseId));
        state.responseId=event.responseId;
      }
      if(event.modelVersion!==undefined){
        const id=actualTextModel(event.modelVersion);
        check(id&&(state.actual===null||state.actual===id));
        state.actual=id;
      }
      if(event.promptFeedback!==undefined){
        check(object(event.promptFeedback));
        const reason=event.promptFeedback.blockReason;
        check(reason===undefined||reason===''||reason==='BLOCK_REASON_UNSPECIFIED');
      }
      check(Array.isArray(event.candidates)&&event.candidates.length===1);
      const candidate:unknown=event.candidates[0];
      check(object(candidate)&&(candidate.index===undefined||candidate.index===0));
      const reason=candidate.finishReason;
      check(reason===undefined||reason===''||reason==='FINISH_REASON_UNSPECIFIED'||stopReason(reason));
      const content=candidate.content;
      if(content!==undefined){
        check(object(content)&&(content.role===undefined||content.role==='model')&&Array.isArray(content.parts)&&content.parts.length<=32);
        for(const part of content.parts){
          check(object(part)&&(part.thought===undefined||part.thought===false)&&typeof part.text==='string'&&
            !/[\uD800-\uDFFF]/u.test(part.text)&&
            Object.keys(part).every(k=>k==='text'||k==='thought'||k==='thoughtSignature'));
          encoded+=Buffer.byteLength(JSON.stringify(part.text))-2;
          check(encoded<=32*1024);
          text+=part.text;
          const combined=held+part.text,cut=safeTextPrefix(combined,secret);
          held=combined.slice(cut);
          if(cut)await send(combined.slice(0,cut));
        }
      } else {
        check(stopReason(reason));
      }
      if(reason==='STOP'||reason==='MAX_TOKENS'){
        check(text.trim());
        const metadata=event.usageMetadata;
        if(metadata!==undefined&&metadata!==null){
          check(object(metadata));
          for(const k of usageKeys){
            const value=metadata[k];
            check(value===undefined||value===null||typeof value==='number'&&Number.isSafeInteger(value)&&value>=0);
          }
        }
        state.terminal={finish:reason==='STOP'?'completed':'incomplete',metadata};
      }
    });
    const final=state.terminal;
    check(final);
    // Previous chunks can have provisional totals. Never add, borrow or treat them as final.
    const normalized=normalizeTokenUsage('gemini',{usageMetadata:final.metadata});
    const usage=final.metadata&&object(final.metadata)&&typeof final.metadata.totalTokenCount==='number'
      ? normalized : {...normalized,totalTokens:null};
    if(held)await send(held);
    return {status:final.finish,requestedModel:req.model,actualModel:state.actual,text,usage};
  });
}
