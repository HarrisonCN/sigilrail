import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { sdkInput } from '../src/gateway/omnigate-inference.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';
import { TokenUsageLedger } from '../src/observability/token-usage.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';

const native=globalThis.fetch, token='qwen-credential-local-fixture', model='qwen/fixture-qwen', owner='qwen-local-owner';
const request={model,messages:[{role:'user',content:'Fixture prompt.'}],stream:true,stream_options:{include_usage:true}};
const firstSystem='Plain text only.';
const history=[{role:'system',content:firstSystem},{role:'user',content:' Which colour? '},
  {role:'assistant',content:'Teal.'},...request.messages];
const dialogue={...request,model:'qwen/qwen-plus',messages:history};
const longHistory=[...history.slice(0,1),...Array.from({length:7},(_,i)=>[
  {role:'user',content:i===0?'界'.repeat(2800):'Earlier user '+i},
  {role:'assistant',content:'Earlier assistant '+i},
]).flat(),...history.slice(1)];
const settings={openaiCompatibleCatalog:true,openaiCompatibleInference:true,qwenChatStreaming:true,
  qwen:{apiKeyEnv:'SIGILRAIL_PROVIDER_QWEN_STREAM_TEST',clientIds:['key:owner'],models:['fixture-qwen','qwen-plus','qwen-plus-2025-12-01'],maxOutputTokens:64}};
const answerCounts={prompt_tokens:9,completion_tokens:5,total_tokens:14,prompt_tokens_details:{cached_tokens:2,text_tokens:9}};
const counts={...answerCounts,completion_tokens_details:{reasoning_tokens:1,text_tokens:5}};
const hidden='hidden reasoning text in local fixture';
const common={id:'vendor_fixture_private',object:'chat.completion.chunk',model:'fixture-qwen'};
const data=(value:unknown)=>'data: '+JSON.stringify(value)+'\n\n';
const choice=(delta:unknown,finish_reason:string|null=null,usage:unknown=null)=>
  data({...common,choices:[{index:0,delta,finish_reason,logprobs:null}],usage});
const usage=(report:unknown,other={})=>data({...common,choices:[],usage:report,...other});
const done='data: [DONE]\n\n';
const empty={content:'',function_call:null,tool_calls:null,refusal:null};
const role=choice({...empty,role:'assistant'});
const answer=choice({...empty,content:'Visible ',role:null})+choice({content:'文字',role:'assistant'});
const opened=role+choice({content:'',reasoning_content:hidden})+answer;
const openedText=role+answer;
const terminal=choice({...empty,role:null},'stop');
const complete=terminal+usage(counts)+done;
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
    calls.push({authorization:req.headers.authorization,body:JSON.parse(bytes),accept:req.headers.accept});
    res.writeHead(200,{'content-type':'text/event-stream'});
    reply(res,calls.length);
  });
  await new Promise<void>(ready=>server!.listen(0,'127.0.0.1',ready));
  const local='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  vi.spyOn(globalThis,'fetch').mockImplementation((endpoint,init)=>{
    expect(endpoint).toBe('https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions');
    expect(init?.redirect).toBe('manual');
    return native(local,init);
  });
}
async function start(modelHub:unknown=settings,file?:string,maxBodyBytes?:number){
  vi.stubEnv(settings.qwen.apiKeyEnv,token);
  gateway=new Gateway({host:'127.0.0.1',port:0,servers:[],logLevel:'error',auth:{strategy:'api-key',apiKeys:[{name:'owner',key:owner}]},
    modelHub:ModelHubSchema.parse(modelHub),...(file?{tokenIntelligence:{enabled:true,sqlitePath:file}}:{}),
    ...(maxBodyBytes===undefined?{}:{security:{maxBodyBytes}})});
  await gateway.start();url='http://127.0.0.1:'+gateway.address()!.port;
}
const post=(body:unknown=request,signal?:AbortSignal,path='/v1/chat/completions',key=owner)=>native(url+path,{
  method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify(body),signal,
});
const get=(path:string)=>native(url+path,{headers:{authorization:'Bearer '+owner}});
const frames=(wire:string)=>wire.split('\n').filter(l=>l.startsWith('data: ')&&l!=='data: [DONE]').map(l=>JSON.parse(l.slice(6)));
function ledger(){
  dir=mkdtempSync(join(tmpdir(),'qwen-sse-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  return file;
}

it('requires its own opt-in and existing exact alias without a caller-controlled cap or endpoint',async()=>{
  for(const field of ['qwen','openaiCompatibleInference','openaiCompatibleCatalog']){
    expect(ModelHubSchema.safeParse({...settings,[field]:undefined}).success).toBe(false);
  }
  await serve(res=>res.end());
  await start({...settings,qwenChatStreaming:undefined});
  expect((await post()).status).toBe(400);
  expect((await post(dialogue)).status).toBe(400);
  const control=await (await get('/api/v1/admin/feature-control')).json();
  expect(control.features.find((f:{id:string})=>f.id==='qwen-chat-sse')).toMatchObject({
    effective:false,action:'deployment',restartRequired:true,
  });
  await gateway!.stop();await start();
  for(const update of [{endpoint:'https://example.invalid'},{max_tokens:1024},{tools:[]},
    {messages:[...request.messages,...request.messages]}]){
    expect((await post({...request,...update})).status).toBe(400);
  }
  for(const name of ['qwen-plus','qwen-plus-2025-12-01']){
    const parsed=sdkInput('chat',{...dialogue,model:'qwen/'+name},true);
    expect(parsed).toEqual({provider:'qwen',model:name,input:history,stream:true,includeUsage:true});
    expect(parsed && Array.isArray(parsed.input) && [parsed,parsed.input,...parsed.input].every(Object.isFrozen)).toBe(true);
  }
  const longSystem={role:'system',content:'界'.repeat(1365)}, longUser={role:'user',content:'界'.repeat(1365)+'ok'};
  expect(sdkInput('chat',{...dialogue,messages:[longSystem,longUser]},true)).toBeDefined();
  for(const update of [{model},{model:'qwen/qwen-plus-latest'},{model:'qwen/qwen3.8-max'},
    {enable_thinking:true},{reasoning_effort:'high'},{tools:[]},
    {messages:history.map((item,i)=>i===2?{...item,reasoning_content:hidden}:item)},
    {messages:history.slice(0,-1)},
    {messages:[{...request.messages[0],content:'界'.repeat(2800)}]},
    {messages:history.map((item,i)=>i===1?{...item,content:'   '}:item)}]){
    expect((await post({...dialogue,...update})).status).toBe(400);
  }
  expect((await post({...dialogue,stream:false})).status).toBe(400);
  expect((await post({...request,model:'qwen/not-granted'})).status).toBe(404);
  expect((await post({model,input:'Fixture prompt.',stream:true},undefined,'/v1/responses')).status).toBe(400);
  expect(calls).toHaveLength(0);
});

for(const historyModel of [undefined,'qwen-plus','qwen-plus-2025-12-01']) it.skipIf(
  !!historyModel&&process.platform==='win32')('confirms answer usage and scope ('+(historyModel??'single turn')+')',async()=>{
  const selected=historyModel?{...dialogue,model:'qwen/'+historyModel,
    messages:historyModel==='qwen-plus'?longHistory:longHistory.slice(1)}:request;
  if(historyModel){
    expect(selected.messages.filter(item=>item.role==='user')).toHaveLength(9);
    expect(selected.messages.reduce((total,item)=>total+Buffer.byteLength(item.content),0)).toBeGreaterThan(8192);
  }
  const ready=latch(),file=ledger();
  await serve(res=>{
    res.write(historyModel?openedText:opened);
    void ready.wait.then(()=>res.end(historyModel?terminal+usage(answerCounts)+done:complete));
  });
  const keys=historyModel?{file:join(dir!,'keys.sqlite'),storeId:randomUUID(),
    integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_QWEN_HISTORY',issuerClientIds:['key:owner']}:undefined;
  if(keys){
    vi.stubEnv(keys.integrityKeyEnv,randomBytes(32).toString('base64url'));
    UniversalModelKeys.open(keys,true).clear();
  }
  const hub={...settings,universalKeys:keys};
  await start(hub,file);
  let bearer=owner, issuedId:string|undefined;
  if(keys){
    const issued=await post({models:[selected.model],rpm:3,concurrency:1,ttlSeconds:240},undefined,'/api/v1/ai/keys');
    expect(issued.status).toBe(201);
    const grant=await issued.json();
    bearer=grant.apiKey; issuedId=grant.key.id;
    const ungranted=historyModel==='qwen-plus'?'qwen/qwen-plus-2025-12-01':'qwen/qwen-plus';
    expect((await post({...selected,model:ungranted},undefined,undefined,bearer)).status).toBe(404);
    expect(calls).toHaveLength(0);
  }
  let wire='';
  try {
    const response=await post(selected,undefined,undefined,bearer);
    expect(response.status).toBe(200);
    const reader=response.body!.getReader(),decoder=new TextDecoder();
    while(!wire.includes('Visible ')){
      const item=await reader.read();
      expect(item.done).toBe(false); wire+=decoder.decode(item.value,{stream:true});
    }
    expect(wire).not.toContain('[DONE]');
    ready.open();
    for(;;){
      const item=await reader.read();
      if(item.done)break;
      wire+=decoder.decode(item.value,{stream:true});
    }
  } finally {ready.open();}
  expect(wire.trimEnd().endsWith('data: [DONE]')).toBe(true);
  for(const privateText of [hidden,token,common.id,'tool_calls'])expect(wire).not.toContain(privateText);
  expect(frames(wire).map(e=>e.choices[0]?.delta?.content??'').join('')).toBe('Visible 文字');
  expect(frames(wire).at(-2)).toMatchObject({model:selected.model,choices:[{finish_reason:'stop'}]});
  expect(frames(wire).at(-1)).toMatchObject({choices:[],usage:{total_tokens:14,prompt_tokens_details:{cached_tokens:2}}});
  expect(calls).toEqual([{authorization:'Bearer '+token,accept:'text/event-stream',
    body:{model:historyModel??'fixture-qwen',messages:selected.messages,max_tokens:64,stream:true,stream_options:{include_usage:true},
      ...(historyModel?{enable_thinking:false}:{})}}]);
  if(issuedId){
    expect((await native(url+'/api/v1/ai/keys/'+issuedId,{method:'DELETE',headers:{authorization:'Bearer '+owner}})).status).toBe(204);
  }
  await gateway!.stop();await start(hub,file);
  if(issuedId)expect((await post(selected,undefined,undefined,bearer)).status).toBe(401);
  expect(calls).toHaveLength(1);
  const {events}=await (await get('/api/v1/token-usage')).json();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({provider:'qwen',status:'success',totalTokens:14,cacheReadTokens:2,reasoningTokens:historyModel?null:1,cost:null});
  if(issuedId)expect(events[0]).toMatchObject({invocationSurface:'si-key',siKeyId:issuedId});
  for(const privateText of [hidden,token,common.id,'Visible 文字',...selected.messages.map(turn=>turn.content)])expect(JSON.stringify(events)).not.toContain(privateText);
});

it('keeps the existing wire-body guard and narrower limits on other paths',async()=>{
  for(const other of ['deepseek/deepseek-flash','gemini/fixture-gemini','anthropic/fixture-claude',model]){
    const sample={...dialogue,model:other,messages:history};
    const manyShort=longHistory.map(item=>({...item,content:'Short'}));
    expect(sdkInput('chat',{...sample,messages:manyShort},true)).toBeUndefined();
    expect(sdkInput('chat',{...sample,messages:[...sample.messages.slice(0,-1),
      {role:'user',content:'界'.repeat(2800)}]},true)).toBeUndefined();
  }
  await serve(res=>res.end(openedText+terminal+usage(answerCounts)+done));
  for(const ceiling of [16*1024,10*1024]){
    await start(settings,undefined,ceiling===16*1024?undefined:ceiling);
    const last=(content:string)=>({...dialogue,messages:[...history.slice(0,-1),{role:'user',content}]});
    // A quote takes two JSON bytes. Limit the wire size, not JS string length.
    const extra=ceiling-Buffer.byteLength(JSON.stringify(last('')));
    const exact=last('"'.repeat(Math.floor(extra/2))+'x'.repeat(extra%2));
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(ceiling);
    const response=await post(exact);
    expect(response.status).toBe(200);
    expect((await response.text()).trimEnd()).toMatch(/data: \[DONE\]$/u);
    const over=await post(last(exact.messages.at(-1)!.content+'x'));
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({status:'not-dispatched'});
    expect(calls.at(-1)).toMatchObject({body:{messages:exact.messages,enable_thinking:false}});
    expect(calls).toHaveLength(ceiling===16*1024?1:2);
    await gateway!.stop();gateway=undefined;
  }
});

it('rejects unexpected reasoning content or a contradictory separate usage frame for dialogue',async()=>{
  const file=ledger();
  await serve((res,n)=>res.end(n===1?opened+complete:openedText+complete));
  await start(settings,file);
  const early=await post(dialogue);
  expect(early.status).toBe(502);
  const error=await early.text();
  expect(error).toContain('provider_outcome_unknown');
  expect(error).not.toContain(hidden);
  const wire=await (await post(dialogue)).text();
  expect(frames(wire).at(-1)).toMatchObject({error:{code:'provider_outcome_unknown'}});
  expect(wire).not.toContain('[DONE]');
  expect(wire).not.toContain(hidden);
  expect(calls).toHaveLength(2);
  await gateway!.stop();await start(settings,file);
  const {events}=await (await get('/api/v1/token-usage')).json();
  expect(events).toHaveLength(2);
  for(const row of events)expect(row).toMatchObject({status:'unknown',totalTokens:null,reasoningTokens:null});
});

it('rejects unknown finish, wrong response ID and opaque content; absent use stays unknown',async()=>{
  const file=ledger();
  await serve((res,n)=>res.end([
    opened+terminal+usage(counts),
    opened+choice({},'tool_calls')+done,
    opened+terminal+usage(counts,{id:'different'})+done,
    opened+choice({encrypted_content:'opaque fixture'})+complete,
    opened+terminal+usage({prompt_tokens:9,completion_tokens:5})+done,
    opened+choice({},'length')+usage(counts)+done,
  ][n-1]));
  await start(settings,file);
  for(let n=0;n<4;n++){
    const wire=await (await post()).text();
    expect(wire).not.toContain('[DONE]');
    expect(wire).not.toContain('opaque fixture');
    expect(frames(wire).at(-1)).toMatchObject({error:{code:'provider_outcome_unknown'}});
  }
  expect(frames(await (await post()).text()).at(-1)).toMatchObject({choices:[],usage:null});
  expect(frames(await (await post()).text()).at(-2)).toMatchObject({choices:[{finish_reason:'length'}]});
  await gateway!.stop();await start(settings,file);
  const {events}=await (await get('/api/v1/token-usage')).json();
  expect(events).toHaveLength(6);
  expect(events.filter((e:{status:string;totalTokens:number|null})=>e.status==='unknown'&&e.totalTokens===null)).toHaveLength(4);
  expect(events).toContainEqual(expect.objectContaining({status:'success',totalTokens:null}));
  expect(events).toContainEqual(expect.objectContaining({status:'incomplete',totalTokens:14}));
  expect(calls).toHaveLength(6);
});

it('aborts upstream on disconnect and does not settle a sentinel without clean EOF',async()=>{
  const closed=[latch(),latch()],file=ledger();
  await serve((res,n)=>{
    res.once('close',()=>closed[n-1]!.open());
    res.write(n===1?openedText:openedText+terminal+usage(answerCounts)+done);
  });
  await start({...settings,qwen:{...settings.qwen,timeoutMs:1000}},file);
  const abort=new AbortController();
  const active=await post(dialogue,abort.signal);
  await active.body!.getReader().read(); abort.abort();
  await closed[0]!.wait;
  const timed=await post(dialogue);
  const reader=timed.body!.getReader(),decoder=new TextDecoder();let wire='';
  await expect((async()=>{
    for(;;){
      const item=await reader.read();
      if(item.done)break;
      wire+=decoder.decode(item.value,{stream:true});
    }
  })()).rejects.toThrow();
  expect(wire).toContain('Visible ');
  expect(wire).not.toContain('[DONE]');
  await closed[1]!.wait;
  await gateway!.stop();await start(settings,file);
  const {events}=await (await get('/api/v1/token-usage')).json();
  for(const status of ['cancelled','timeout'])expect(events).toContainEqual(expect.objectContaining({status,totalTokens:null,cost:null}));
  expect(calls).toHaveLength(2);
});
