import { afterEach, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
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
