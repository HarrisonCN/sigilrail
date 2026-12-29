import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { sdkInput } from '../src/gateway/omnigate-inference.js';
import { Gateway } from '../src/gateway/index.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';
import type { GatewayConfig } from '../src/utils/types.js';

const local = globalThis.fetch;
const credential = 'provider-test-secret-only';
const key = 'named-gateway-inference-test-key';
const hub = ModelHubSchema.parse({openaiCompatibleCatalog:true, openaiCompatibleInference:true,
  openai:{apiKeyEnv:'SIGILRAIL_PROVIDER_OMNIGATE_TEST', models:['fixture-model'], clientIds:['key:inference'], maxOutputTokens:64},
  anthropic:{apiKeyEnv:'SIGILRAIL_PROVIDER_OMNIGATE_PRIVATE', models:['fixture-private'], clientIds:['key:other']},
});
const chat = {model:'openai/fixture-model', messages:[{role:'user', content:'Hello'}]};

let gateway: Gateway | undefined;
afterEach(async () => { await gateway?.stop(); gateway = undefined; vi.restoreAllMocks(); vi.unstubAllEnvs(); });
async function start(extra: Partial<GatewayConfig> = {}) {
  vi.stubEnv('SIGILRAIL_PROVIDER_OMNIGATE_TEST', credential);
  gateway = new Gateway({host:'127.0.0.1', port:0, logLevel:'error', servers:[],
    auth:{strategy:'api-key', apiKeys:[{name:'inference',key}]}, modelHub:hub, ...extra});
  await gateway.start();
  return 'http://127.0.0.1:' + gateway.address()!.port;
}
const post = (base: string, route:string, body: unknown, headers: Record<string,string> = {}) =>
  local(base + route, {method:'POST', headers:{authorization:'Bearer '+key,'content-type':'application/json',...headers},
    body:JSON.stringify(body)});
const output = [{type:'message',role:'assistant',content:[{type:'output_text',text:'Hi '+credential}]}];
const usage = {input_tokens:4,output_tokens:2,total_tokens:6,
  input_tokens_details:{cached_tokens:1},output_tokens_details:{reasoning_tokens:1}};

it('uses the compiled adapter once for each real Gateway request, converts the envelope and preserves native inference', async () => {
  const outward = vi.spyOn(globalThis,'fetch').mockImplementation(async (endpoint, options) => {
    expect(endpoint).toBe('https://api.openai.com/v1/responses');
    expect(options?.redirect).toBe('manual');
    expect(options?.headers).toMatchObject({authorization:'Bearer '+credential});
    expect(JSON.parse(String(options?.body))).toEqual({model:'fixture-model',input:'Hello', max_output_tokens:64,store:false});
    return Response.json({object:'response',status:'completed',model:'fixture-model-new',output,usage});
  });
  const url = await start();
  const c = await post(url,'/v1/chat/completions',chat);
  expect(c.status).toBe(200);
  expect(c.headers.get('cache-control')).toBe('no-store');
  expect(await c.json()).toMatchObject({object:'chat.completion',model:chat.model,
    choices:[{finish_reason:'stop',message:{content:'Hi [REDACTED]'}}],
    usage:{prompt_tokens:4,completion_tokens:2,total_tokens:6,prompt_tokens_details:{cached_tokens:1}}});
  const r = await post(url,'/v1/responses',{model:chat.model,input:'Hello',store:false});
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({object:'response',model:chat.model,status:'completed',usage,
    output:[{content:[{text:'Hi [REDACTED]'}]}]});
  const native = await post(url,'/api/v1/ai/inference',{provider:'openai',model:'fixture-model',input:'Hello'});
  expect(await native.json()).toMatchObject({status:'completed',actualModel:'fixture-model-new',text:'Hi [REDACTED]'});
  expect(outward).toHaveBeenCalledTimes(3);
});

it('binds bounded non-streaming Responses output limits to the immutable projection',()=>{
  const base={model:chat.model,input:'Hello'};
  expect(sdkInput('responses',base)).not.toHaveProperty('requestedOutputTokens');
  for(const max_output_tokens of [16,4096]) {
    const submitted={...base,max_output_tokens};
    const projected=sdkInput('responses',submitted,true);
    expect(projected).toMatchObject({requestedOutputTokens:max_output_tokens,input:'Hello'});
    submitted.max_output_tokens=4095;
    expect(projected?.input).toBe('Hello');
    expect(projected).toMatchObject({requestedOutputTokens:max_output_tokens});
    expect(Object.isFrozen(projected)).toBe(true);
  }
  for(const max_output_tokens of [0,15,4097,16.5,'32',null])
    expect(sdkInput('responses',{...base,max_output_tokens})).toBeUndefined();
  expect(sdkInput('responses',{...base,max_output_tokens:16,stream:true},true)).toBeUndefined();
  expect(sdkInput('chat',{...chat,max_tokens:16,stream:true},true)).toBeUndefined();
  expect(sdkInput('chat',{...chat,max_output_tokens:16},true)).toBeUndefined();
  expect(sdkInput('responses',{...base,requestedOutputTokens:16})).toBeUndefined();
});

it('binds only one valid Chat output option to non-streaming text, without broadening completion-token semantics',()=>{
  expect(sdkInput('chat',chat)).not.toHaveProperty('requestedOutputTokens');
  for(const provider of ['openai','anthropic','gemini','xai','moonshot','deepseek','qwen','zai']){
    const base={...chat,model:provider+'/fixture'};
    for(const max_tokens of [16,4096]){
      const submitted={...base,max_tokens};
      const projected=sdkInput('chat',submitted,true);
      expect(projected).toMatchObject({requestedOutputTokens:max_tokens,input:'Hello'});
      submitted.max_tokens=32;
      expect(projected).toMatchObject({requestedOutputTokens:max_tokens});
      expect(Object.isFrozen(projected)).toBe(true);
    }
    const completed=sdkInput('chat',{...base,max_completion_tokens:32});
    if(provider==='openai'||provider==='moonshot')expect(completed).toMatchObject({requestedOutputTokens:32});
    else expect(completed).toBeUndefined();
    for(const field of ['max_tokens','max_completion_tokens']){
      for(const value of [0,15,4097,16.5,'32',null]){
        expect(sdkInput('chat',{...base,[field]:value},true)).toBeUndefined();
      }
      expect(sdkInput('chat',{...base,[field]:32,stream:true},true)).toBeUndefined();
      expect(sdkInput('responses',{model:base.model,input:'Hello',[field]:32},true)).toBeUndefined();
    }
    expect(sdkInput('chat',{...base,max_tokens:32,max_completion_tokens:32},true)).toBeUndefined();
    expect(sdkInput('chat',{...base,requestedOutputTokens:32},true)).toBeUndefined();
  }
});

it('applies the requested legacy or completion output cap to a real OpenAI-compatible Gateway request',async()=>{
  const outward=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json({
    object:'response',status:'completed',output,usage,
  }));
  const url=await start();
  for(const field of ['max_tokens','max_completion_tokens']){
    const high=await post(url,'/v1/chat/completions',{...chat,[field]:65});
    expect(high.status).toBe(400);
    expect(await high.json()).toMatchObject({error:{code:'model_output_limit_exceeds_policy'}});
  }
  expect(outward).not.toHaveBeenCalled();
  for(const options of [{max_tokens:16},{max_completion_tokens:32},{}]){
    const response=await post(url,'/v1/chat/completions',{...chat,...options});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({model:chat.model,object:'chat.completion',usage:{total_tokens:6}});
  }
  expect(outward.mock.calls.map(([endpoint,options])=>({endpoint,body:JSON.parse(String(options?.body))}))).toEqual(
    [16,32,64].map(max_output_tokens=>({endpoint:'https://api.openai.com/v1/responses',
      body:{model:'fixture-model',input:'Hello',store:false,max_output_tokens}})));
});

it('rejects unsupported parameters, unauthorized aliases, untrusted origins, and wrong identities without dispatch', async () => {
  const outward = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected'));
  const url = await start();
  for (const body of [{...chat,stream:true},{...chat,tools:[]},{...chat,n:2},{...chat,messages:[...chat.messages,...chat.messages]}]) {
    expect((await post(url,'/v1/chat/completions',body)).status).toBe(400);
  }
  expect((await post(url,'/v1/responses',{model:chat.model,input:'Hello',store:true})).status).toBe(400);
  const hidden = await post(url,'/v1/chat/completions',{...chat,model:'anthropic/fixture-private'});
  const missing = await post(url,'/v1/chat/completions',{...chat,model:'anthropic/missing'});
  expect([hidden.status,missing.status]).toEqual([404,404]);
  expect(await hidden.json()).toEqual(await missing.json());
  expect((await post(url,'/v1/chat/completions',chat,{origin:'https://outside.invalid'})).status).toBe(403);
  expect((await post(url,'/v1/chat/completions',chat,{authorization:'Bearer wrong'})).status).toBe(401);
  expect(outward).not.toHaveBeenCalled();
});

it('is default-off, requires the catalog, and does not bypass unsupported governance', async () => {
  const outward = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected'));
  const {openaiCompatibleInference: _off, ...readOnly} = hub;
  expect(ModelHubSchema.safeParse({...hub,openaiCompatibleCatalog:undefined}).success).toBe(false);
  let url = await start({modelHub:readOnly});
  expect((await post(url,'/v1/chat/completions',chat)).status).toBe(404);
  await gateway!.stop();
  url = await start({costs:{enabled:true}});
  expect((await post(url,'/v1/chat/completions',chat)).status).toBe(404);
  expect(outward).not.toHaveBeenCalled();
});

it('does not reissue an uncertain outbound attempt or invent nonzero or zero counts', async () => {
  const outward = vi.spyOn(globalThis,'fetch')
    .mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce(Response.json({object:'response',status:'incomplete',output}))
    .mockResolvedValueOnce(Response.json({object:'response',status:'completed',output}));
  const url = await start();
  const unknown = await post(url,'/v1/chat/completions',chat);
  expect(unknown.status).toBe(502);
  expect(unknown.headers.get('x-should-retry')).toBe('false');
  expect(await unknown.json()).toMatchObject({error:{code:'provider_outcome_unknown'}});
  expect(outward).toHaveBeenCalledTimes(1);
  expect((await post(url,'/v1/chat/completions',chat)).status).toBe(422);
  const missing = await post(url,'/v1/chat/completions',chat);
  expect(missing.status).toBe(200);
  expect(await missing.json()).not.toHaveProperty('usage');
  expect(outward).toHaveBeenCalledTimes(3);
});

it('does not shadow a legacy bridge mounted at the SDK prefix', async () => {
  await expect(start({openai:{enabled:true,path:'/v1'}})).rejects.toThrow('default OpenAI bridge');
});

it('shares the existing outbound budget with native preview calls', async () => {
  const outward = vi.spyOn(globalThis,'fetch').mockImplementation(async () =>
    Response.json({object:'response',status:'completed',output}));
  const url = await start();
  for (let i=0; i<5; i++) expect((await post(url,'/v1/chat/completions',chat)).status).toBe(200);
  expect((await post(url,'/api/v1/ai/inference',{provider:'openai',model:'fixture-model',input:'Hello'})).status).toBe(200);
  expect((await post(url,'/v1/responses',{model:chat.model,input:'Hello'})).status).toBe(429);
  expect(outward).toHaveBeenCalledTimes(6);
});

const system = {role:'system', content:'Use a short answer.'};
const turns = [{role:'user', content:'First'}, {role:'assistant', content:'Hi'}, {role:'user', content:'Next'}];

it('preserves ordered OpenAI text roles and instructions, without implicitly enabling storage or extra fields', async () => {
  const outward = vi.spyOn(globalThis,'fetch').mockImplementation(async () =>
    Response.json({object:'response',status:'completed',output,usage}));
  const url = await start();
  const model = chat.model;
  const messages = [system,...turns];
  const items = turns.map(item => ({...item,type:'message'}));
  const result = await post(url,'/v1/chat/completions',{model,messages,stream:false});
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({model,usage:{total_tokens:6},choices:[{message:{content:'Hi [REDACTED]'}}]});
  for (const body of [{model,instructions:system.content,input:items,store:false},
    {model,instructions:system.content,input:'Hello'}, {model,input:messages}]) {
    const response = await post(url,'/v1/responses',body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({status:'completed',model,usage});
  }
  const limits = {model:'fixture-model', max_output_tokens:64, store:false};
  expect(outward.mock.calls.map(([endpoint, options]) => {
    expect(endpoint).toBe('https://api.openai.com/v1/responses');
    expect(options).toMatchObject({redirect:'manual',headers:{authorization:'Bearer '+credential}});
    return JSON.parse(String(options?.body));
  })).toEqual([
    {...limits,input:messages}, {...limits,input:items,instructions:system.content},
    {...limits,input:'Hello',instructions:system.content}, {...limits,input:messages},
  ]);
});

const parts = [{type:'input_text',text:'Keep order. '},{type:'input_text',text:'颜色'}];
const typedUser = {role:'user',type:'message',content:parts};

it.skipIf(process.platform==='win32')('forwards exact typed user parts on an authorized SI Key through a real HTTP fixture',async()=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'responses-typed-si-'));
  const keys={file:join(dir,'keys.sqlite'),storeId:randomUUID(),
    integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_TYPED_FIXTURE',issuerClientIds:['key:inference']};
  const calls:Array<{auth:string|undefined;payload:unknown}>=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await(const part of req)chunks.push(part);
    calls.push({auth:req.headers.authorization,payload:JSON.parse(Buffer.concat(chunks).toString('utf8'))});
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({object:'response',status:'completed',output,usage}));
  });
  try {
    vi.stubEnv(keys.integrityKeyEnv,randomBytes(32).toString('base64url'));
    UniversalModelKeys.open(keys,true).clear();
    await new Promise<void>((ready,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',()=>ready());});
    vi.spyOn(globalThis,'fetch').mockImplementation((endpoint, options)=>{
      if(endpoint!=='https://api.openai.com/v1/responses'||options?.redirect!=='manual')throw new Error('Unexpected fixture destination');
      return local('http://127.0.0.1:'+(server.address() as AddressInfo).port,options);
    });
    const base=await start({modelHub:{...hub,universalKeys:keys,openai:{...hub.openai!,models:['fixture-model','withheld']}}});
    const minted=await post(base,'/api/v1/ai/keys',{models:[chat.model],rpm:3,concurrency:1,ttlSeconds:60});
    expect(minted.status).toBe(201);
    const auth={authorization:'Bearer '+(await minted.json()).apiKey};
    const input=[typedUser,...turns.slice(1)];
    const body={model:chat.model,input,instructions:'Only text.',store:false};
    expect((await post(base,'/v1/responses',{...body,model:'openai/withheld'},auth)).status).toBe(404);
    expect((await post(base,'/v1/responses',body,{authorization:'Bearer incorrect'})).status).toBe(401);
    expect(calls).toHaveLength(0);
    const delivered=await post(base,'/v1/responses',body,auth);
    expect(delivered.status).toBe(200);
    expect(await delivered.json()).toMatchObject({model:chat.model,status:'completed',usage,
      output:[{content:[{text:'Hi [REDACTED]'}]}]});
    const messages=[system,{role:'user',content:parts.map(part=>({type:'text',text:part.text}))},...turns.slice(1)];
    const chatBody={model:chat.model,messages,max_completion_tokens:32};
    expect((await post(base,'/v1/chat/completions',{...chatBody,model:'openai/withheld'},auth)).status).toBe(404);
    const accepted=await post(base,'/v1/chat/completions',chatBody,auth);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({model:chat.model,object:'chat.completion',usage:{total_tokens:6},
      choices:[{message:{content:'Hi [REDACTED]'}}]});
    expect(calls).toEqual([{auth:'Bearer '+credential,payload:{
      model:'fixture-model',input,instructions:'Only text.',store:false,max_output_tokens:64,
    }},{auth:'Bearer '+credential,payload:{
      model:'fixture-model',input:[system,{role:'user',content:parts},...turns.slice(1)],store:false,max_output_tokens:32,
    }}]);
  } finally {
    await gateway?.stop();gateway=undefined;
    if(server.listening){server.closeAllConnections();await new Promise<void>(ready=>server.close(()=>ready()));}
    rmSync(dir,{recursive:true,force:true});
  }
});

it.each(['openai','gemini','anthropic'])('maps bounded Chat user text parts to the existing %s non-streaming projection',provider=>{
  const model=provider+'/fixture';
  const chatUser={role:'user',content:parts.map(part=>({type:'text',text:part.text}))};
  const submitted={model,messages:[system,chatUser,...turns.slice(1)],max_tokens:32};
  const expected=sdkInput('responses',{model,input:[system,{role:'user',content:parts},...turns.slice(1)],max_output_tokens:32});
  const projected=sdkInput('chat',submitted,true);
  expect(projected).toBeDefined();
  expect(projected).toEqual(expected);
  expect(projected).toMatchObject({requestedOutputTokens:32});
  const recursivelyFrozen=(value:unknown):boolean=>value===null||typeof value!=='object'||
    (Object.isFrozen(value)&&Object.values(value).every(recursivelyFrozen));
  expect(recursivelyFrozen(projected)).toBe(true);
  chatUser.content[0]!.text='changed';
  expect(projected).toEqual(expected);
  // One text part must remain a structured request and not use the flat path.
  const one={role:'user',content:[{type:'text',text:'Hi'}]};
  const single=sdkInput('chat',{model,messages:[one]});
  expect(single).toBeDefined();
  expect(single).toEqual(sdkInput('responses',{model,input:[{role:'user',content:[{type:'input_text',text:'Hi'}]}]}));
  expect(typeof single!.input).not.toBe('string');
  const chunks={role:'user',content:[{type:'text',text:'界'.repeat(1365)},{type:'text',text:'界'.repeat(1365)}]};
  expect(sdkInput('chat',{model,messages:[{role:'system',content:'ok'},chunks]})).toBeDefined();
  expect(sdkInput('chat',{model,messages:[{role:'system',content:'bad'},chunks]})).toBeUndefined();
  const eight={role:'user',content:Array.from({length:8},(_,i)=>({type:'text',text:'Part '+i}))};
  expect(sdkInput('chat',{model,messages:[eight]})).toBeDefined();
  const history=Array.from({length:15},(_,i)=>i%2?{role:'assistant',content:'Answer'}:one);
  expect(sdkInput('chat',{model,messages:[system,...history]})).toBeDefined();
  expect(sdkInput('chat',{model,messages:[system,...history,...turns.slice(1)]})).toBeUndefined();
  for(const content of [[],[{type:'text',text:' '}],[...eight.content,eight.content[0]],
    [{type:'text',text:'hello',prompt_cache_breakpoint:{mode:'explicit'}}],
    [{type:'input_text',text:'hello'}],[{type:'image_url',image_url:{url:'fixture'}}],
    [{type:'input_audio',input_audio:{data:'fixture',format:'wav'}}],[{type:'file',file:{file_id:'fixture'}}]]){
    expect(sdkInput('chat',{model,messages:[{role:'user',content}]})).toBeUndefined();
  }
  for(const msgs of [[{...one,role:'system'},...turns],[turns[0],{...one,role:'assistant'},turns[2]],
    [one,turns[1]],[one,one],[{...one,type:'message'}]]){
    expect(sdkInput('chat',{model,messages:msgs})).toBeUndefined();
  }
  expect(sdkInput('chat',{model,messages:[one],stream:true},true)).toBeUndefined();
  for(const other of ['xai','moonshot','deepseek','qwen','zai'])
    expect(sdkInput('chat',{model:other+'/fixture',messages:[one]})).toBeUndefined();
});

it('bounds and deeply freezes text parts without changing role, flat-input or streaming boundaries',()=>{
  const model=chat.model;
  const submitted={model,input:[{...typedUser,content:parts.map(x=>({...x}))}]};
  const request=sdkInput('responses',submitted,true);
  expect(request?.input).toEqual([typedUser]);
  const input=(request!.input as ReadonlyArray<typeof typedUser>);
  expect([Object.isFrozen(request),Object.isFrozen(input),Object.isFrozen(input[0]),
    Object.isFrozen(input[0]!.content),Object.isFrozen(input[0]!.content[0])]).toEqual([true,true,true,true,true]);
  submitted.input[0]!.content[0]!.text='changed';
  expect(input[0]!.content[0]!.text).toBe(parts[0]!.text);
  const twoChunks=[{...typedUser,content:parts.map(p=>({...p,text:'界'.repeat(1365)}))}];
  expect(sdkInput('responses',{model,input:twoChunks,instructions:'ok'})).toBeDefined();
  expect(sdkInput('responses',{model,input:twoChunks,instructions:'bad'})).toBeUndefined();
  for(const candidate of [[],[{type:'input_text',text:' '}],
    Array.from({length:9},()=>parts[0]),[{type:'input_text',text:'hi',file_id:'unexpected'}],
    [{type:'input_image',image_url:'fixture'}],[{type:'output_text',text:'unsupported'}]]){
    expect(sdkInput('responses',{model,input:[{...typedUser,content:candidate}]})).toBeUndefined();
  }
  expect(sdkInput('responses',{model,input:[typedUser],stream:true})).toBeUndefined();
  const dialogue={model,input:[...turns.slice(0,2),typedUser],stream:true};
  expect(sdkInput('responses',dialogue)).toBeUndefined();
  expect(sdkInput('responses',dialogue,true)).toMatchObject({input:dialogue.input,stream:true});
  for(const body of [{model:'xai/fixture',input:[typedUser]},
    {model,input:[{...typedUser,role:'system'},...turns]},
    {model,input:[turns[0],{...typedUser,role:'assistant'},turns[2]]}]){
    expect(sdkInput('responses',body,true)).toBeUndefined();
  }
  expect(sdkInput('chat',{model,messages:[typedUser]})).toBeUndefined();
});

it('bounds all text in UTF-8 bytes together, including prior answers and instructions', async () => {
  const outward = vi.spyOn(globalThis,'fetch').mockImplementation(async () =>
    Response.json({object:'response',status:'completed',output}));
  const url = await start();
  const model = chat.model;
  const messages = [{role:'system',content:'界'.repeat(2727)}, ...turns.map(item=>({...item}))]; // 8181 + 5 + 2 + 4
  expect((await post(url,'/v1/chat/completions',{model,messages})).status).toBe(200);
  messages[1]!.content += 'a';
  expect((await post(url,'/v1/chat/completions',{model,messages})).status).toBe(400);
  const input = '😊'.repeat(2047);
  expect((await post(url,'/v1/responses',{model,input,instructions:'1234'})).status).toBe(200);
  expect((await post(url,'/v1/responses',{model,input,instructions:'12345'})).status).toBe(400);
  const longest = [system,...Array.from({length:15},(_,i)=>({role:i%2 ? 'assistant' : 'user',content:String(i)}))];
  expect((await post(url,'/v1/responses',{model,input:longest})).status).toBe(200);
  expect((await post(url,'/v1/responses',{model,input:[...longest,...turns.slice(1)]})).status).toBe(400);
  expect(outward).toHaveBeenCalledTimes(3);
});

it('rejects invalid dialogue, storage, unsupported adapters and unauthorized aliases before dispatch', async () => {
  const outward = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected'));
  const model = chat.model;
  const url = await start();
  for (const messages of [[],[system],turns.slice(0,2),turns.slice(1),[system,system,...turns],
    [...turns,system,...turns],[{role:'developer',content:'hello'},...turns],
    [{role:'tool',content:'hello'},...turns],[{role:'user',content:'   '}],
    [{role:'user',content:[{type:'input_text',text:'Hi'}]}],
    [{role:'user',content:'Hi',name:'other'}],[{role:'user',content:'Hi',type:'message'}]]) {
    expect((await post(url,'/v1/chat/completions',{model,messages})).status).toBe(400);
  }
  for (const fields of [{input:[system,...turns],instructions:'Hi'},{input:turns,store:true},
    {input:turns,stream:true},{input:turns,previous_response_id:'ref'},{input:turns,tools:[]},
    {input:turns,instructions:'  '},{input:[{type:'other',role:'user',content:'hi'}]}]) {
    expect((await post(url,'/v1/responses',{model,...fields})).status).toBe(400);
  }
  for (const alias of ['xai/x','openai/not/valid','openai/']) {
    expect((await post(url,'/v1/responses',{model:alias,input:turns})).status).toBe(400);
  }
  expect((await post(url,'/v1/responses',{model:'gemini/unknown',input:turns})).status).toBe(404);
  expect((await post(url,'/v1/responses',{model:'anthropic/fixture-private',input:turns})).status).toBe(404);
  expect((await post(url,'/api/v1/ai/inference',{provider:'openai',model:'fixture-model',input:turns})).status).toBe(400);
  expect((await post(url,'/v1/responses',{model:'openai/other',input:turns})).status).toBe(404);
  expect((await post(url,'/v1/responses',{model,input:turns},{authorization:'Bearer wrong'})).status).toBe(401);
  expect(outward).not.toHaveBeenCalled();
});

it('never retries an uncertain dialogue and leaves absent usage unknown', async () => {
  const outward = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected'))
    .mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce(Response.json({object:'response',status:'completed',output}));
  const url = await start();
  const body = {model:chat.model,input:turns};
  const lost = await post(url,'/v1/responses',body);
  expect(lost.status).toBe(502);
  expect(lost.headers.get('x-should-retry')).toBe('false');
  expect(await lost.json()).toMatchObject({error:{code:'provider_outcome_unknown'}});
  expect(outward).toHaveBeenCalledTimes(1);
  const response = await post(url,'/v1/responses',body);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({usage:null});
  expect(outward).toHaveBeenCalledTimes(2);
});

it('propagates client disconnect to one in-flight dialogue without retry', async () => {
  const client = new AbortController();
  const outward = vi.spyOn(globalThis,'fetch').mockImplementation(async (_target, init) => {
    const signal = init!.signal!;
    return new Promise<Response>((_resolve,reject) => {
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
      client.abort();
    });
  });
  const url = await start();
  await expect(local(url+'/v1/responses',{method:'POST',signal:client.signal,
    headers:{authorization:'Bearer '+key,'content-type':'application/json'},
    body:JSON.stringify({model:chat.model,input:turns})})).rejects.toMatchObject({name:'AbortError'});
  await vi.waitFor(()=>expect(outward.mock.calls[0]?.[1]?.signal?.aborted).toBe(true));
  expect(outward).toHaveBeenCalledTimes(1);
});

it('takes a detached immutable snapshot before asynchronous credentials or admission checks', () => {
  const submitted = turns.map(item=>({...item}));
  const request = sdkInput('responses',{model:chat.model,input:submitted});
  expect(request).toMatchObject({provider:'openai',model:'fixture-model',input:turns});
  submitted[0]!.content = 'changed';
  expect(request?.input).toEqual(turns);
  expect(Object.isFrozen(request)).toBe(true);
  expect(Object.isFrozen(request!.input)).toBe(true);
  expect(Array.isArray(request!.input) && request!.input.every(item=>Object.isFrozen(item))).toBe(true);
});

it('refuses ambiguous or unsupported Anthropic Responses input and preserves flat Chat', async () => {
  const outward = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected'))
    .mockResolvedValueOnce(Response.json({type:'message',role:'assistant',content:[{type:'text',text:'Hi'}],stop_reason:'end_turn'}));
  const model = 'anthropic/fixture-private';
  vi.stubEnv('SIGILRAIL_PROVIDER_OMNIGATE_PRIVATE',credential);
  const url = await start({modelHub:{...hub,anthropic:{...hub.anthropic!,clientIds:['key:inference']}}});
  expect((await post(url,'/v1/responses',{model,input:[system,...turns],instructions:'Duplicate system'})).status).toBe(400);
  expect((await post(url,'/v1/responses',{model,input:[{role:'user',content:[{type:'input_image',image_url:'fixture'}]}]})).status).toBe(400);
  expect((await post(url,'/v1/chat/completions',{...chat,model})).status).toBe(200);
  expect(outward).toHaveBeenCalledTimes(1);
  expect(outward.mock.calls[0]![0]).toBe('https://api.anthropic.com/v1/messages');
  expect(JSON.parse(String(outward.mock.calls[0]![1]!.body))).toEqual({
    model:'fixture-private',max_tokens:1024,messages:chat.messages,
  });
});

it('maps only ordered, bounded string Chat turns to Anthropic Messages and keeps alias checks', async () => {
  const model='anthropic/fixture-private';
  const chatHistory=[system,...turns];
  const projected=sdkInput('chat',{model,messages:chatHistory.map(item=>({...item}))});
  expect(projected).toEqual({provider:'anthropic',model:'fixture-private',input:turns,system:system.content});
  expect(projected && Array.isArray(projected.input) && [projected,projected.input,...projected.input].every(Object.isFrozen)).toBe(true);
  const atBound=[{role:'system',content:'界'.repeat(1365)},{role:'user',content:'界'.repeat(1365)+'ok'}];
  expect(sdkInput('chat',{model,messages:atBound})).toBeDefined();
  expect(sdkInput('chat',{model,messages:[atBound[0],{...atBound[1],content:atBound[1]!.content+'a'}]})).toBeUndefined();

  const outward=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(Response.json({
    type:'message',role:'assistant',content:[{type:'text',text:'Hi '+credential},{type:'thinking',thinking:'not public'}],
    model:'fixture-private-revision',stop_reason:'end_turn',
    usage:{input_tokens:4,cache_read_input_tokens:2,cache_creation_input_tokens:3,output_tokens:1},
  }));
  vi.stubEnv('SIGILRAIL_PROVIDER_OMNIGATE_PRIVATE',credential);
  const targetHub={...hub,anthropic:{...hub.anthropic!,clientIds:['key:inference'],maxOutputTokens:64}};
  const url=await start({modelHub:targetHub});
  const body={model,messages:chatHistory};
  for(const candidate of [
    {...body,messages:[system]}, {...body,messages:turns.slice(0,2)}, {...body,messages:[system,...turns,system]},
    {...body,messages:[{role:'assistant',content:'unprompted'},...turns]},
    {...body,messages:[{role:'system',content:[{type:'text',text:'not a plain system string'}]},...turns]},
    {...body,messages:[{role:'tool',content:'not accepted'},...turns]},
    {...body,messages:[{role:'developer',content:'not accepted'},...turns]},
    {...body,stream:true}, {...body,tools:[]}, {...body,max_tokens:1000},
  ])expect((await post(url,'/v1/chat/completions',candidate)).status).toBe(400);
  expect((await post(url,'/v1/responses',{model,input:turns.slice(0,2)})).status).toBe(400);
  expect((await post(url,'/v1/chat/completions',{...body,model:'anthropic/missing'})).status).toBe(404);
  expect((await post(url,'/v1/chat/completions',body,{authorization:'Bearer invalid'})).status).toBe(401);
  expect(outward).not.toHaveBeenCalled();
  const response=await post(url,'/v1/chat/completions',body);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({model,choices:[{message:{content:'Hi [REDACTED]'}}],
    usage:{prompt_tokens:9,completion_tokens:1,total_tokens:10,prompt_tokens_details:{cached_tokens:2}}});
  expect(outward).toHaveBeenCalledTimes(1);
  const [endpoint,options]=outward.mock.calls[0]!;
  expect(endpoint).toBe('https://api.anthropic.com/v1/messages');
  expect(options).toMatchObject({redirect:'manual',headers:{'x-api-key':credential,'anthropic-version':'2023-06-01'}});
  expect(JSON.parse(String(options?.body))).toEqual({model:'fixture-private',max_tokens:64,messages:turns,system:system.content});
});

it('maps Gemini Chat history and system text to the pinned provider without enabling additional request types', async () => {
  const model='gemini/fixture-gemini';
  const history=[system,{role:'user',content:'  First '},...turns.slice(1)];
  const projected=sdkInput('chat',{model,messages:history});
  const expectedContents=[{role:'user',parts:[{text:'  First '}]},{role:'model',parts:[{text:'Hi'}]},
    {role:'user',parts:[{text:'Next'}]}];
  expect(projected).toEqual({provider:'gemini',model:'fixture-gemini',input:{
    contents:expectedContents,systemInstruction:{parts:[{text:system.content}]}}});
  const deepFrozen=(value:unknown):boolean=>value===null||typeof value!=='object'||
    (Object.isFrozen(value)&&Object.values(value).every(deepFrozen));
  expect(deepFrozen(projected)).toBe(true);
  const bytes=[{role:'system',content:'界'.repeat(1365)},{role:'user',content:'界'.repeat(1365)+'ok'}];
  expect(sdkInput('chat',{model,messages:bytes})).toBeDefined();
  expect(sdkInput('chat',{model,messages:[bytes[0],{...bytes[1],content:bytes[1]!.content+'a'}]})).toBeUndefined();
  expect(sdkInput('chat',{model:'gemini/not:an-id',messages:history})).toBeUndefined();
  const streaming=sdkInput('chat',{model,messages:history,stream:true,stream_options:{include_usage:true}},true);
  expect(streaming).toEqual({...projected,stream:true,includeUsage:true});
  expect(deepFrozen(streaming)).toBe(true);

  const checked=Response.json({modelVersion:'fixture-revision',candidates:[{finishReason:'STOP',content:{parts:[
    {text:'answer '+credential},{text:'not for client',thought:true},
  ]}}],usageMetadata:{promptTokenCount:7,candidatesTokenCount:2,thoughtsTokenCount:1,
    cachedContentTokenCount:2,totalTokenCount:10}});
  const outward=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(checked)
    .mockResolvedValueOnce(Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:'flat answer'}]}}]}));
  const env='SIGILRAIL_PROVIDER_OMNIGATE_GEMINI';
  vi.stubEnv(env,credential);
  const url=await start({modelHub:{...hub,gemini:{apiKeyEnv:env,models:['fixture-gemini'],clientIds:['key:inference'],maxOutputTokens:64},
  }}); // Streaming remains opt-in, independently of compatible Chat.
  const body={model,messages:history};
  for(const candidate of [ {...body,messages:history.slice(0,-1)}, {...body,messages:[...history,system]},
    {...body,messages:[turns[0],{role:'assistant',content:[{type:'text',text:'not a plain assistant string'}]},turns[2]]}, {...body,stream:true},
    {...body,tools:[]}, {...body,messages:[{role:'tool',content:'not text history'},...history]} ]) {
    expect((await post(url,'/v1/chat/completions',candidate)).status).toBe(400);
  }
  expect((await post(url,'/v1/responses',{model,input:history,instructions:'Duplicate system'})).status).toBe(400);
  expect((await post(url,'/v1/chat/completions',{...body,model:'gemini/not-granted'})).status).toBe(404);
  expect((await post(url,'/v1/chat/completions',body,{authorization:'Bearer invalid'})).status).toBe(401);
  expect(outward).not.toHaveBeenCalled();

  const result=await post(url,'/v1/chat/completions',body);
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({model,choices:[{message:{content:'answer [REDACTED]'}}],
    usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10,prompt_tokens_details:{cached_tokens:2},
      completion_tokens_details:{reasoning_tokens:1}}});
  const flat=await post(url,'/v1/responses',{model,input:'keep flat'});
  expect(flat.status).toBe(200);
  expect(await flat.json()).toMatchObject({model,usage:null});
  const generationConfig={maxOutputTokens:64,candidateCount:1};
  expect(outward.mock.calls.map(([endpoint,options])=>{
    expect(endpoint).toBe('https://generativelanguage.googleapis.com/v1beta/models/fixture-gemini:generateContent');
    expect(options).toMatchObject({redirect:'manual',headers:{'x-goog-api-key':credential}});
    return JSON.parse(String(options?.body));
  })).toEqual([
    {contents:[{role:'user',parts:[{text:'  First '}]},{role:'model',parts:[{text:'Hi'}]},
      {role:'user',parts:[{text:'Next'}]}],systemInstruction:{parts:[{text:system.content}]},generationConfig},
    {contents:[{role:'user',parts:[{text:'keep flat'}]}],generationConfig},
  ]);
});

it.each(['gemini','anthropic'])('reuses the bounded native %s history for plain Responses input and optional instructions', provider => {
  const model=provider+'/fixture';
  const expected=sdkInput('chat',{model,messages:[system,...turns]});
  expect(sdkInput('responses',{model,input:turns,instructions:system.content,store:false})).toEqual(expected);
  expect(sdkInput('responses',{model,input:[system,...turns.map(turn=>({...turn,type:'message'}))]})).toEqual(expected);
  expect(sdkInput('responses',{model,input:'Hello',instructions:system.content})).toEqual(
    sdkInput('chat',{model,messages:[system,{role:'user',content:'Hello'}]}));
  const projected=sdkInput('responses',{model,input:turns,instructions:system.content});
  const deepFrozen=(value:unknown):boolean=>value===null||typeof value!=='object'||
    (Object.isFrozen(value)&&Object.values(value).every(deepFrozen));
  expect(deepFrozen(projected)).toBe(true);
  const text='界'.repeat(2730);
  expect(sdkInput('responses',{model,input:text,instructions:'ok'})).toBeDefined();
  expect(sdkInput('responses',{model,input:text,instructions:'bad'})).toBeUndefined();
  const full=Array.from({length:15},(_,i)=>({role:i%2?'assistant':'user',content:'turn '+i}));
  expect(sdkInput('responses',{model,input:full,instructions:'System'})).toBeDefined();
  for(const candidate of [
    {model,input:[...full,...turns.slice(1)]}, {model,input:[system,...turns],instructions:'Duplicate'},
    {model,input:turns.slice(0,2)}, {model,input:turns.slice(1)}, {model,input:[system]},
    {model,input:[...turns,system]}, {model,input:[{role:'user',content:[{type:'input_image',image_url:'fixture'}]}]},
    {model,input:turns,store:true}, {model,input:turns,previous_response_id:'existing'},
    {model,input:turns,tools:[]}, {model,input:turns,stream:true}, {model:'gemini/not:an-id',input:turns},
  ]) expect(sdkInput('responses',candidate,true)).toBeUndefined();
});

it.each(['gemini','anthropic'])('keeps ordered typed user text as native %s blocks under the same history bounds',provider=>{
  const model=provider+'/fixture';
  const last={role:'user',content:[{type:'input_text',text:'Last part '},{type:'input_text',text:'色彩'}]};
  const submitted={model,input:[{...typedUser,content:parts.map(p=>({...p}))},turns[1]!,last],instructions:system.content};
  const expected=provider==='gemini' ? {provider,model:'fixture',input:{contents:[
    {role:'user',parts:parts.map(p=>({text:p.text}))}, {role:'model',parts:[{text:turns[1]!.content}]},
    {role:'user',parts:last.content.map(p=>({text:p.text}))},
  ],systemInstruction:{parts:[{text:system.content}]}}} : {provider,model:'fixture',input:[
    {role:'user',content:parts.map(p=>({type:'text',text:p.text}))},turns[1],
    {role:'user',content:last.content.map(p=>({type:'text',text:p.text}))},
  ],system:system.content};
  const projected=sdkInput('responses',submitted,true);
  expect(projected).toEqual(expected);
  const deepFrozen=(value:unknown):boolean=>value===null||typeof value!=='object'||
    (Object.isFrozen(value)&&Object.values(value).every(deepFrozen));
  expect(deepFrozen(projected)).toBe(true);
  submitted.input[0]!.content= 'changed';
  last.content[0]!.text='changed';
  expect(projected).toEqual(expected);
  const input=[{...typedUser,content:parts.map(p=>({...p,text:'界'.repeat(1365)}))}];
  expect(sdkInput('responses',{model,input,instructions:'ok'})).toBeDefined();
  expect(sdkInput('responses',{model,input,instructions:'bad'})).toBeUndefined();
  const eight={...typedUser,content:Array.from({length:8},(_,i)=>({type:'input_text',text:'part '+i}))};
  expect(sdkInput('responses',{model,input:[eight]})).toBeDefined();
  for(const content of [[],[{type:'input_text',text:' '}],[...eight.content,parts[0]],
    [{type:'input_text',text:'text',file_id:'fixture'}],[{type:'input_image',image_url:'fixture'}],
    [{type:'input_file',file_id:'fixture'}],[{type:'output_text',text:'unsupported'}]])
    expect(sdkInput('responses',{model,input:[{...typedUser,content}]})).toBeUndefined();
  for(const body of [{model,input:[{...typedUser,role:'system'},...turns]},
    {model,input:[turns[0],{...typedUser,role:'assistant'},turns[2]]},
    {model,input:[system,typedUser],instructions:'Duplicate'},
    {model,input:[typedUser],stream:true},{model,input:[typedUser],store:true}])
    expect(sdkInput('responses',body,true)).toBeUndefined();
  expect(sdkInput('chat',{model,messages:[typedUser]},true)).toBeUndefined();
  expect(sdkInput('chat',{model,messages:[typedUser],stream:true},true)).toBeUndefined();
});

it('records one usage event per dialogue, not one per item, without prompt or response bodies', async () => {
  const outward = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected')).mockResolvedValueOnce(Response.json({
    object:'response',status:'completed',model:'fixture-model',output,usage,
  }));
  const url = await start({tokenIntelligence:{enabled:true}});
  const history = turns.map(item => ({...item,content:'fixture-private-'+item.content}));
  const body = {model:chat.model,input:history,instructions:system.content};
  expect((await post(url,'/v1/responses',body)).status).toBe(200);
  const events = await local(url+'/api/v1/token-usage',{headers:{authorization:'Bearer '+key}});
  expect(events.status).toBe(200);
  const data = await events.json();
  expect(data).toMatchObject({events:[{gatewayIdentity:'key:inference',invocationSurface:'sdk',totalTokens:6,cost:null}]});
  for (const omitted of [system.content, ...history.map(item=>item.content), credential, key, 'Hi [REDACTED]']) {
    expect(JSON.stringify(data)).not.toContain(omitted);
  }
  expect(outward).toHaveBeenCalledTimes(1);
});
