import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { sdkInput } from '../src/gateway/omnigate-inference.js';
import { TokenUsageLedger } from '../src/observability/token-usage.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';

const local=globalThis.fetch;
const credential='stream-fixture-'+randomBytes(18).toString('hex');
const owner='deepseek-stream-local-owner';
const prompt='local fixture question';
const model='deepseek/fixture-deepseek';
const request={model,messages:[{role:'user',content:prompt}],stream:true,stream_options:{include_usage:true}};
const system='Keep the answer short.';
const turns=[{role:'system',content:system},{role:'user',content:' Which colour? '},
  {role:'assistant',content:'Teal.'},...request.messages];
const dialogue={...request,model:'deepseek/deepseek-flash',messages:turns};
const settings={openaiCompatibleCatalog:true,openaiCompatibleInference:true,deepseekChatStreaming:true,
  deepseek:{apiKeyEnv:'SIGILRAIL_PROVIDER_DEEPSEEK_STREAM_TEST',clientIds:['key:owner'],
    models:['fixture-deepseek','withheld','deepseek-flash','deepseek-v4-pro'],maxOutputTokens:64}};
const textReported={prompt_tokens:9,completion_tokens:5,total_tokens:14,prompt_cache_hit_tokens:2};
const reported={...textReported,completion_tokens_details:{reasoning_tokens:1}};
const privateReasoning='fixture-private-reasoning-never-display';
const raw=(event:unknown)=>'data: '+JSON.stringify(event)+'\r\n\r\n';
const frame=(delta:unknown,finish_reason:string|null=null,usage?:unknown,id='response_private_upstream')=>
  raw({id,model:'fixture-deepseek',object:'chat.completion.chunk',choices:[{index:0,finish_reason,delta}],usage});
const delta=(text:string)=>frame({content:text});
const firstRole=frame({role:'assistant',content:''});
const firstText=firstRole+delta('Hi, ');
const first=firstRole+frame({reasoning_content:privateReasoning})+delta('Hi, ');
const done='data: [DONE]\r\n\r\n';
const terminal=(reason:string,usage?:unknown)=>frame({content:''},reason,usage);
const complete=terminal('stop',reported)+done;
const latch=()=>{let open!:()=>void; const wait=new Promise<void>(resolve=>{open=resolve;});return {open,wait};};

let gateway:Gateway|undefined, server:Server|undefined, dir:string|undefined, localURL='';
const calls:unknown[]=[];
afterEach(async()=>{
  server?.closeAllConnections();
  await gateway?.stop();gateway=undefined;
  if(server?.listening)await new Promise<void>(done=>server!.close(()=>done()));
  if(dir)rmSync(dir,{recursive:true,force:true});
  dir=undefined;server=undefined;calls.length=0;vi.restoreAllMocks();vi.unstubAllEnvs();
});
async function serve(onCall:(res:ServerResponse,index:number)=>void){
  server=createServer(async(req,res)=>{
    let bytes='';
    for await(const part of req)bytes+=part;
    calls.push({body:JSON.parse(bytes),secret:req.headers.authorization,
      other:req.headers['x-goog-api-key'],custom:req.headers['x-custom'],accept:req.headers.accept});
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','x-private':'ignored'});
    onCall(res,calls.length);
  });
  await new Promise<void>(ready=>server!.listen(0,'127.0.0.1',ready));
  const upstream='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  vi.spyOn(globalThis,'fetch').mockImplementation((destination,options)=>{
    expect(destination).toBe('https://api.deepseek.com/chat/completions');
    expect(options?.redirect).toBe('manual');
    return local(upstream,options);
  });
}
async function start(modelHub:unknown=settings,file?:string){
  vi.stubEnv(settings.deepseek.apiKeyEnv,credential);
  gateway=new Gateway({host:'127.0.0.1',port:0,servers:[],logLevel:'error',
    auth:{strategy:'api-key',apiKeys:[{name:'owner',key:owner}]},modelHub:ModelHubSchema.parse(modelHub),
    ...(file?{tokenIntelligence:{enabled:true,sqlitePath:file}}:{})});
  await gateway.start();localURL='http://127.0.0.1:'+gateway.address()!.port;
}
const post=(body:unknown=request,key=owner,path='/v1/chat/completions',signal?:AbortSignal,headers={})=>
  local(localURL+path,{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json','x-custom':'private',...headers},
    body:JSON.stringify(body),signal});
const read=(path:string)=>local(localURL+path,{headers:{authorization:'Bearer '+owner}});
const chunks=(raw:string)=>raw.split('\n').filter(l=>l.startsWith('data: ')&&l!=='data: [DONE]').map(l=>JSON.parse(l.slice(6)));
const expected={secret:'Bearer '+credential,other:undefined,custom:undefined,accept:'text/event-stream',
  body:{model:'fixture-deepseek',messages:request.messages,max_tokens:64,stream:true,stream_options:{include_usage:true}}};

const expectedDialogue={...expected,body:{...expected.body,model:'deepseek-flash',messages:turns,thinking:{type:'disabled'}}};

it('requires its opt-in and limits text history to the documented model IDs on Chat',async()=>{
  for(const field of ['deepseek','openaiCompatibleCatalog','openaiCompatibleInference']){
    expect(ModelHubSchema.safeParse({...settings,[field]:undefined}).success).toBe(false);
  }
  expect(sdkInput('chat',request)).toBeUndefined();
  expect(sdkInput('chat',dialogue)).toBeUndefined();
  for(const name of ['deepseek-flash','deepseek-v4-pro']){
    const parsed=sdkInput('chat',{...dialogue,model:'deepseek/'+name},true);
    expect(parsed).toEqual({provider:'deepseek',model:name,input:turns,stream:true,includeUsage:true});
    expect(parsed && Array.isArray(parsed.input) && [parsed,parsed.input,...parsed.input].every(Object.isFrozen)).toBe(true);
  }
  expect(Object.isFrozen(sdkInput('chat',request,true))).toBe(true);
  await serve(res=>res.end());
  await start({...settings,deepseekChatStreaming:undefined,anthropicChatStreaming:true,
    anthropic:{apiKeyEnv:'SIGILRAIL_PROVIDER_SWITCH_OTHER',models:['fixture-other'],clientIds:['key:owner']}});
  expect((await post()).status).toBe(400);
  expect((await post(dialogue)).status).toBe(400);
  await gateway!.stop();
  await start();
  for(const fields of [{model:'openai/fixture'},{messages:[...request.messages,...request.messages]},
    {messages:[{role:'system',content:prompt}]},{messages:[{role:'user',content:[{type:'text',text:prompt}]}]},
    {tools:[]},{max_tokens:1000},{stream_options:{include_usage:true,extra:true}}]){
    expect((await post({...request,...fields})).status).toBe(400);
  }
  const systemBytes={role:'system',content:'界'.repeat(1365)}, userBytes={role:'user',content:'界'.repeat(1365)+'ok'};
  expect(sdkInput('chat',{...dialogue,messages:[systemBytes,userBytes]},true)).toBeDefined();
  for(const fields of [{model},{model:'deepseek/deepseek-reasoner'},{model:'deepseek/deepseek-chat'},
    {thinking:{type:'enabled'}},{reasoning_effort:'high'}, {tools:[]},
    {messages:turns.map((turn,i)=>i===2?{...turn,reasoning_content:privateReasoning}:turn)},
    {messages:turns.slice(0,-1)},
    {messages:[systemBytes,{...userBytes,content:userBytes.content+'a'}]}]){
    expect((await post({...dialogue,...fields})).status).toBe(400);
  }
  expect((await post({...dialogue,stream:false})).status).toBe(400);
  expect((await post(dialogue,owner,'/v1/chat/completions?resume=1')).status).toBe(400);
  expect((await post(request,owner,undefined,undefined,{'Last-Event-ID':'0'})).status).toBe(400);
  expect((await post({model,input:prompt,stream:true},owner,'/v1/responses')).status).toBe(400);
  expect((await post({...request,model:'deepseek/absent'})).status).toBe(404);
  expect(calls).toHaveLength(0);
});

for(const historyModel of [undefined,'deepseek-flash','deepseek-v4-pro']) it.skipIf(process.platform==='win32')(
  'uses one real SI Key and confirmed private usage across restart ('+(historyModel??'single turn')+')',async()=>{
  const history=historyModel!==undefined;
  const selected=history?{...dialogue,model:'deepseek/'+historyModel}:request;
  const otherModel=historyModel==='deepseek-v4-pro'?'deepseek/deepseek-flash':'deepseek/deepseek-v4-pro';
  dir=mkdtempSync(join(tmpdir(),'deepseek-sse-'));
  const keys={file:join(dir,'keys.sqlite'),storeId:randomUUID(),
    integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_DEEPSEEK_STREAM',issuerClientIds:['key:owner']};
  vi.stubEnv(keys.integrityKeyEnv,randomBytes(32).toString('base64url'));
  UniversalModelKeys.open(keys,true).clear();
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  const hub={...settings,universalKeys:keys};
  const go=latch();
  await serve(res=>{
    res.write(history?firstText:first);
    void go.wait.then(()=>res.end(delta('彩色')+(history?terminal('stop',textReported)+done:complete)));
  });
  await start(hub,file);
  const feature=await (await read('/api/v1/admin/feature-control')).json();
  expect(feature.features.find((r:{id:string})=>r.id==='deepseek-chat-sse')).toMatchObject({
    effective:true,action:'deployment',restartRequired:true,
  });
  const issued=await post({models:[selected.model],rpm:3,concurrency:1,ttlSeconds:60},owner,'/api/v1/ai/keys');
  expect(issued.status).toBe(201);
  const {key,apiKey}=await issued.json();
  expect((await post({...selected,model:history?otherModel:'deepseek/withheld'},apiKey)).status).toBe(404);
  expect(calls).toHaveLength(0);
  const response=await post(selected,apiKey);
  expect(response.status).toBe(200);
  expect(response.headers.get('x-should-retry')).toBe('false');
  expect(response.headers.get('x-private')).toBeNull();
  const reader=response.body!.getReader(),decoder=new TextDecoder();
  let wire='';
  try {
    while(!wire.includes('"content":"Hi, "')){
      const item=await reader.read();
      expect(item.done).toBe(false);
      wire+=decoder.decode(item.value,{stream:true});
    }
    expect(wire).not.toContain('[DONE]');
    expect((await post(selected,apiKey)).status).toBe(429);
  } finally {go.open();}
  for(;;){
    const item=await reader.read();
    if(item.done)break;
    wire+=decoder.decode(item.value,{stream:true});
  }
  const frames=chunks(wire);
  expect(wire.trimEnd().endsWith('data: [DONE]')).toBe(true);
  expect(wire).not.toMatch(/response_private_upstream|local fixture question/);
  expect(wire).not.toContain(credential);
  expect(wire).not.toContain(privateReasoning);
  expect(frames[0]).toMatchObject({object:'chat.completion.chunk',model:selected.model,choices:[{delta:{role:'assistant'}}]});
  expect(frames.map(x=>x.choices?.[0]?.delta?.content??'').join('')).toBe('Hi, 彩色');
  expect(frames.at(-2)).toMatchObject({choices:[{finish_reason:'stop'}]});
  expect(frames.at(-1)).toMatchObject({choices:[],usage:{prompt_tokens:9,completion_tokens:5,total_tokens:14,
    prompt_tokens_details:{cached_tokens:2},...(!history?{completion_tokens_details:{reasoning_tokens:1}}:{})}});
  if(history)expect(frames.at(-1).usage).not.toHaveProperty('completion_tokens_details');
  expect(calls).toEqual([history?{...expectedDialogue,body:{...expectedDialogue.body,model:historyModel}}:expected]);
  expect((await local(localURL+'/api/v1/ai/keys/'+key.id,{method:'DELETE',headers:{authorization:'Bearer '+owner}})).status).toBe(204);
  await gateway!.stop();await start(hub,file);
  expect((await post(selected,apiKey)).status).toBe(401);
  expect(calls).toHaveLength(1);
  const events=(await (await read('/api/v1/token-usage')).json()).events;
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({provider:'deepseek',invocationSurface:'si-key',siKeyId:key.id,
    attemptId:response.headers.get('x-request-id'),status:'success',totalTokens:14,cachedInputTokens:2,reasoningTokens:history?null:1,cost:null});
  for(const turn of selected.messages)expect(JSON.stringify(events)).not.toContain(turn.content);
  expect(JSON.stringify(events)).not.toContain('Hi, 彩色');
  expect(JSON.stringify(events)).not.toContain(privateReasoning);
});

it('does not accept an unexpected thinking response to a non-thinking dialogue',async()=>{
  dir=mkdtempSync(join(tmpdir(),'deepseek-thinking-refused-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  await serve((res,n)=>res.end(n===1?firstRole+frame({reasoning_content:privateReasoning})+complete:firstText+complete));
  await start(settings,file);
  const leakedBlock=await post(dialogue);
  expect(leakedBlock.status).toBe(502);
  const error=await leakedBlock.text();
  expect(error).toContain('provider_outcome_unknown');
  expect(error).not.toContain(privateReasoning);
  const contradictory=await (await post(dialogue)).text();
  expect(chunks(contradictory).at(-1)).toMatchObject({error:{code:'provider_outcome_unknown'}});
  expect(contradictory).not.toContain('[DONE]');
  expect(contradictory).not.toContain(privateReasoning);
  expect(calls).toEqual([expectedDialogue,expectedDialogue]);
  await gateway!.stop();await start(settings,file);
  const rows=(await (await read('/api/v1/token-usage')).json()).events;
  expect(rows).toHaveLength(2);
  expect(rows.every((row:{status:string;totalTokens:number|null;reasoningTokens:number|null})=>
    row.status==='unknown'&&row.totalTokens===null&&row.reasoningTokens===null)).toBe(true);
});

it('requires a finish and sentinel, keeps missing final totals null and maps length to incomplete',async()=>{
  dir=mkdtempSync(join(tmpdir(),'deepseek-usage-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  await serve((res,n)=>res.end([
    first+terminal('stop',reported),
    first+terminal('stop',{prompt_tokens:9,completion_tokens:5})+done,
    first+terminal('length',reported)+done,
    first+complete+delta('unexpected post-terminal delta'),
    frame({tool_calls:[{type:'function'}]}),
    first+raw({error:{message:privateReasoning},choices:[]}),
  ][n-1]));
  await start(settings,file);
  const cut=await (await post()).text();
  expect(chunks(cut).at(-1)).toMatchObject({error:{code:'provider_outcome_unknown'}});
  expect(cut).not.toContain('[DONE]');
  const noUsage=await (await post()).text();
  expect(chunks(noUsage).at(-1)).toMatchObject({choices:[],usage:null});
  expect(noUsage).toContain('[DONE]');
  const limited=await (await post({...request,stream_options:undefined})).text();
  expect(chunks(limited).at(-1)).toMatchObject({choices:[{finish_reason:'length'}]});
  expect(chunks(limited).every(f=>!Object.hasOwn(f,'usage'))).toBe(true);
  expect(limited).toContain('[DONE]');
  const extra=await (await post()).text();
  expect(chunks(extra).at(-1)).toMatchObject({error:{code:'provider_outcome_unknown'}});
  expect(extra).not.toContain('[DONE]');
  const unsupported=await post();
  expect(unsupported.status).toBe(502);
  expect(await unsupported.json()).toMatchObject({error:{code:'provider_outcome_unknown'}});
  const unrelated=await (await post()).text();
  expect(unrelated).not.toContain('[DONE]');
  expect(unrelated).not.toContain(privateReasoning);
  expect(chunks(unrelated).at(-1)).toMatchObject({error:{code:'provider_outcome_unknown'}});
  await gateway!.stop();await start(settings,file);
  const events=(await (await read('/api/v1/token-usage')).json()).events;
  expect(events).toHaveLength(6);
  for(const [status,totalTokens] of [['unknown',null],['success',null],['incomplete',14]]){
    expect(events).toContainEqual(expect.objectContaining({status,totalTokens,cost:null}));
  }
  expect(calls).toEqual(Array(6).fill(expected));
});

it('propagates client cancellation and rejects a provisional completion sentinel followed by a timeout',async()=>{
  const closed=[latch(),latch()];
  dir=mkdtempSync(join(tmpdir(),'deepseek-cancel-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  await serve((res,n)=>{
    res.once('close',()=>closed[n-1]!.open());
    res.write(n===1?firstText:firstText+terminal('stop',textReported)+done);
  });
  await start({...settings,deepseek:{...settings.deepseek,timeoutMs:1000}},file);
  const ac=new AbortController();
  const active=await post(dialogue,owner,undefined,ac.signal);
  await active.body!.getReader().read();
  ac.abort();
  await closed[0]!.wait;
  const timed=await post(dialogue);
  const reader=timed.body!.getReader(), decoder=new TextDecoder();let wire='';
  await expect((async()=>{
    for(;;){
      const item=await reader.read();
      if(item.done)break;
      wire+=decoder.decode(item.value,{stream:true});
    }
  })()).rejects.toThrow();
  expect(wire).toContain('"content":"Hi, "');
  expect(wire).not.toContain('[DONE]');
  await closed[1]!.wait;
  await gateway!.stop();await start(settings,file);
  const rows=(await (await read('/api/v1/token-usage')).json()).events;
  expect(rows).toHaveLength(2);
  for(const [response,status] of [[active,'cancelled'],[timed,'timeout']] as const){
    expect(rows).toContainEqual(expect.objectContaining({attemptId:response.headers.get('x-request-id'),
      status,totalTokens:null,cost:null}));
  }
  expect(calls).toEqual([expectedDialogue,expectedDialogue]);
});
