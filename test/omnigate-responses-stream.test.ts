import type { Response as ExpressResponse } from 'express';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { sdkInput } from '../src/gateway/omnigate-inference.js';
import { writeResponseEvent } from '../src/gateway/omnigate-responses-stream.js';
import { loadSqlite } from '../src/monitor/audit.js';
import { TokenUsageLedger } from '../src/observability/token-usage.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { runResponsesStream } from '../src/providers/responses-text-stream.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';

const local = globalThis.fetch;
const secret = 'k7HnP9Q-' + randomBytes(16).toString('hex');
const caller = 'fixture-gateway-credential';
const model = 'openai/fixture';
const input = 'private-input-only';
const request = {model,input,stream:true};
const typedContents = [{type:'input_text',text:'split-输入-1'},{type:'input_text',text:'  preserve-part-2  '}];
const typedInput = [{type:'message',role:'user',content:typedContents}];
const typedRequest = {...request,input:typedInput,store:false};
const prior = [
  {role:'system',content:'Fixture system text.'},
  {role:'user',content:'Fixture prior question.'},
  {type:'message',role:'assistant',content:'Fixture earlier answer.'},
];
const dialogueRequest = {...typedRequest,input:[...prior,...typedInput]};
const streamCases=[['flat input',request],['ordered text parts',typedRequest],
  ['caller-supplied dialogue',dialogueRequest]] as const;
const args = {provider:'openai',model:'fixture',input,stream:true} as const;
const provider = {apiKeyEnv:'SIGILRAIL_PROVIDER_RESPONSES_TEST',clientIds:['key:owner'],models:['fixture'],maxOutputTokens:64};
const settings = {openai:provider,openaiCompatibleCatalog:true,openaiCompatibleInference:true,openaiResponsesStreaming:true};
const usage = {input_tokens:10,output_tokens:4,total_tokens:14,
  input_tokens_details:{cached_tokens:3},output_tokens_details:{reasoning_tokens:2}};
const meta = {id:'resp_internal',model:'fixture',object:'response',instructions:input,metadata:{hidden:secret}};
const message = {type:'message',role:'assistant',id:'msg_internal'};
const part = {type:'output_text',annotations:[],logprobs:[]};
const idx = {item_id:message.id,output_index:0,content_index:0};
const delta = (text:string) => ({type:'response.output_text.delta',...idx,delta:text,logprobs:[],obfuscation:secret});
const opening = [
  {type:'response.created',response:{...meta,status:'in_progress',output:[]}},
  {type:'response.in_progress',response:{...meta,status:'in_progress',output:[]}},
  {type:'response.output_item.added',output_index:0,item:{...message,status:'in_progress',content:[]}},
  {type:'response.content_part.added',...idx,part:{...part,text:''}},
];
const first = 'Hi, ';
const last = '你好 🛰️!';
const answer = first+last;
const item = {...message,content:[{...part,text:answer}],status:'completed'};
const complete = {type:'response.completed',response:{...meta,status:'completed',output:[item],usage}};
const normal = [...opening,delta(first),delta(last),
  {type:'response.output_text.done',...idx,text:answer,logprobs:[]},
  {type:'response.content_part.done',...idx,part:{...part,text:answer}},
  {type:'response.output_item.done',output_index:0,item},complete];
const encode = (items:{type:string;[field:string]:unknown}[],start=0) => items.map((e,i)=>
  'event: '+e.type+'\r\ndata: '+JSON.stringify({...e,sequence_number:start+i})+'\r\n\r\n').join('');
const headers = {'content-type':'text/event-stream; charset=utf-8','x-upstream-private':secret};
const latch = () => {
  let open!:()=>void;
  const wait = new Promise<void>(resolve=>{open=resolve;});
  return {open,wait};
};
const clauses = (text:string)=>text.split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6)));

let gw:Gateway|undefined, server:Server|undefined, dir:string|undefined;
let base='', outbound=0;
afterEach(async()=>{
  server?.closeAllConnections();
  await gw?.stop(); gw=undefined;
  if (server) await new Promise<void>(resolve=>server!.close(()=>resolve()));
  if (dir) rmSync(dir,{recursive:true,force:true});
  dir=undefined; server=undefined; outbound=0;
  vi.restoreAllMocks();vi.unstubAllEnvs();
});

async function serve(onCall:(res:ServerResponse,index:number)=>void, expectedInput:unknown=input){
  server=createServer((req,res)=>{
    let body='';
    req.on('data',chunk=>{body+=chunk;});
    req.once('end',()=>{
      expect(req.headers.authorization).toBe('Bearer '+secret);
      expect(req.headers.accept).toBe('text/event-stream');
      expect(req.headers['x-custom']).toBeUndefined();
      expect(JSON.parse(body)).toEqual({model:'fixture',input:expectedInput,stream:true,store:false,max_output_tokens:64});
      onCall(res,++outbound);
    });
  });
  await new Promise<void>(resolve=>server!.listen(0,'127.0.0.1',resolve));
  const destination='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  vi.spyOn(globalThis,'fetch').mockImplementation((target,init)=>{
    expect(target).toBe('https://api.openai.com/v1/responses');
    expect(init?.redirect).toBe('manual');
    return local(destination,init);
  });
}
async function start(hub:unknown=settings,file?:string){
  vi.stubEnv(provider.apiKeyEnv,secret);
  gw = new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],
    auth:{strategy:'api-key',apiKeys:[{name:'owner',key:caller},{name:'other',key:'other-test-key'}]},
    modelHub:ModelHubSchema.parse(hub),...(file?{tokenIntelligence:{enabled:true,sqlitePath:file}}:{})});
  await gw.start(); base='http://127.0.0.1:'+gw.address()!.port;
}
const call = (path='/v1/responses',body:unknown=request,key=caller,extra:Record<string,string>={},signal?:AbortSignal)=>
  local(base+path,{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json','x-custom':'private',...extra},
    body:JSON.stringify(body),signal});
const read = (path:string)=>local(base+path,{headers:{authorization:'Bearer '+caller}});

it('requires all opt-ins, current authority and an exact alias; no widening to Chat, tools, native calls or replay',async()=>{
  for(const field of ['openai','openaiCompatibleCatalog','openaiCompatibleInference']){
    expect(ModelHubSchema.safeParse({...settings,[field]:undefined}).success).toBe(false);
  }
  expect(sdkInput('responses',request)).toBeUndefined();
  expect(Object.isFrozen(sdkInput('responses',request,true))).toBe(true);
  await serve(res=>res.end());
  await start({...settings,openaiResponsesStreaming:undefined});
  expect((await call()).status).toBe(400);
  expect((await call(undefined,typedRequest)).status).toBe(400);
  expect((await call(undefined,dialogueRequest)).status).toBe(400);
  await gw!.stop();
  await start();
  for(const values of [{model:'anthropic/fixture'},{instructions:'a'},
    {tools:[]},{store:true},{input:'界'.repeat(2731)},{previous_response_id:'response'},{stream_options:{}}]){
    expect((await call(undefined,{...request,...values})).status).toBe(400);
  }
  for(const body of [
    {...typedRequest,model:'anthropic/fixture'},
    {...typedRequest,input:[]},
    {...typedRequest,input:[...typedInput,...typedInput]},
    {...typedRequest,input:[{...typedInput[0],role:'assistant'}]},
    {...typedRequest,input:[{...typedInput[0],role:'system'}]},
    {...typedRequest,input:[{...typedInput[0],content:[]}]},
    {...typedRequest,input:[{...typedInput[0],content:Array(9).fill(typedContents[0])}]},
    {...typedRequest,input:[{...typedInput[0],content:[{type:'input_image',image_url:'fixture-only'}]}]},
    {...typedRequest,input:[{...typedInput[0],content:[{type:'input_text',text:' '}]}]},
    {...typedRequest,input:[{...typedInput[0],content:[{type:'input_text',text:'界'.repeat(2730)},
      {type:'input_text',text:'界'}]}]},
    {...typedRequest,instructions:'unsupported'},
    {...dialogueRequest,input:dialogueRequest.input.slice(0,-1)},
    {...dialogueRequest,input:[...prior,{role:'system',content:'Duplicate system'},...typedInput]},
    {...dialogueRequest,input:[{...prior[0],role:'developer'},...prior.slice(1),...typedInput]},
    {...dialogueRequest,input:[...prior.slice(0,-1),{...prior[2],id:'previous_output'},...typedInput]},
    {...dialogueRequest,input:[...prior.slice(0,-1),{...prior[2],phase:'final_answer'},...typedInput]},
    {...dialogueRequest,input:[...prior.slice(0,-1),{type:'reasoning',encrypted_content:'not text'},...typedInput]},
    {...dialogueRequest,input:[...Array.from({length:17},(_,i)=>({role:i%2?'assistant':'user',content:'x'}))]},
    {...dialogueRequest,input:[{...prior[0],content:'界'.repeat(2730)},...prior.slice(1),...typedInput]},
  ])expect((await call(undefined,body)).status).toBe(400);
  const atBound=Array.from({length:8},()=>({type:'input_text',text:'界'.repeat(341)+'x'}));
  const parsed=sdkInput('responses',{...typedRequest,input:[{role:'user',content:atBound}]},true);
  expect(parsed?.input).toEqual([{role:'user',content:atBound}]);
  expect(parsed && typeof parsed.input!=='string' && Object.isFrozen(parsed.input) &&
    Object.isFrozen(parsed.input[0]) && Object.isFrozen(parsed.input[0]?.content) &&
    Array.isArray(parsed.input[0]?.content) && parsed.input[0].content.every(Object.isFrozen)).toBe(true);
  const atHistoryBound=[{role:'system',content:'界'.repeat(2727)}, {role:'user',content:'abcde'},
    {role:'assistant',content:'xy'},{role:'user',content:[{type:'input_text',text:'OK'},{type:'input_text',text:'!!'}]}];
  expect(sdkInput('responses',{...dialogueRequest,input:atHistoryBound},true)?.input).toEqual(atHistoryBound);
  expect(sdkInput('responses',{...dialogueRequest,input:[{role:'user',content:'hi'}]},true)?.input)
    .toEqual([{role:'user',content:'hi'}]);
  const maxTurns=[prior[0],...Array.from({length:15},(_,i)=>({role:i%2?'assistant':'user',content:'x'}))];
  expect(sdkInput('responses',{...dialogueRequest,input:maxTurns},true)?.input).toEqual(maxTurns);
  expect((await call('/v1/chat/completions',{model,stream:true,messages:[{role:'user',content:'hi'}]})).status).toBe(400);
  expect((await call('/api/v1/ai/inference',args)).status).toBe(400);
  expect((await call(undefined,request,caller,{'Last-Event-ID':'2'})).status).toBe(400);
  expect((await call('/v1/responses?stream=true')).status).toBe(400);
  expect((await call(undefined,request,'other-test-key')).status).toBe(403);
  expect((await call(undefined,request,caller,{origin:'https://outside.invalid'})).status).toBe(403);
  expect((await call(undefined,{...request,model:'openai/missing'})).status).toBe(404);
  expect((await call(undefined,{...typedRequest,model:'openai/missing'})).status).toBe(404);
  expect((await call(undefined,{...dialogueRequest,model:'openai/missing'})).status).toBe(404);
  expect((await call(undefined,dialogueRequest,caller,{'Last-Event-ID':'2'})).status).toBe(400);
  expect((await call(undefined,typedRequest,caller,{'Last-Event-ID':'2'})).status).toBe(400);
  expect(outbound).toBe(0);
});

it.each(streamCases)(
  'streams %s before completion, retains SI limits, persists one private observation and rechecks revocation',
  async(_label,payload)=>{
  dir=mkdtempSync(join(tmpdir(),'responses-stream-'));
  const keys={file:join(dir,'keys.sqlite'),storeId:randomUUID(),integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_STREAM_TEST',issuerClientIds:['key:owner']};
  const file=join(dir,'usage.sqlite');
  vi.stubEnv(keys.integrityKeyEnv,randomBytes(32).toString('base64url'));
  UniversalModelKeys.open(keys,true).clear();
  new TokenUsageLedger({enabled:true},file).close();
  const hub={...settings,universalKeys:keys};
  const release=latch();
  await serve(res=>{
    res.writeHead(200,headers);
    res.write(encode(normal.slice(0,5)));
    void release.wait.then(()=>res.end(encode(normal.slice(5),5)));
  },payload.input);
  await start(hub,file);
  const feature=await (await read('/api/v1/admin/feature-control')).json();
  expect(feature.features.find((r:{id:string})=>r.id==='openai-responses-sse')).toMatchObject({
    effective:true,action:'deployment',maturity:'experimental',restartRequired:true,
  });
  const mint=await call('/api/v1/ai/keys',{models:[model],rpm:3,concurrency:1,ttlSeconds:60});
  expect(mint.status).toBe(201);
  const {key,apiKey}=await mint.json();
  const response=await call(undefined,payload,apiKey);
  expect(response.status).toBe(200);
  expect(response.headers.get('x-should-retry')).toBe('false');
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(response.headers.get('x-upstream-private')).toBeNull();
  const reader=response.body!.getReader(),decoder=new TextDecoder();
  let wire='';
  try {
    while(!wire.includes('"delta":"Hi, "')){
      const part=await reader.read();
      expect(part.done).toBe(false);
      wire+=decoder.decode(part.value,{stream:true});
    }
    expect(wire).not.toContain('response.completed');
    expect((await call(undefined,payload,apiKey)).status).toBe(429);
  } finally { release.open(); }
  for(;;){
    const part=await reader.read();
    if(part.done)break;
    wire+=decoder.decode(part.value,{stream:true});
  }
  const events=clauses(wire);
  expect(events.map(e=>e.sequence_number)).toEqual(events.map((_,i)=>i));
  expect(events.filter(e=>e.type==='response.output_text.delta').map(e=>e.delta).join('')).toBe(answer);
  expect(events.at(-1)).toMatchObject({type:'response.completed',response:{model,usage,output:[{content:[{text:answer}]}]}});
  const result=await (await read('/api/v1/ai/keys')).json();
  expect(result.keys[0]).toMatchObject({id:key.id,localAttempts:1,observedTokens:14,reportedUsageAttempts:1});
  await gw!.stop();
  await start(hub,file);
  const page=await (await read('/api/v1/token-usage')).json();
  expect(page.events).toHaveLength(1);
  expect(page.events[0]).toMatchObject({source:'model-hub',attemptId:response.headers.get('x-request-id'),
    invocationSurface:'si-key',siKeyId:key.id,status:'success',totalTokens:14,cachedInputTokens:3,reasoningTokens:2,cost:null});
  const revoke=await local(base+'/api/v1/ai/keys/'+key.id,{method:'DELETE',headers:{authorization:'Bearer '+caller}});
  expect(revoke.status).toBe(204);
  expect((await call(undefined,payload,apiKey)).status).toBe(401);
  expect(outbound).toBe(1);
  await gw!.stop(); gw=undefined;
  const db=new (loadSqlite()!.DatabaseSync)(file,{readOnly:true});
  try {
    const rows=db.prepare('SELECT metadata FROM token_usage_v1').all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(answer);
    for(const hidden of [caller,apiKey,secret,input,...typedContents.map(part=>part.text),
      ...prior.map(turn=>turn.content),message.id,meta.id]){
      expect(wire).not.toContain(hidden);
      expect(JSON.stringify(rows)).not.toContain(hidden);
    }
  } finally {db.close();}
});

it('does not send credentials, raw errors or success after ambiguous EOF, and preserves known incomplete usage',async()=>{
  dir=mkdtempSync(join(tmpdir(),'responses-errors-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  await serve((res,n)=>{
    res.writeHead(200,headers);
    const prefix=[...opening,delta(first)];
    if(n===1) res.end(encode([...prefix,delta(secret.slice(0,7)),delta(secret.slice(7))]));
    else if(n===2) res.end(encode(prefix));
    else if(n===3) res.end(encode([...prefix,{type:'response.incomplete',response:{...meta,status:'incomplete',usage}}]));
    else if(n===4) res.end(encode([...prefix,{type:'response.failed',response:{...meta,status:'failed',error:{message:secret},usage}}]));
    else if(n===5) res.end(encode([...normal,complete]));
    else res.end('data: [DONE]\n\n');
  });
  await start(settings,file);
  const unknownIds:string[]=[];
  for(const code of ['provider_outcome_unknown','provider_outcome_unknown','provider_incomplete','provider_failed','provider_outcome_unknown']){
    const response=await call();
    if(code==='provider_outcome_unknown')unknownIds.push(response.headers.get('x-request-id')!);
    const wire=await response.text();
    expect(clauses(wire).at(-1)).toMatchObject({type:'error',code});
    expect(wire).not.toContain('response.completed');
    expect(wire).not.toContain(secret.slice(0,7));
    expect(wire).not.toContain(secret.slice(7));
  }
  expect((await call()).status).toBe(502);
  await gw!.stop();
  await start(settings,file);
  const items=(await (await read('/api/v1/token-usage')).json()).events;
  expect(items).toHaveLength(6);
  expect(items.filter((e:{totalTokens:number|null})=>e.totalTokens===null)).toHaveLength(4);
  expect(new Set(unknownIds).size).toBe(3);
  for(const attemptId of unknownIds){
    expect(items).toContainEqual(expect.objectContaining({attemptId,status:'unknown',totalTokens:null,completeness:'Unknown',cost:null}));
  }
  expect(items).toEqual(expect.arrayContaining(['failed','incomplete'].map(status=>
    expect.objectContaining({status,totalTokens:14,cost:null}))));
  expect(outbound).toBe(6);
});

it.each(streamCases)(
  'distinguishes cancellation from timeout for %s without retry or provisional counts',async(_label,payload)=>{
  const closed=[latch(),latch(),latch()];
  await serve((res,n)=>{
    res.once('close',()=>closed[n-1]!.open());
    res.writeHead(200,headers);
    // Even a well-formed completed event is provisional until clean EOF.
    res.write(encode(n===3?normal:normal.slice(0,5)));
  },payload.input);
  dir=mkdtempSync(join(tmpdir(),'responses-abort-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  await start({...settings,openai:{...provider,timeoutMs:1000}},file);
  const ac=new AbortController();
  const stream=await call(undefined,payload,caller,{},ac.signal);
  await stream.body!.getReader().read();
  ac.abort();
  await closed[0]!.wait;
  const timed=await call(undefined,payload);
  const late=await call(undefined,payload);
  await Promise.all([timed,late].map(async response=>{
    expect(response.status).toBe(200);
    const reader=response.body!.getReader();
    const decoder=new TextDecoder();
    let wire='';
    const readUntilEnd=async()=>{
      for(;;){
        const {done,value}=await reader.read();
        if(done)return;
        wire+=decoder.decode(value,{stream:true});
      }
    };
    await expect(readUntilEnd()).rejects.toThrow();
    expect(wire).toContain('response.output_text.delta');
    expect(wire).not.toContain('response.completed');
  }));
  await Promise.all(closed.map(x=>x.wait));
  await gw!.stop();
  await start(settings,file);
  const items=(await (await read('/api/v1/token-usage')).json()).events;
  expect(items).toHaveLength(3);
  for(const response of [stream,timed,late]){
    expect(items).toContainEqual(expect.objectContaining({attemptId:response.headers.get('x-request-id'),
      status:response===stream?'cancelled':'timeout',totalTokens:null,cost:null,completeness:'Unknown'}));
  }
  expect(outbound).toBe(3);
});

it('holds a real corked HTTP socket until drain, and releases drain listeners on cancellation',async()=>{
  const ready=latch(),proceed=latch(),done=latch();
  let resumed=false;
  server=createServer((_req,res)=>{
    res.cork();
    const ac=new AbortController();
    const request=writeResponseEvent(res as ExpressResponse,'a'.repeat(96*1024),ac.signal);
    expect(res.writableNeedDrain).toBe(true);
    ready.open();
    void proceed.wait.then(()=>res.uncork());
    void request.then(async()=>{
      resumed=true;
      res.cork();
      const blocked=writeResponseEvent(res as ExpressResponse,'b'.repeat(96*1024),ac.signal);
      ac.abort();
      await expect(blocked).rejects.toThrow();
      expect(res.listenerCount('drain')).toBe(0);
      res.uncork();
      res.end();
      done.open();
    });
  });
  await new Promise<void>(resolve=>server!.listen(0,'127.0.0.1',resolve));
  const result=local('http://127.0.0.1:'+(server.address() as AddressInfo).port);
  await ready.wait;
  await new Promise(resolve=>setImmediate(resolve));
  expect(resumed).toBe(false);
  proceed.open();
  expect((await (await result).text()).length).toBe(192*1024);
  await done.wait;
  expect(resumed).toBe(true);
});

it('parses split UTF-8/CRLF and multi-line data; waits for each downstream write before sending another',async()=>{
  const bytes=Buffer.from(': comment\r\n\r\n'+encode(normal).replace(',"sequence_number"',',\r\ndata: "sequence_number"')+'data: [DONE]\r\n\r\n');
  const chunks=new ReadableStream<Uint8Array>({start(controller){
    for(const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  }});
  vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(chunks,{headers}));
  const seen:string[]=[],sent=latch(),ready=latch();
  const work=runResponsesStream(args,secret,{maxOutputTokens:64,signal:AbortSignal.timeout(5000)},async value=>{
    seen.push(value);sent.open();await ready.wait;
  });
  await sent.wait;
  expect(seen).toEqual([first]);
  ready.open();
  expect(await work).toMatchObject({status:'completed',text:answer,usage:{totalTokens:14}});
  expect(seen.join('')).toBe(answer);
});

it('fails closed on malformed, oversized, reordered, resumed, inconsistent and unsupported upstream streams',async()=>{
  const good=encode(normal);
  const malformed=[
    ': '+'x'.repeat(65537),
    ': comment\n'.repeat(27000),
    encode([...opening,delta('a'.repeat(32769))]),
    encode([...opening,...Array.from({length:2049},()=>delta(''))]),
    good.replace('event: response.created','event: response.failed'),
    good.replace('"sequence_number":2','"sequence_number":1'),
    good.replace('"sequence_number":2','"sequence_number":3'),
    good.replace('"output_index":0','"output_index":1'),
    good.replace('"content_index":0','"content_index":2'),
    good.replace('"item_id":"msg_internal"','"item_id":"other"'),
    good.replace('"delta":"Hi, "','"delta":"changed"'),
    good.replace('response.content_part.added','response.reasoning_text.delta'),
    encode([...normal.slice(0,-1),{...complete,response:{...complete.response,id:'other'}}]),
    encode([...normal.slice(0,-1),{...complete,response:{...complete.response,model:'other'}}]),
    encode([...normal.slice(0,-1),{...complete,response:{...complete.response,output:[item,item]}}]),
    encode([...normal,complete]), good+'data: partial',
    encode([...opening,{type:'response.function_call_arguments.delta',...idx}]),
    encode([...opening,{type:'response.refusal.delta',...idx}]),
    encode([...opening,{type:'response.new_unknown_event',...idx}]), Uint8Array.of(255),
  ];
  const outbound=vi.spyOn(globalThis,'fetch');
  const run=()=>runResponsesStream(args,secret,{maxOutputTokens:64,signal:AbortSignal.timeout(5000)},async()=>{});
  for(const value of malformed){
    outbound.mockResolvedValueOnce(new Response(value,{headers}));
    expect((await run()).status).toBe('unknown');
  }
  for(const res of [Response.json({}),new Response(null,{status:204}),new Response(good,{headers:{...headers,'content-length':'300000'}})]){
    outbound.mockResolvedValueOnce(res);
    expect((await run()).status).toBe('unknown');
  }
  outbound.mockRejectedValueOnce(new Error(secret));
  expect(await run()).toEqual({status:'unknown',reason:'transport'});
  outbound.mockResolvedValueOnce(new Response(null,{status:429}));
  expect(await run()).toEqual({status:'failed',reason:'provider-rejected'});
  expect(outbound).toHaveBeenCalledTimes(malformed.length+5);
});

it('shares the two outbound slots and rolling six attempts; absent counts are not reported as zero',async()=>{
  const release=latch();
  await serve((res,n)=>{
    res.writeHead(200,headers);
    res.write(encode(normal.slice(0,5)));
    const ending=[...normal.slice(5,-1),{...complete,response:{...complete.response,usage:null}}];
    if(n<=2) void release.wait.then(()=>res.end(encode(ending,5)));
    else res.end(encode(ending,5));
  });
  await start();
  const running=await Promise.all([call(),call()]);
  try {
    expect((await call()).status).toBe(429);
    expect(outbound).toBe(2);
  } finally {release.open();}
  for(const response of running){
    const events=clauses(await response.text());
    expect(events.at(-1)).toMatchObject({type:'response.completed',response:{usage:null}});
  }
  for(let i=0;i<4;i++)expect(clauses(await (await call()).text()).at(-1).type).toBe('response.completed');
  expect((await call()).status).toBe(429);
  expect(outbound).toBe(6);
});

it('keeps bounded ledger overflow visible and never treats observation failure as authority',()=>{
  const ledger=new TokenUsageLedger({enabled:true},undefined,Date.now,undefined,true);
  try {
    for(let i=0;i<258;i++)ledger.observeModelHub({
      attemptId:randomUUID(),gatewayIdentity:'key:owner',provider:'openai',requestedModel:'fixture',actualModel:null,
      invocationSurface:'sdk',status:'unknown',durationMs:0,
    });
    expect(ledger.localDropped).toBe(2);
  } finally {ledger.close();}
});

it('does not silently turn a failed or incomplete provider start into a stream',async()=>{
  await serve((res,n)=>{
    if(n===1){res.writeHead(429);res.end(secret);return;}
    res.writeHead(200,headers);
    res.end(encode([opening[0]!,{type:'response.incomplete',response:{...meta,status:'incomplete',usage}}]));
  });
  await start();
  for(const [status,reason] of [[502,'provider_failed'],[422,'provider_incomplete']] as const){
    const response=await call();
    expect(response.status).toBe(status);
    expect(response.headers.get('x-should-retry')).toBe('false');
    const text=await response.text();
    expect(text).not.toContain(secret);
    expect(JSON.parse(text).error.code).toBe(reason);
  }
  expect(outbound).toBe(2);
});
