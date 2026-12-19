import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { TokenUsageLedger } from '../src/observability/token-usage.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';

const native=globalThis.fetch, token='qwen-credential-local-fixture', model='qwen/fixture-qwen', owner='qwen-local-owner';
const request={model,messages:[{role:'user',content:'Fixture prompt.'}],stream:true,stream_options:{include_usage:true}};
const settings={openaiCompatibleCatalog:true,openaiCompatibleInference:true,qwenChatStreaming:true,
  qwen:{apiKeyEnv:'SIGILRAIL_PROVIDER_QWEN_STREAM_TEST',clientIds:['key:owner'],models:['fixture-qwen'],maxOutputTokens:64}};
const counts={prompt_tokens:9,completion_tokens:5,total_tokens:14,
  prompt_tokens_details:{cached_tokens:2,text_tokens:9},completion_tokens_details:{reasoning_tokens:1,text_tokens:5}};
const hidden='hidden reasoning text in local fixture';
const common={id:'vendor_fixture_private',object:'chat.completion.chunk',model:'fixture-qwen'};
const data=(value:unknown)=>'data: '+JSON.stringify(value)+'\n\n';
const choice=(delta:unknown,finish_reason:string|null=null,usage:unknown=null)=>
  data({...common,choices:[{index:0,delta,finish_reason,logprobs:null}],usage});
const usage=(report:unknown,other={})=>data({...common,choices:[],usage:report,...other});
const done='data: [DONE]\n\n';
const empty={content:'',function_call:null,tool_calls:null,refusal:null};
const opened=choice({...empty,role:'assistant'})+choice({content:'',reasoning_content:hidden})+
  choice({...empty,content:'Visible ',role:null})+choice({content:'文字',role:'assistant'});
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
async function start(modelHub:unknown=settings,file?:string){
  vi.stubEnv(settings.qwen.apiKeyEnv,token);
  gateway=new Gateway({host:'127.0.0.1',port:0,servers:[],logLevel:'error',auth:{strategy:'api-key',apiKeys:[{name:'owner',key:owner}]},
    modelHub:ModelHubSchema.parse(modelHub),...(file?{tokenIntelligence:{enabled:true,sqlitePath:file}}:{})});
  await gateway.start();url='http://127.0.0.1:'+gateway.address()!.port;
}
const post=(body:unknown=request,signal?:AbortSignal,path='/v1/chat/completions')=>native(url+path,{
  method:'POST',headers:{authorization:'Bearer '+owner,'content-type':'application/json'},body:JSON.stringify(body),signal,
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
  const control=await (await get('/api/v1/admin/feature-control')).json();
  expect(control.features.find((f:{id:string})=>f.id==='qwen-chat-sse')).toMatchObject({
    effective:false,action:'deployment',restartRequired:true,
  });
  await gateway!.stop();await start();
  for(const update of [{endpoint:'https://example.invalid'},{max_tokens:1024},{tools:[]},
    {messages:[...request.messages,...request.messages]}]){
    expect((await post({...request,...update})).status).toBe(400);
  }
  expect((await post({...request,model:'qwen/not-granted'})).status).toBe(404);
  expect((await post({model,input:'Fixture prompt.',stream:true},undefined,'/v1/responses')).status).toBe(400);
  expect(calls).toHaveLength(0);
});

it('relays only answer text before termination; counts just the final explicit usage',async()=>{
  const ready=latch(),file=ledger();
  await serve(res=>{
    res.write(opened);
    void ready.wait.then(()=>res.end(complete));
  });
  await start(settings,file);
  let wire='';
  try {
    const response=await post();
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
  expect(frames(wire).at(-2)).toMatchObject({model,choices:[{finish_reason:'stop'}]});
  expect(frames(wire).at(-1)).toMatchObject({choices:[],usage:{total_tokens:14,prompt_tokens_details:{cached_tokens:2}}});
  expect(calls).toEqual([{authorization:'Bearer '+token,accept:'text/event-stream',
    body:{model:'fixture-qwen',messages:request.messages,max_tokens:64,stream:true,stream_options:{include_usage:true}}}]);
  await gateway!.stop();await start(settings,file);
  const {events}=await (await get('/api/v1/token-usage')).json();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({provider:'qwen',status:'success',totalTokens:14,cacheReadTokens:2,reasoningTokens:1,cost:null});
  for(const privateText of [hidden,token,common.id,'Visible 文字','Fixture prompt.'])expect(JSON.stringify(events)).not.toContain(privateText);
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
    res.write(n===1?opened:opened+complete);
  });
  await start({...settings,qwen:{...settings.qwen,timeoutMs:1000}},file);
  const abort=new AbortController();
  const active=await post(request,abort.signal);
  await active.body!.getReader().read(); abort.abort();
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
  expect(wire).toContain('Visible ');
  expect(wire).not.toContain('[DONE]');
  await closed[1]!.wait;
  await gateway!.stop();await start(settings,file);
  const {events}=await (await get('/api/v1/token-usage')).json();
  for(const status of ['cancelled','timeout'])expect(events).toContainEqual(expect.objectContaining({status,totalTokens:null,cost:null}));
  expect(calls).toHaveLength(2);
});
