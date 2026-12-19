import { once } from 'node:events';
import type { Response } from 'express';
import { runResponsesStream } from '../providers/responses-text-stream.js';
import type { InferenceResult, TextOptions } from '../providers/text-transport.js';

// Unlike droppable tool progress, a missing delta corrupts the final answer.
// No queues, coalescing or retries. The caller's signal covers close and timeout.
export async function writeResponseEvent(res: Response, frame: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (res.destroyed || res.writableEnded || res.writableLength + Buffer.byteLength(frame) > 128 * 1024) {
    throw new Error('Stream closed or at capacity');
  }
  if (!res.write(frame)) await once(res, 'drain', {signal});
}

/** The first safe delta starts SSE. Until then use the existing sanitized HTTP error path. */
export async function streamResponsesText(res: Response, request: Parameters<typeof runResponsesStream>[0],
  secret: string, options: TextOptions, attemptId: string): Promise<InferenceResult> {
  const {signal} = options;
  const id = 'msg_'+attemptId;
  const created = {
    id:'resp_'+attemptId, object:'response', created_at:Math.floor(Date.now()/1000), model:request.provider+'/'+request.model,
    error:null, incomplete_details:null, instructions:null, parallel_tool_calls:false, tools:[], tool_choice:'none', store:false,
  };
  const message = {id, type:'message',role:'assistant'};
  const part = {type:'output_text', annotations:[],logprobs:[]};
  const indices = {item_id:id,output_index:0,content_index:0};
  let sequence = 0;
  let bytes = 0;
  const emit = async (type: string, fields: Record<string,unknown>) => {
    const frame = 'event: '+type+'\ndata: '+JSON.stringify({type, sequence_number:sequence++, ...fields})+'\n\n';
    bytes += Buffer.byteLength(frame);
    if (bytes > 768 * 1024) throw new Error('Stream at capacity');
    await writeResponseEvent(res,frame,signal);
  };
  const result = await runResponsesStream(request, secret, options, async delta => {
    if (!sequence) {
      res.set({'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store, no-transform',
        'X-Accel-Buffering':'no','x-request-id':attemptId,'x-should-retry':'false'});
      await emit('response.created',{response:{...created, status:'in_progress',output:[],usage:null}});
      await emit('response.output_item.added',{output_index:0,item:{...message,status:'in_progress',content:[]}});
      await emit('response.content_part.added',{...indices,part:{...part,text:''}});
    }
    await emit('response.output_text.delta',{...indices,delta,logprobs:[]});
  });
  // Failure before the first write is still an HTTP error, not a 200 event stream.
  if (!res.headersSent) return result;
  try {
    if (result.status === 'completed') {
      const {text,usage} = result;
      await emit('response.output_text.done',{...indices,text,logprobs:[]});
      const final = {...part,text};
      await emit('response.content_part.done',{...indices,part:final});
      const item = {...message,status:'completed',content:[final]};
      await emit('response.output_item.done',{output_index:0,item});
      const {inputTokens,outputTokens,totalTokens,cachedInputTokens,reasoningTokens} = usage;
      await emit('response.completed',{response:{...created,status:'completed',output:[item],
        usage:inputTokens===null || outputTokens===null || totalTokens===null ? null : {
          input_tokens:inputTokens,output_tokens:outputTokens,total_tokens:totalTokens,
          input_tokens_details:{cached_tokens:cachedInputTokens},output_tokens_details:{reasoning_tokens:reasoningTokens},
        }}});
    } else {
      const code = result.status === 'unknown' ? 'provider_outcome_unknown' : 'provider_'+result.status;
      await emit('error',{code,message:'The stream did not complete; do not retry automatically',param:null});
    }
    const finished = once(res,'finish',{signal});
    res.end();
    await finished;
  } catch {
    // Slow consumer, channel loss or timeout: no synthetic completion and no
    // second JSON body. Preserve any already-observed provider token counts.
    res.destroy();
    if (result.status === 'completed') return {...result,status:'incomplete',text:''};
  }
  return result;
}
