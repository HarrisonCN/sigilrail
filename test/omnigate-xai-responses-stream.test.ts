import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { TokenUsageLedger } from '../src/observability/token-usage.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';

const native=globalThis.fetch, secret='fixture-xai-private-key', model='xai/fixture-grok', owner='xai-fixture-owner';
const request={model,input:'One local question.',stream:true};
const config={openaiCompatibleCatalog:true,openaiCompatibleInference:true,xaiResponsesStreaming:true,
  xai:{apiKeyEnv:'SIGILRAIL_PROVIDER_XAI_STREAM_TEST',clientIds:['key:owner'],models:['fixture-grok'],maxOutputTokens:64}};
const resp={object:'response',id:'native_private_response',model:'fixture-grok',store:false,tools:[]};
const msg={id:'native_private_message',type:'message',role:'assistant'};
const reason={id:'native_private_reason',type:'reasoning'};
const summary={summary_index:0,output_index:0,item_id:reason.id};
const at={output_index:1,content_index:0,item_id:msg.id};
const answer='Visible answer.';
const part={type:'output_text',text:answer,annotations:[]};
const item={...msg,status:'completed',content:[part]};
const hidden='fixture reasoning kept out of response';
const reasoning={...reason,summary:[{type:'summary_text',text:hidden}],encrypted_content:'private opaque fixture'};
const counts={input_tokens:9,output_tokens:5,total_tokens:14,input_tokens_details:{cached_tokens:2},
  output_tokens_details:{reasoning_tokens:1},cost_in_usd_ticks:12300,num_server_side_tools_used:0};
function scenario(){
  let i=0;
  const event=(type:string, fields:Record<string,unknown>)=>
    'event: '+type+'\ndata: '+JSON.stringify({type,sequence_number:i++,...fields})+'\n\n';
  const create=(patch={})=>event('response.created',{response:{...resp,status:'in_progress',output:[],...patch}});
  const added=()=>event('response.output_item.added',{output_index:0,item:{...reason,summary:[]}});
  const first=(summaryItem=reason.id)=>
    create()+event('response.in_progress',{response:{...resp,status:'in_progress',output:[]}})+added()+
    event('response.reasoning_summary_part.added',{...summary,part:{type:'summary_text',text:''}})+
    event('response.reasoning_summary_text.delta',{...summary,item_id:summaryItem,delta:hidden})+
    event('response.reasoning_summary_text.done',{...summary,text:hidden})+
    event('response.reasoning_summary_part.done',{...summary,part:reasoning.summary[0]})+
    event('response.output_item.done',{output_index:0,item:reasoning})+
    event('response.output_item.added',{output_index:1,item:{...msg,status:'in_progress',content:[]}})+
    event('response.content_part.added',{...at,part:{...part,text:''}})+event('response.output_text.delta',{...at,delta:answer});
  const finish=(patch={})=>event('response.output_text.done',{...at,text:answer})+
    event('response.content_part.done',{...at,part})+event('response.output_item.done',{output_index:1,item})+
    event('response.completed',{response:{...resp,status:'completed',output:[reasoning,item],usage:counts,...patch}});
  return {event,create,added,first,finish};
}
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
    expect(endpoint).toBe('https://api.x.ai/v1/responses');
    expect(init?.redirect).toBe('manual');
    return native(local,init);
  });
}
async function start(hub:unknown=config,file?:string){
  vi.stubEnv(config.xai.apiKeyEnv,secret);
  gateway=new Gateway({host:'127.0.0.1',port:0,servers:[],logLevel:'error',auth:{strategy:'api-key',apiKeys:[{name:'owner',key:owner}]},
    modelHub:ModelHubSchema.parse(hub),...(file?{tokenIntelligence:{enabled:true,sqlitePath:file}}:{})});
  await gateway.start();url='http://127.0.0.1:'+gateway.address()!.port;
}
const post=(body:unknown=request,signal?:AbortSignal,path='/v1/responses')=>native(url+path,{
  method:'POST',headers:{authorization:'Bearer '+owner,'content-type':'application/json'},body:JSON.stringify(body),signal,
});
const get=(path:string)=>native(url+path,{headers:{authorization:'Bearer '+owner}});
const frames=(wire:string)=>wire.split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6)));
function ledger(){
  dir=mkdtempSync(join(tmpdir(),'xai-sse-'));
  const file=join(dir,'usage.sqlite');
  new TokenUsageLedger({enabled:true},file).close();
  return file;
}

it('keeps its own Responses opt-in, exact alias and flat single-turn, with no tool or retention options',async()=>{
  for(const field of ['xai','openaiCompatibleInference','openaiCompatibleCatalog']){
    expect(ModelHubSchema.safeParse({...config,[field]:undefined}).success).toBe(false);
  }
  await serve(res=>res.end());
  await start({...config,xaiResponsesStreaming:undefined});
  expect((await post()).status).toBe(400);
  const control=await (await get('/api/v1/admin/feature-control')).json();
  expect(control.features.find((f:{id:string})=>f.id==='xai-responses-sse')).toMatchObject({
    effective:false,action:'deployment',restartRequired:true,
  });
  await gateway!.stop();await start();
  for(const update of [{store:true},{tools:[]},{max_output_tokens:1024},{previous_response_id:'existing'},
    {input:[{role:'user',content:[{type:'input_text',text:'not in the flat subset'}]}]},
    {input:[{role:'user',content:'hello'},{role:'assistant',content:'hi'},{role:'user',content:'follow-up'}]}]){
    expect((await post({...request,...update})).status).toBe(400);
  }
  expect((await post({...request,model:'xai/not-granted'})).status).toBe(404);
  expect((await post({model,messages:[{role:'user',content:'Question'}],stream:true},undefined,'/v1/chat/completions')).status).toBe(400);
  expect(calls).toHaveLength(0);
});

it('relays only answer text before completion and persists one count-only observation',async()=>{
  const ready=latch(),file=ledger();
  await serve(res=>{
    const f=scenario();
    res.write(f.first());
    void ready.wait.then(()=>res.end(f.finish()));
  });
  await start(config,file);
  let wire='';
  try {
    const response=await post();
    expect(response.status).toBe(200);
    const reader=response.body!.getReader(),decoder=new TextDecoder();
    while(!wire.includes(answer)){
      const item=await reader.read();
      expect(item.done).toBe(false); wire+=decoder.decode(item.value,{stream:true});
    }
    expect(wire).not.toContain('response.completed');
    ready.open();
    for(;;){
      const item=await reader.read();
      if(item.done)break;
      wire+=decoder.decode(item.value,{stream:true});
    }
  } finally {ready.open();}
  const final=frames(wire).at(-1);
  expect(final).toMatchObject({type:'response.completed',response:{model,store:false,
    output:[{type:'message',content:[{type:'output_text',text:answer}]}],usage:{total_tokens:14}}});
  expect(final.response.output).toHaveLength(1);
  expect(final.response.usage).not.toHaveProperty('cost_in_usd_ticks');
  for(const privateText of [hidden,reasoning.encrypted_content,secret,resp.id,msg.id,reason.id])expect(wire).not.toContain(privateText);
  expect(calls).toEqual([{authorization:'Bearer '+secret,accept:'text/event-stream',
    body:{model:'fixture-grok',input:request.input,store:false,max_output_tokens:64,stream:true}}]);
  await gateway!.stop();await start(config,file);
  const {events}=await (await get('/api/v1/token-usage')).json();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({provider:'xai',status:'success',totalTokens:14,cacheReadTokens:2,reasoningTokens:1,cost:null});
  for(const privateText of [hidden,reasoning.encrypted_content,secret,resp.id,msg.id,reason.id,answer,request.input]){
    expect(JSON.stringify(events)).not.toContain(privateText);
  }
});

it('does not confirm truncation, mixed identities, vendor tools, or a Chat sentinel; missing counts stay null',async()=>{
  const file=ledger();
  await serve((res,n)=>{
    const f=scenario();
    res.end([
      ()=>f.first(),
      ()=>f.first()+f.finish({id:'another_response'}),
      ()=>f.first()+f.finish()+'data: [DONE]\n\n',
      ()=>f.first()+f.finish({output:[reasoning,item,{type:'function_call'}]}),
      ()=>f.first()+f.finish({usage:{input_tokens:9,output_tokens:5}}),
      ()=>f.first()+f.event('response.incomplete',{response:{...resp,status:'incomplete',usage:counts}}),
    ][n-1]!());
  });
  await start(config,file);
  for(let n=0;n<4;n++){
    const wire=await (await post()).text();
    expect(wire).not.toContain('response.completed');
    expect(frames(wire).at(-1)).toMatchObject({type:'error',code:'provider_outcome_unknown'});
  }
  expect(frames(await (await post()).text()).at(-1)).toMatchObject({type:'response.completed',response:{usage:null}});
  expect(frames(await (await post()).text()).at(-1)).toMatchObject({type:'error',code:'provider_incomplete'});
  await gateway!.stop();await start(config,file);
  const {events}=await (await get('/api/v1/token-usage')).json();
  expect(events).toHaveLength(6);
  expect(events.filter((e:{status:string;totalTokens:number|null})=>e.status==='unknown'&&e.totalTokens===null)).toHaveLength(4);
  expect(events).toContainEqual(expect.objectContaining({status:'success',totalTokens:null}));
  expect(events).toContainEqual(expect.objectContaining({status:'incomplete',totalTokens:14}));
  expect(calls).toHaveLength(6);
});

it('refuses mismatched reasoning before output or a response that claims it stored the request',async()=>{
  await serve((res,n)=>{
    const f=scenario();
    res.end(n===1?f.first('wrong_reasoning_item')+f.finish():f.create({store:true}));
  });
  await start();
  for(let n=0;n<2;n++){
    const reply=await post();
    expect(reply.status).toBe(502);
    expect(await reply.json()).toMatchObject({error:{code:'provider_outcome_unknown'}});
  }
  expect(calls).toHaveLength(2);
});

it('aborts upstream on disconnect and does not settle a completed event without clean EOF',async()=>{
  const closed=[latch(),latch()],file=ledger();
  await serve((res,n)=>{
    const f=scenario();
    res.once('close',()=>closed[n-1]!.open());
    res.write(f.first()+(n===2?f.finish():''));
  });
  await start({...config,xai:{...config.xai,timeoutMs:1000}},file);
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
  expect(wire).toContain(answer);
  expect(wire).not.toContain('response.completed');
  await closed[1]!.wait;
  await gateway!.stop();await start(config,file);
  const {events}=await (await get('/api/v1/token-usage')).json();
  for(const status of ['cancelled','timeout'])expect(events).toContainEqual(expect.objectContaining({status,totalTokens:null,cost:null}));
  expect(calls).toHaveLength(2);
});
