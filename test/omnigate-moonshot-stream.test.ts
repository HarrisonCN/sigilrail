import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { TokenUsageLedger } from '../src/observability/token-usage.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';

const native=globalThis.fetch, token='fixture-upstream-moonshot-key', model='moonshot/fixture-kimi';
const request={model,messages:[{role:'user',content:'One local question.'}],stream:true,stream_options:{include_usage:true}};
const settings={openaiCompatibleCatalog:true,openaiCompatibleInference:true,moonshotChatStreaming:true,
  moonshot:{apiKeyEnv:'SIGILRAIL_PROVIDER_MOONSHOT_STREAM_TEST',clientIds:['key:owner'],models:['fixture-kimi'],maxOutputTokens:64}};
const counts={prompt_tokens:9,completion_tokens:5,total_tokens:14,cached_tokens:2,
  prompt_tokens_details:{cached_tokens:2,cache_write_tokens:3},completion_tokens_details:{reasoning_tokens:1}};
const hidden='fixture private reasoning';
const common={id:'fixture_private_native_id',object:'chat.completion.chunk',model:'fixture-kimi'};
const data=(value:unknown)=>'data: '+JSON.stringify(value)+'\n\n';
const choice=(delta:unknown,finish_reason:string|null=null,usage?:unknown)=>
  data({...common,choices:[{index:0,delta,finish_reason,usage}]});
const usage=(report:unknown,other={})=>data({...common,choices:[],usage:report,...other});
const done='data: [DONE]\n\n';
const startText=choice({role:'assistant',content:''})+choice({reasoning_content:hidden})+choice({content:'First answer.'});
const terminal=choice({},'stop',{total_tokens:99});
const latch=()=>{let open!:()=>void; const wait=new Promise<void>(resolve=>{open=resolve;});return {open,wait};};

let gateway:Gateway|undefined, server:Server|undefined, dir:string|undefined, url='';
const calls:unknown[]=[];
afterEach(async()=>{
  server?.closeAllConnections();
  await gateway?.stop();gateway=undefined;
  if(server?.listening)await new Promise<void>(resolve=>server!.close(()=>resolve()));
  if(dir)rmSync(dir,{recursive:true,force:true});
  dir=undefined;server=undefined;calls.length=0;vi.restoreAllMocks();vi.unstubAllEnvs();
});
async function serve(reply:(res:ServerResponse,n:number)=>void){
  server=createServer(async(req,res)=>{
    let bytes='';
    for await(const part of req)bytes+=part;
    calls.push({authorization:req.headers.authorization,body:JSON.parse(bytes)});
    res.writeHead(200,{'content-type':'text/event-stream'});
    reply(res,calls.length);
  });
  await new Promise<void>(ready=>server!.listen(0,'127.0.0.1',ready));
  const local='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  vi.spyOn(globalThis,'fetch').mockImplementation((endpoint,init)=>{
    expect(endpoint).toBe('https://api.moonshot.ai/v1/chat/completions');
    expect(init?.redirect).toBe('manual');
    return native(local,init);
  });
}
async function start(modelHub:unknown=settings,file?:string){
  vi.stubEnv(settings.moonshot.apiKeyEnv,token);
  gateway=new Gateway({host:'127.0.0.1',port:0,servers:[],logLevel:'error',
    auth:{strategy:'api-key',apiKeys:[{name:'owner',key:'local-moonshot-owner'}]},modelHub:ModelHubSchema.parse(modelHub),
    ...(file?{tokenIntelligence:{enabled:true,sqlitePath:file}}:{})});
  await gateway.start();url='http://127.0.0.1:'+gateway.address()!.port;
}
const post=(body:unknown=request,signal?:AbortSignal,path='/v1/chat/completions')=>native(url+path,{
  method:'POST',headers:{authorization:'Bearer local-moonshot-owner','content-type':'application/json'},
  body:JSON.stringify(body),signal,
});
const get=(path:string)=>native(url+path,{headers:{authorization:'Bearer local-moonshot-owner'}});
const frames=(wire:string)=>wire.split('\n').filter(l=>l.startsWith('data: ')&&l!=='data: [DONE]').map(l=>JSON.parse(l.slice(6)));
function ledger(){
  dir=mkdtempSync(join(tmpdir(),'moonshot-sse-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  return file;
}

it('keeps Kimi Chat streaming independently opt-in, single-turn and exact-model only',async()=>{
  for(const field of ['moonshot','openaiCompatibleInference','openaiCompatibleCatalog']){
    expect(ModelHubSchema.safeParse({...settings,[field]:undefined}).success).toBe(false);
  }
  await serve(res=>res.end());
  await start({...settings,moonshotChatStreaming:undefined});
  expect((await post()).status).toBe(400);
  const control=await (await get('/api/v1/admin/feature-control')).json();
  expect(control.features.find((f:{id:string})=>f.id==='moonshot-chat-sse')).toMatchObject({
    effective:false,action:'deployment',restartRequired:true,
  });
  await gateway!.stop();
  await start();
  expect((await post({...request,model:'moonshot/elsewhere'})).status).toBe(404);
  expect((await post({...request,messages:[...request.messages,...request.messages]})).status).toBe(400);
  expect((await post({...request,max_completion_tokens:1000})).status).toBe(400);
  expect((await post({model,input:'One local question.',stream:true},undefined,'/v1/responses')).status).toBe(400);
  expect(calls).toHaveLength(0);
});

it('emits answer text before termination; settles only a matching separate usage frame',async()=>{
  const ready=latch(), closed=latch(), file=ledger();
  await serve(res=>{
    res.write(startText);
    void ready.wait.then(()=>res.end(terminal+usage(counts)+done));
    res.once('close',()=>closed.open());
  });
  await start(settings,file);
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined,wire='';
  try {
    const response=await post();
    reader=response.body!.getReader();
    const decoder=new TextDecoder();
    while(!wire.includes('First answer.')){
      const item=await reader.read();
      expect(item.done).toBe(false);
      wire+=decoder.decode(item.value,{stream:true});
    }
    expect(wire).not.toContain('[DONE]');
    ready.open();
    for(;;){
      const item=await reader.read();
      if(item.done)break;
      wire+=decoder.decode(item.value,{stream:true});
    }
  } finally {ready.open();}
  await closed.wait;
  expect(wire.trimEnd().endsWith('data: [DONE]')).toBe(true);
  for(const privateText of [hidden,token,common.id])expect(wire).not.toContain(privateText);
  expect(frames(wire).at(-2)).toMatchObject({model,choices:[{finish_reason:'stop'}]});
  expect(frames(wire).at(-1)).toMatchObject({choices:[],usage:{total_tokens:14,prompt_tokens_details:{cached_tokens:2}}});
  expect(calls).toEqual([{authorization:'Bearer '+token,body:{model:'fixture-kimi',messages:request.messages,
    max_completion_tokens:64,stream:true,stream_options:{include_usage:true}}}]);
  await gateway!.stop();await start(settings,file);
  const {events}=await (await get('/api/v1/token-usage')).json();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({provider:'moonshot',status:'success',totalTokens:14,cacheReadTokens:2,
    cacheWriteTokens:3,reasoningTokens:1,cost:null});
  for(const text of [hidden,token,common.id,'First answer.','One local question.'])expect(JSON.stringify(events)).not.toContain(text);
});

it('does not trust an ambiguous ending or provisional counts; maps caps without inventing tokens',async()=>{
  const file=ledger();
  await serve((res,n)=>res.end([
    startText+terminal+usage(counts),                           // missing sentinel
    startText+usage(counts)+done,                               // missing finish
    startText+terminal+usage(counts)+usage(counts)+done,         // duplicate usage
    startText+terminal+usage(counts,{id:'different'})+done,     // mixed request
    startText+terminal+usage(counts)+done+choice({content:'post terminal'}),
    startText+data({error:{message:hidden}}),                   // raw provider error
    startText+terminal+done,                                    // nested value not authoritative
    startText+terminal+usage({prompt_tokens:9,completion_tokens:5})+done,
    startText+choice({},'length')+usage(counts)+done,
    choice({reasoning_content:hidden})+choice({},'length')+usage(counts)+done,
    startText+terminal+usage({...counts,cached_tokens:6})+done,  // contradictory cache aliases
  ][n-1]));
  await start(settings,file);
  for(let n=0;n<6;n++){
    const wire=await (await post()).text();
    expect(wire).not.toContain('[DONE]');
    expect(wire).not.toContain(hidden);
    expect(frames(wire).at(-1)).toMatchObject({error:{code:'provider_outcome_unknown'}});
  }
  // A fresh Gateway preserves the six-per-minute outbound budget on each
  // instance and the same telemetry ledger across the fixture cases.
  await gateway!.stop();await start(settings,file);
  for(let n=0;n<2;n++){
    const wire=await (await post()).text();
    expect(frames(wire).at(-1)).toMatchObject({choices:[],usage:null});
    expect(wire.trimEnd().endsWith('data: [DONE]')).toBe(true);
  }
  expect(frames(await (await post()).text()).at(-2)).toMatchObject({choices:[{finish_reason:'length'}]});
  const empty=await post();
  expect(empty.status).toBe(422);
  expect(await empty.json()).toMatchObject({error:{code:'provider_incomplete'}});
  expect(frames(await (await post()).text()).at(-1).usage).not.toHaveProperty('prompt_tokens_details');
  await gateway!.stop();await start(settings,file);
  const {events}=await (await get('/api/v1/token-usage')).json();
  expect(events).toHaveLength(11);
  expect(events.filter((e:{status:string;totalTokens:number|null})=>e.status==='unknown'&&e.totalTokens===null)).toHaveLength(6);
  expect(events.filter((e:{status:string;totalTokens:number|null})=>e.status==='success'&&e.totalTokens===null)).toHaveLength(2);
  expect(events.filter((e:{status:string;totalTokens:number|null})=>e.status==='incomplete'&&e.totalTokens===14)).toHaveLength(2);
  expect(calls).toHaveLength(11);
});

it('cancels the upstream on disconnect and refuses a sentinel without clean EOF',async()=>{
  const closed=[latch(),latch()], file=ledger();
  await serve((res,n)=>{
    res.once('close',()=>closed[n-1]!.open());
    res.write(n===1?startText:startText+terminal+usage(counts)+done);
  });
  await start({...settings,moonshot:{...settings.moonshot,timeoutMs:1000}},file);
  const abort=new AbortController();
  const active=await post(request,abort.signal);
  await active.body!.getReader().read();
  abort.abort();
  await closed[0]!.wait;
  const timed=await post();
  const reader=timed.body!.getReader(),decoder=new TextDecoder();let wire='';
  await expect((async()=>{
    for(;;){
      const item=await reader.read();
      if(item.done)break;
      wire+=decoder.decode(item.value,{stream:true});
    }
  })()).rejects.toThrow();
  expect(wire).toContain('First answer.');
  expect(wire).not.toContain('[DONE]');
  await closed[1]!.wait;
  await gateway!.stop();await start(settings,file);
  const {events}=await (await get('/api/v1/token-usage')).json();
  for(const status of ['cancelled','timeout'])expect(events).toContainEqual(expect.objectContaining({status,totalTokens:null,cost:null}));
  expect(calls).toHaveLength(2);
});
