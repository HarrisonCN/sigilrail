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
const owner='gemini-stream-local-owner';
const prompt='local fixture question';
const model='gemini/fixture-gemini';
const request={model,messages:[{role:'user',content:prompt}],stream:true,stream_options:{include_usage:true}};
const system='Keep the answer short.';
const history=[{role:'system',content:system},{role:'user',content:' Which colour? '},
  {role:'assistant',content:'Teal.'},...request.messages];
const dialogue={...request,messages:history};
const settings={openaiCompatibleCatalog:true,openaiCompatibleInference:true,geminiChatStreaming:true,
  gemini:{apiKeyEnv:'SIGILRAIL_PROVIDER_GEMINI_STREAM_TEST',clientIds:['key:owner'],
    models:['fixture-gemini','withheld'],maxOutputTokens:64}};
const reported={promptTokenCount:9,candidatesTokenCount:4,thoughtsTokenCount:1,
  cachedContentTokenCount:2,totalTokenCount:14};
const frame=(candidate:unknown,usageMetadata?:unknown,responseId='response_private_upstream')=>
  'data: '+JSON.stringify({responseId,modelVersion:'fixture-gemini',candidates:[candidate],usageMetadata})+'\r\n\r\n';
const delta=(text:string)=>frame({index:0,content:{role:'model',parts:[{text}]}});
const first=frame({index:0,content:{role:'model',parts:[{text:'Hi, '}]}},{totalTokenCount:99});
const terminal=(reason:string,usage?:unknown)=>frame({index:0,finishReason:reason},usage);
const complete=terminal('STOP',reported);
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
    calls.push({body:JSON.parse(bytes),secret:req.headers['x-goog-api-key'],
      other:req.headers.authorization,custom:req.headers['x-custom'],accept:req.headers.accept});
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','x-private':'ignored'});
    onCall(res,calls.length);
  });
  await new Promise<void>(ready=>server!.listen(0,'127.0.0.1',ready));
  const upstream='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  vi.spyOn(globalThis,'fetch').mockImplementation((destination,options)=>{
    expect(destination).toBe('https://generativelanguage.googleapis.com/v1beta/models/fixture-gemini:streamGenerateContent?alt=sse');
    expect(options?.redirect).toBe('manual');
    return local(upstream,options);
  });
}
async function start(modelHub:unknown=settings,file?:string){
  vi.stubEnv(settings.gemini.apiKeyEnv,credential);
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
const expected={secret:credential,other:undefined,custom:undefined,accept:'text/event-stream',
  body:{contents:[{role:'user',parts:[{text:prompt}]}],generationConfig:{maxOutputTokens:64,candidateCount:1}}};

const expectedDialogue={...expected,body:{...expected.body,
  contents:[{role:'user',parts:[{text:' Which colour? '}]},{role:'model',parts:[{text:'Teal.'}]},...expected.body.contents],
  systemInstruction:{parts:[{text:system}]},
}};

it('requires its own opt-in and exact Chat text authorization',async()=>{
  for(const field of ['gemini','openaiCompatibleCatalog','openaiCompatibleInference']){
    expect(ModelHubSchema.safeParse({...settings,[field]:undefined}).success).toBe(false);
  }
  expect(sdkInput('chat',request)).toBeUndefined();
  expect(sdkInput('chat',dialogue)).toBeUndefined();
  expect(sdkInput('chat',{...dialogue,model:'anthropic/fixture-other'},true)).toBeUndefined();
  expect(Object.isFrozen(sdkInput('chat',request,true))).toBe(true);
  await serve(res=>res.end());
  await start({...settings,geminiChatStreaming:undefined,anthropicChatStreaming:true,
    anthropic:{apiKeyEnv:'SIGILRAIL_PROVIDER_SWITCH_OTHER',models:['fixture-other'],clientIds:['key:owner']}});
  expect((await post()).status).toBe(400);
  expect((await post(dialogue)).status).toBe(400);
  expect((await post({...dialogue,model:'anthropic/fixture-other'})).status).toBe(400);
  await gateway!.stop();
  await start();
  for(const fields of [{model:'openai/fixture'},{messages:[...request.messages,...request.messages]},
    {messages:[{role:'system',content:prompt}]},{messages:[{role:'user',content:[{type:'text',text:prompt}]}]},
    {tools:[]},{max_tokens:1000},{model:'gemini/fixture:beta'},{stream_options:{include_usage:true,extra:true}}]){
    expect((await post({...request,...fields})).status).toBe(400);
  }
  const systemBytes={role:'system',content:'界'.repeat(1365)}, userBytes={role:'user',content:'界'.repeat(1365)+'ok'};
  expect(sdkInput('chat',{...dialogue,messages:[systemBytes,userBytes]},true)).toBeDefined();
  expect((await post({...dialogue,messages:[systemBytes,{...userBytes,content:userBytes.content+'a'}]})).status).toBe(400);
  expect((await post({...dialogue,messages:history.slice(0,-1)})).status).toBe(400);
  expect((await post({...dialogue,messages:[...history,history[0]]})).status).toBe(400);
  expect((await post({...dialogue,messages:[...Array.from({length:8},()=>history.slice(1,3)).flat(),...request.messages]})).status).toBe(400);
  expect((await post(dialogue,owner,'/v1/chat/completions?resume=1')).status).toBe(400);
  expect((await post(request,owner,undefined,undefined,{'Last-Event-ID':'0'})).status).toBe(400);
  expect((await post({model,input:prompt,stream:true},owner,'/v1/responses')).status).toBe(400);
  expect((await post({...request,model:'gemini/absent'})).status).toBe(404);
  expect(calls).toHaveLength(0);
});

it.skipIf(process.platform==='win32')('streams ordered dialogue through one real SI Key, persists one private usage event and revokes across restart',async()=>{
  dir=mkdtempSync(join(tmpdir(),'gemini-sse-'));
  const keys={file:join(dir,'keys.sqlite'),storeId:randomUUID(),
    integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_GEMINI_STREAM',issuerClientIds:['key:owner']};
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
  expect(feature.features.find((r:{id:string})=>r.id==='gemini-chat-sse')).toMatchObject({
    effective:true,action:'deployment',restartRequired:true,
  });
  const issued=await post({models:[model],rpm:3,concurrency:1,ttlSeconds:60},owner,'/api/v1/ai/keys');
  expect(issued.status).toBe(201);
  const {key,apiKey}=await issued.json();
  expect((await post({...dialogue,model:'gemini/withheld'},apiKey)).status).toBe(404);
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
  expect(wire).not.toMatch(/response_private_upstream|local fixture question/);
  expect(wire).not.toContain(credential);
  expect(frames[0]).toMatchObject({object:'chat.completion.chunk',model,choices:[{delta:{role:'assistant'}}]});
  expect(frames.map(x=>x.choices?.[0]?.delta?.content??'').join('')).toBe('Hi, 彩色');
  expect(frames.at(-2)).toMatchObject({choices:[{finish_reason:'stop'}]});
  expect(frames.at(-1)).toMatchObject({choices:[],usage:{prompt_tokens:9,completion_tokens:5,total_tokens:14,
    prompt_tokens_details:{cached_tokens:2},completion_tokens_details:{reasoning_tokens:1}}});
  expect(calls).toEqual([expectedDialogue]);
  expect((await local(localURL+'/api/v1/ai/keys/'+key.id,{method:'DELETE',headers:{authorization:'Bearer '+owner}})).status).toBe(204);
  await gateway!.stop();await start(hub,file);
  expect((await post(dialogue,apiKey)).status).toBe(401);
  expect(calls).toHaveLength(1);
  const events=(await (await read('/api/v1/token-usage')).json()).events;
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({provider:'gemini',invocationSurface:'si-key',siKeyId:key.id,
    attemptId:response.headers.get('x-request-id'),status:'success',totalTokens:14,cachedInputTokens:2,reasoningTokens:1,cost:null});
  for(const item of history) expect(JSON.stringify(events)).not.toContain(item.content);
  expect(JSON.stringify(events)).not.toContain('Hi, 彩色');
});

it('requires a finish reason, does not borrow provisional usage and maps MAX_TOKENS to incomplete',async()=>{
  dir=mkdtempSync(join(tmpdir(),'gemini-usage-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  await serve((res,n)=>res.end([
    first,
    first+terminal('STOP',{promptTokenCount:9,candidatesTokenCount:4}),
    first+terminal('MAX_TOKENS',reported),
    first+complete+delta('unexpected post-terminal delta'),
    frame({index:0,content:{role:'model',parts:[{thought:true,text:'not public'}]}}),
    first+frame({index:0,finishReason:'STOP'},reported,'unrelated_response'),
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
  expect(chunks(unrelated).at(-1)).toMatchObject({error:{code:'provider_outcome_unknown'}});
  await gateway!.stop();await start(settings,file);
  const events=(await (await read('/api/v1/token-usage')).json()).events;
  expect(events).toHaveLength(6);
  for(const [status,totalTokens] of [['unknown',null],['success',null],['incomplete',14]]){
    expect(events).toContainEqual(expect.objectContaining({status,totalTokens,cost:null}));
  }
  expect(calls).toEqual(Array(6).fill(expected));
});

it('propagates client cancellation and rejects a provisional STOP followed by a timeout',async()=>{
  const closed=[latch(),latch()];
  dir=mkdtempSync(join(tmpdir(),'gemini-cancel-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  await serve((res,n)=>{
    res.once('close',()=>closed[n-1]!.open());
    res.write(n===1?first:first+complete);
  });
  await start({...settings,gemini:{...settings.gemini,timeoutMs:1000}},file);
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
