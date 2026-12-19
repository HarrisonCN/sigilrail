import { SseParser, type SseEvent } from '../transport/sse-parser.js';
import { maxResponseBytes, type InferenceResult, type TextRequest } from './text-transport.js';

function check(value: unknown): asserts value {
  if (!value) throw new Error('Invalid text stream');
}

/** Keep a suffix that can still complete the exact nonempty credential. */
export function safeTextPrefix(value: string, credential: string): number {
  check(!value.includes(credential));
  for (let count=Math.min(value.length,credential.length-1);count>0;count--) {
    if (value.endsWith(credential.slice(0,count))) return value.length-count;
  }
  return value.length;
}

/** Bounded strict UTF-8 SSE, one awaited consumer and no resumption. */
export async function readTextEvents(body:ReadableStream<Uint8Array>,signal:AbortSignal,
  accept:(event:SseEvent)=>Promise<void>):Promise<void> {
  const reader=body.getReader(), utf8=new TextDecoder('utf-8',{fatal:true});
  const pending:SseEvent[]=[];
  let bytes=0,frames=0;
  const parser=new SseParser(event=>{
    check(++frames<=2048 && pending.length<64 && Buffer.byteLength(event.data)<=64*1024);
    pending.push(event);
  },64*1024);
  try {
    for(;;){
      signal.throwIfAborted();
      const {value,done}=await reader.read();
      if(done)break;
      bytes+=value.byteLength;
      check(bytes<=maxResponseBytes);
      for(let i=0;i<value.length;i+=2048){
        parser.push(utf8.decode(value.subarray(i,i+2048),{stream:true}));
        for(const event of pending){
          signal.throwIfAborted();
          await accept(event);
        }
        pending.length=0;
      }
    }
    signal.throwIfAborted();
    check(!utf8.decode()&&!parser.incomplete);
  } finally {
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}

/** Fixed endpoint supplied by the compiled provider, never the caller. */
export async function exchangeTextStream(request:TextRequest,signal:AbortSignal,
  decode:(body:ReadableStream<Uint8Array>)=>Promise<InferenceResult>):Promise<InferenceResult> {
  let response:Response;
  try {
    response=await fetch(request.endpoint,{
      method:'POST',redirect:'manual',signal,
      headers:{...request.headers,'content-type':'application/json',accept:'text/event-stream'},
      body:JSON.stringify(request.payload),
    });
  } catch {return {status:'unknown',reason:'transport'};}
  if(response.status!==200||!response.body||
     !/^text\/event-stream(?:\s*;\s*charset\s*=\s*"?utf-8"?)?\s*$/i.test(response.headers.get('content-type')??'')||
     Number(response.headers.get('content-length'))>maxResponseBytes){
    await response.body?.cancel().catch(()=>{});
    return [400,401,403,404,422,429].includes(response.status)?{status:'failed',reason:'provider-rejected'}:
      {status:'unknown',reason:'transport'};
  }
  try{return await decode(response.body);}
  catch{return {status:'unknown',reason:'malformed-response'};}
}
