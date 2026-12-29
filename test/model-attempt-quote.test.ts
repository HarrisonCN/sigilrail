import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { diffConfigs } from '../src/config/diff.js';
import { admitOpenAiTextAttempt, OpenAiTextAttemptQuoteV1, QUOTED_OPENAI_TEXT_MODEL } from '../src/costs/model-attempt-quote.js';
import { Gateway } from '../src/gateway/index.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { openAiResponsesEndpoint } from '../src/providers/openai-text.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';

const local = globalThis.fetch;
const owner = 'quote-boundary-owner-fixture';
const otherOwner = 'quote-boundary-other-issuer-fixture';
const target = QUOTED_OPENAI_TEXT_MODEL;
const alias = 'openai/' + target;
const provider = {apiKeyEnv:'SIGILRAIL_PROVIDER_QUOTE_FIXTURE', models:[target], clientIds:['key:owner'], maxOutputTokens:32};
const text = {model:alias,input:'only fixture text'};
const exactCap = '0.500160000'; // 400,000 * 1.25/M input + 32 * 5/M output, USD
const price = (validFrom:number,expiresAt:number,maximumUsd:string=exactCap) => ({
  version:'fixture-rates-v1', validFrom, expiresAt, maximumUsd,
  ratesUsdPerMillion:{input:'1',cachedInput:'0.1',cacheWriteInput:'1.25',output:'4',reasoningOutput:'5'},
});

it('requires current bounded positive terms and computes the exact, conservative ceiling', () => {
  const terms = price(1000,2000);
  expect(admitOpenAiTextAttempt(terms,32,1000)).toBe('approved');
  expect(admitOpenAiTextAttempt({...terms,maximumUsd:'0.500159999'},32,1000)).toBe('over-limit');
  expect(admitOpenAiTextAttempt(terms,32,999)).toBe('unavailable');
  expect(admitOpenAiTextAttempt(terms,32,2000)).toBe('unavailable');
  expect(admitOpenAiTextAttempt(terms,128_001,1000)).toBe('unavailable');
  expect(OpenAiTextAttemptQuoteV1.safeParse(price(1,604_800_002)).success).toBe(false);
  expect(OpenAiTextAttemptQuoteV1.safeParse({...terms,maximumUsd:'0'}).success).toBe(false);
  expect(OpenAiTextAttemptQuoteV1.safeParse({...terms,ratesUsdPerMillion:{...terms.ratesUsdPerMillion,reasoningOutput:'0.0'}}).success).toBe(false);
  expect(OpenAiTextAttemptQuoteV1.safeParse({...terms,ratesUsdPerMillion:{input:'0.01',output:'0.01'}}).success).toBe(false);
});

it('rejects quote configurations that open a second or unpinned model or lack delegated inference', () => {
  const hub = {
    openaiCompatibleCatalog:true,openaiCompatibleInference:true,openai:provider,
    universalKeys:{file:'/a/keys.sqlite',storeId:randomUUID(),
      integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_QUOTE_FIXTURE',issuerClientIds:['key:owner']},
    openaiTextAttemptQuote:price(1000,2000),
  };
  expect(ModelHubSchema.safeParse(hub).success).toBe(true);
  for (const change of [
    {openai:{...provider,models:['gpt-5.4-mini']}},
    {openai:{...provider,models:[target,'gpt-5.4-mini']}},
    {openaiResponsesStreaming:true},
    {universalKeys:undefined},
  ]) expect(ModelHubSchema.safeParse({...hub,...change}).success).toBe(false);
});

describe.skipIf(process.platform === 'win32')('opt-in per-attempt quote at the real Model Hub dispatch boundary', () => {
  let gateway: Gateway | undefined;
  let dir: string;
  let base: string;
  let server: Server | undefined;
  let outbound: unknown[];

  async function boot(terms: ReturnType<typeof price>) {
    dir = mkdtempSync(join(realpathSync(tmpdir()),'quote-boundary-'));
    const config = validateConfig({
      version:13,host:'127.0.0.1',logLevel:'error',servers:[],
      auth:{strategy:'api-key',apiKeys:[{name:'owner',key:owner},{name:'other-owner',key:otherOwner}]},
      modelHub:{
        openaiCompatibleCatalog:true,openaiCompatibleInference:true,openai:provider,
        universalKeys:{storeId:randomUUID(),file:join(dir,'keys.sqlite'),issuerClientIds:['key:owner','key:other-owner'],
          integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_QUOTE_FIXTURE'},
        openaiTextAttemptQuote:terms,
      },
    });
    vi.stubEnv(config.modelHub!.universalKeys!.integrityKeyEnv,randomBytes(32).toString('base64url'));
    vi.stubEnv(provider.apiKeyEnv,'provider-quote-local-fixture');
    UniversalModelKeys.open(config.modelHub!.universalKeys!,true).clear();
    outbound = [];
    server = createServer(async (req,res)=>{
      const buffers = [];
      for await (const chunk of req) buffers.push(chunk);
      outbound.push(JSON.parse(Buffer.concat(buffers).toString('utf8')));
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({object:'response',model:target,service_tier:'default',status:'completed',
        output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'fixture result'}]}],
        usage:{input_tokens:4,output_tokens:2,total_tokens:6}}));
    });
    await new Promise<void>(resolve=>server!.listen(0,'127.0.0.1',resolve));
    const fixture = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    vi.spyOn(globalThis,'fetch').mockImplementation((destination,options)=>{
      if (String(destination)!==openAiResponsesEndpoint) throw Error('Unexpected provider destination');
      return local(fixture,options);
    });
    gateway = new Gateway({...config,port:0});
    await gateway.start();
    base = 'http://127.0.0.1:' + gateway.address()!.port;
    const grant = await call('/api/v1/ai/keys',owner,{models:[alias],rpm:6,concurrency:1,ttlSeconds:300});
    expect(grant.status).toBe(201);
    return {key:(await grant.json()).apiKey as string,config};
  }
  function call(path:string,key:string,body:unknown) {
    return local(base+path,{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},
      body:JSON.stringify(body),redirect:'error'});
  }
  function checkQuote(key:string,path = '/api/v1/ai/keys/quote-policy') {
    return local(base+path,{headers:{authorization:'Bearer '+key},redirect:'error'});
  }
  afterEach(async()=>{
    await gateway?.stop();
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise<void>(resolve=>server!.close(()=>resolve()));
    }
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    if (dir) rmSync(dir,{recursive:true,force:true});
  });

  it('shows only policy to the named issuer with current model access, without resolving a provider key',async()=>{
    const now = Date.now();
    const {key} = await boot(price(now-1000,now+60_000));
    vi.stubEnv(provider.apiKeyEnv,undefined);
    const report = await checkQuote(owner);
    expect(report.status).toBe(200);
    expect(report.headers.get('cache-control')).toBe('no-store');
    expect(await report.json()).toEqual({version:1,mode:'quoted-openai-responses',alias,attempt:'within-attempt-cap',
      requiredHolds:{amountUsd:false,lifetimeTokens:false,minuteTokens:false}});
    expect((await checkQuote(otherOwner)).status).toBe(403);
    expect((await checkQuote(key)).status).toBe(401);
    expect((await checkQuote(owner,'/api/v1/ai/keys/quote-policy?remaining=1')).status).toBe(400);
    expect(outbound).toEqual([]);
  });

  it('lets exactly the priced SI Key request dispatch, with the same output maximum and fixed service mode', async()=>{
    const now = Date.now();
    const {key,config} = await boot(price(now-1000,now+60_000));
    for (const [path,actor,body] of [
      ['/v1/responses',owner,text],
      ['/v1/chat/completions',key,{model:alias,messages:[{role:'user',content:'test'}]}],
      ['/v1/chat/completions',key,{model:alias,messages:[{role:'user',content:'test'}],max_tokens:16}],
      ['/v1/chat/completions',key,{model:alias,messages:[{role:'user',content:'test'}],max_completion_tokens:16}],
      ['/v1/chat/completions',key,{model:alias,messages:[{role:'user',content:[{type:'text',text:'test'}]}],max_completion_tokens:16}],
      ['/v1/responses',key,{...text,instructions:'another mode'}],
      ['/v1/responses',key,{...text,input:[{role:'user',content:'another mode'}]}],
      ['/api/v1/ai/inference',owner,{provider:'openai',model:target,input:'test'}],
    ] as const) {
      expect((await call(path,actor,body)).status).toBe(403);
      expect(outbound).toEqual([]);
    }
    expect((await call('/v1/responses',key,{...text,stream:true})).status).toBe(400);
    expect((await call('/v1/responses',key,{...text,stream:true,input:[
      {role:'user',content:'First'},{role:'assistant',content:'Answer'},{role:'user',content:'Next'},
    ]})).status).toBe(400);
    expect((await call('/v1/responses',key,{...text,service_tier:'priority'})).status).toBe(400);
    expect((await call('/v1/responses',key,{...text,model:'openai/gpt-5.4-mini'})).status).toBe(404);
    const downgrade = {...config,modelHub:{...config.modelHub!,openaiTextAttemptQuote:undefined}};
    expect(diffConfigs(config,downgrade)).toEqual([expect.objectContaining({path:'modelHub',restart:true})]);
    await expect(gateway!.reload(downgrade)).rejects.toThrow('Model Hub settings require restart');
    expect(outbound).toEqual([]);
    const allowed = await call('/v1/responses',key,text);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({output:[{content:[{text:'fixture result'}]}]});
    expect(outbound).toEqual([{
      model:target,input:text.input,max_output_tokens:32,store:false,
      service_tier:'default',truncation:'disabled',tools:[],
    }]);
  });

  it('permits a smaller explicit output request only under the unchanged deployment quote',async()=>{
    const now=Date.now();
    const {key}=await boot(price(now-1000,now+60_000));
    const smaller=await call('/v1/responses',key,{...text,max_output_tokens:16});
    expect(smaller.status).toBe(200);
    expect(await smaller.json()).toMatchObject({max_output_tokens:16,usage:{total_tokens:6}});
    expect(outbound).toEqual([{model:target,input:text.input,max_output_tokens:16,store:false,
      service_tier:'default',truncation:'disabled',tools:[]}]);
    expect(await (await checkQuote(owner)).json()).toMatchObject({attempt:'within-attempt-cap'});
  });

  it('refuses another dispatch after observing time move backwards', async()=>{
    const now = Date.now();
    const {key} = await boot(price(now-1000,now+60_000));
    const wall = vi.spyOn(Date,'now').mockReturnValue(now+3000);
    expect((await call('/v1/responses',key,text)).status).toBe(200);
    wall.mockReturnValue(now+2000);
    expect(await (await checkQuote(owner)).json()).toMatchObject({attempt:'unavailable'});
    const refused = await call('/v1/responses',key,text);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({error:{code:'model_attempt_quote_unavailable'}});
    expect(outbound).toHaveLength(1);
    wall.mockRestore();
  });

  it.each([
    {limit:'0.500159999',end:60_000,status:402,code:'model_attempt_quote_over_limit'},
    {limit:exactCap,end:-1,status:503,code:'model_attempt_quote_unavailable'},
  ])('does not contact upstream when the quote is too high or no longer current ($code)',async ({limit,end,status,code})=>{
    const now = Date.now();
    const {key} = await boot(price(now-30_000,now+end,limit));
    expect(await (await checkQuote(owner)).json()).toMatchObject({attempt:status===402?'over-limit':'unavailable'});
    const blocked = await call('/v1/responses',key,text);
    expect(blocked.status).toBe(status);
    expect(await blocked.json()).toMatchObject({error:{code}});
    const smaller=await call('/v1/responses',key,{...text,max_output_tokens:16});
    expect(smaller.status).toBe(status);
    expect(await smaller.json()).toMatchObject({error:{code}});
    expect(outbound).toEqual([]);
  });
});
