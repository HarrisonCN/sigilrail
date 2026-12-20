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
const owner='anthropic-stream-local-owner';
const prompt='local fixture question';
const model='anthropic/fixture-claude';
const request={model,messages:[{role:'user',content:prompt}],stream:true,stream_options:{include_usage:true}};
const system='Keep this response short.';
const turns=[{role:'user',content:' Which colour? '},{role:'assistant',content:'Teal.'},...request.messages];
const dialogue={...request,messages:[{role:'system',content:system},...turns]};
const settings={openaiCompatibleCatalog:true,openaiCompatibleInference:true,anthropicChatStreaming:true,
  anthropic:{apiKeyEnv:'SIGILRAIL_PROVIDER_ANTHROPIC_STREAM_TEST',clientIds:['key:owner'],
    models:['fixture-claude','withheld'],maxOutputTokens:64}};
const event=(type:string,extra:Record<string,unknown>={})=>'event: '+type+'\r\ndata: '+JSON.stringify({type,...extra})+'\r\n\r\n';
const startFrame=event('message_start',{message:{id:'msg_private_upstream',type:'message',role:'assistant',
  content:[],model:'fixture-claude',stop_reason:null,usage:{input_tokens:4,cache_read_input_tokens:2,
    cache_creation_input_tokens:3,output_tokens:1}}});
const block=event('content_block_start',{index:0,content_block:{type:'text',text:''}});
const delta=(text:string)=>event('content_block_delta',{index:0,delta:{type:'text_delta',text}});
const first=startFrame+event('ping')+block+delta('Hi, ');
const stop=event('message_stop');
const finish=(reason:string,usage?:Record<string,unknown>)=>
  event('content_block_stop',{index:0})+event('message_delta',{delta:{stop_reason:reason,stop_sequence:null},usage})+stop;
const complete=finish('end_turn',{output_tokens:5});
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
    calls.push({body:JSON.parse(bytes),secret:req.headers['x-api-key'],version:req.headers['anthropic-version'],
      other:req.headers.authorization,custom:req.headers['x-custom'],accept:req.headers.accept});
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','x-private':'ignored'});
    onCall(res,calls.length);
  });
  await new Promise<void>(ready=>server!.listen(0,'127.0.0.1',ready));
  const upstream='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  vi.spyOn(globalThis,'fetch').mockImplementation((destination,options)=>{
    expect(destination).toBe('https://api.anthropic.com/v1/messages');
    expect(options?.redirect).toBe('manual');
    return local(upstream,options);
  });
}
async function start(modelHub:unknown=settings,file?:string){
  vi.stubEnv(settings.anthropic.apiKeyEnv,credential);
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
const expected={secret:credential,version:'2023-06-01',other:undefined,custom:undefined,accept:'text/event-stream',
  body:{model:'fixture-claude',max_tokens:64,messages:request.messages,stream:true}};

const expectedDialogue={...expected,body:{...expected.body,messages:turns,system}};

it('requires its own opt-in, bounded history and exact Chat text authorization',async()=>{
  for(const field of ['anthropic','openaiCompatibleCatalog','openaiCompatibleInference']){
    expect(ModelHubSchema.safeParse({...settings,[field]:undefined}).success).toBe(false);
  }
  expect(sdkInput('chat',request)).toBeUndefined();
  expect(sdkInput('chat',dialogue)).toBeUndefined();
  const projected=sdkInput('chat',dialogue,true);
  expect(projected).toEqual({provider:'anthropic',model:'fixture-claude',input:turns,system,stream:true,includeUsage:true});
  expect(projected && Array.isArray(projected.input) && [projected,projected.input,...projected.input].every(Object.isFrozen)).toBe(true);
  expect(sdkInput('chat',{...dialogue,messages:turns},true)).not.toHaveProperty('system');
  expect(Object.isFrozen(sdkInput('chat',request,true))).toBe(true);
  await serve(res=>res.end());
  await start({...settings,anthropicChatStreaming:undefined});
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
  expect((await post({...dialogue,messages:[systemBytes,{...userBytes,content:userBytes.content+'a'}]})).status).toBe(400);
  expect((await post({...dialogue,messages:dialogue.messages.slice(0,-1)})).status).toBe(400); // No assistant prefill.
  expect((await post({...dialogue,messages:[...dialogue.messages,dialogue.messages[0]]})).status).toBe(400);
  expect((await post({...dialogue,messages:[...Array.from({length:8},()=>turns.slice(0,2)).flat(),...request.messages]})).status).toBe(400);
  expect((await post(dialogue,owner,'/v1/chat/completions?resume=1')).status).toBe(400);
  expect((await post(request,owner,undefined,undefined,{'Last-Event-ID':'0'})).status).toBe(400);
  expect((await post({model,input:prompt,stream:true},owner,'/v1/responses')).status).toBe(400);
  expect((await post({...request,model:'anthropic/absent'})).status).toBe(404);
  expect(calls).toHaveLength(0);
});

it.skipIf(process.platform==='win32')('streams ordered dialogue through one real SI Key, persists one private usage event and revokes across restart',async()=>{
  dir=mkdtempSync(join(tmpdir(),'anthropic-sse-'));
  const keys={file:join(dir,'keys.sqlite'),storeId:randomUUID(),
    integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_ANTHROPIC_STREAM',issuerClientIds:['key:owner']};
  vi.stubEnv(keys.integrityKeyEnv,randomBytes(32).toString('base64url'));
  UniversalModelKeys.open(keys,true).clear();
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  const hub={...settings,universalKeys:keys};
  const go=latch();
  await serve(res=>{
    res.write(first);
    void go.wait.then(()=>res.end(delta('彩色')+complete));
  });
  await start(hub,file);
  const feature=await (await read('/api/v1/admin/feature-control')).json();
  expect(feature.features.find((r:{id:string})=>r.id==='anthropic-chat-sse')).toMatchObject({
    effective:true,action:'deployment',restartRequired:true,
  });
  const issued=await post({models:[model],rpm:3,concurrency:1,ttlSeconds:60},owner,'/api/v1/ai/keys');
  expect(issued.status).toBe(201);
  const {key,apiKey}=await issued.json();
  expect((await post({...dialogue,model:'anthropic/withheld'},apiKey)).status).toBe(404);
  expect(calls).toHaveLength(0);
  const response=await post(dialogue,apiKey);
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
    expect((await post(dialogue,apiKey)).status).toBe(429);
  } finally {go.open();}
  for(;;){
    const item=await reader.read();
    if(item.done)break;
    wire+=decoder.decode(item.value,{stream:true});
  }
  const frames=chunks(wire);
  expect(wire.trimEnd().endsWith('data: [DONE]')).toBe(true);
  expect(wire).not.toMatch(/msg_private_upstream|local fixture question/);
  expect(wire).not.toContain(credential);
  expect(frames[0]).toMatchObject({object:'chat.completion.chunk',model,choices:[{delta:{role:'assistant'}}]});
  expect(frames.map(x=>x.choices?.[0]?.delta?.content??'').join('')).toBe('Hi, 彩色');
  expect(frames.at(-2)).toMatchObject({choices:[{finish_reason:'stop'}]});
  expect(frames.at(-1)).toMatchObject({choices:[],usage:{prompt_tokens:9,completion_tokens:5,total_tokens:14,
    prompt_tokens_details:{cached_tokens:2}}});
  expect(calls).toEqual([expectedDialogue]);
  expect((await local(localURL+'/api/v1/ai/keys/'+key.id,{method:'DELETE',headers:{authorization:'Bearer '+owner}})).status).toBe(204);
  await gateway!.stop();await start(hub,file);
  expect((await post(dialogue,apiKey)).status).toBe(401);
  expect(calls).toHaveLength(1);
  const events=(await (await read('/api/v1/token-usage')).json()).events;
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({provider:'anthropic',invocationSurface:'si-key',siKeyId:key.id,
    attemptId:response.headers.get('x-request-id'),status:'success',totalTokens:14,cacheReadTokens:2,cacheWriteTokens:3,cost:null});
  for(const item of dialogue.messages) expect(JSON.stringify(events)).not.toContain(item.content);
  expect(JSON.stringify(events)).not.toContain('Hi, 彩色');
});

it('does not finish on EOF without message_stop; omitted final usage is null, max_tokens remains incomplete',async()=>{
  dir=mkdtempSync(join(tmpdir(),'anthropic-usage-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  await serve((res,n)=>res.end([
    first+complete.slice(0,-stop.length),
    first+finish('end_turn'),
    first+finish('max_tokens',{output_tokens:5}),
    first+complete+event('ping'),
    startFrame+event('content_block_start',{index:0,content_block:{type:'thinking',thinking:''}}),
  ][n-1]));
  await start(settings,file);
  const cut=await (await post(dialogue)).text();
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
  await gateway!.stop();await start(settings,file);
  const events=(await (await read('/api/v1/token-usage')).json()).events;
  expect(events).toHaveLength(5);
  for(const [status,totalTokens] of [['unknown',null],['success',null],['incomplete',14]]){
    expect(events).toContainEqual(expect.objectContaining({status,totalTokens,cost:null}));
  }
  expect(calls).toEqual([expectedDialogue,...Array(4).fill(expected)]);
});

it('propagates client cancellation and rejects a provisional message_stop followed by a timeout',async()=>{
  const closed=[latch(),latch()];
  dir=mkdtempSync(join(tmpdir(),'anthropic-cancel-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  await serve((res,n)=>{
    res.once('close',()=>closed[n-1]!.open());
    res.write(n===1?first:first+complete);
  });
  await start({...settings,anthropic:{...settings.anthropic,timeoutMs:1000}},file);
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
