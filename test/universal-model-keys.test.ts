import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Gateway } from '../src/gateway/index.js';
import * as ops from '../src/gateway/ops-events.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { hashApiKey } from '../src/auth/middleware.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';
import { loadSqlite } from '../src/monitor/audit.js';

const realFetch = globalThis.fetch;
const issuer = 'fixture-original-parent-key';
const other = 'fixture-other-parent-key';
const env = 'SIGILRAIL_UNIVERSAL_KEYS_FIXTURE';
const epochEnv = 'SIGILRAIL_MODEL_KEY_EPOCH_FIXTURE';
const secret = 'fixture-upstream-credential';
const alias = 'openai/fixture';
const second = 'anthropic/fixture';
const scope = {models:[alias,second],ttlSeconds:60,rpm:1,concurrency:1};
const auth = {strategy:'api-key' as const,apiKeys:[{name:'a', key:hashApiKey(issuer)},{name:'b',key:other}]};
let dir:string, dbPath:string, gateway:Gateway | undefined;
const options = () => ({file:dbPath, storeId:'156fd0fa-b80c-4071-97b8-3ace35048a69', integrityKeyEnv:env,issuerClientIds:['key:a','key:b']});
const hub = () => ModelHubSchema.parse({openaiCompatibleCatalog:true,openaiCompatibleInference:true,universalKeys:options(),
  openai:{apiKeyEnv:'SIGILRAIL_PROVIDER_UNIVERSAL_FIXTURE', models:['fixture','not-granted'],clientIds:['key:a','key:b']},
  anthropic:{apiKeyEnv:'SIGILRAIL_PROVIDER_UNIVERSAL_ANTHROPIC',models:['fixture'],clientIds:['key:a']}});

beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'universal-keys-'));dbPath=join(dir,'keys.sqlite');
  vi.stubEnv(env,randomBytes(32).toString('base64url'));
  vi.stubEnv('SIGILRAIL_PROVIDER_UNIVERSAL_FIXTURE',secret);
  vi.stubEnv('SIGILRAIL_PROVIDER_UNIVERSAL_ANTHROPIC','fixture-anthropic-secret');
  UniversalModelKeys.open(options(),true).clear();
});
afterEach(async()=>{
  await gateway?.stop();gateway=undefined;
  vi.restoreAllMocks();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});
});
async function start(currentAuth=auth, modelHub=hub()) {
  gateway=new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],auth:currentAuth,modelHub});
  await gateway.start();
  return 'http://127.0.0.1:'+gateway.address()!.port;
}
const call = (base:string, path:string, key:string, method='GET', value?:unknown) =>
  realFetch(base+path,{method,headers:{authorization:'Bearer '+key,...(value!==undefined ? {'content-type':'application/json'}:{})},
    ...(value===undefined ? {} : {body:JSON.stringify(value)})});
const create = (base:string, grant:unknown=scope,key=issuer) => call(base,'/api/v1/ai/keys',key,'POST',grant);
const exec=promisify(execFile);
const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url));
async function cliCatalog(base:string,apiKey:string,args:string[]=[],freshEnv:NodeJS.ProcessEnv={}) {
  const cmd=['--import','tsx',cli,'check-si-key',base,...args];
  const options={encoding:'utf8' as const,timeout:10_000,env:{...process.env,NODE_DEBUG:'',
    SIGILRAIL_SI_KEY:apiKey,...freshEnv}};
  let code=0,stdout='',stderr='';
  try {({stdout,stderr}=await exec(process.execPath,cmd,options));}
  catch (failure) {
    const err=failure as Error & {code?:number;stdout?:string;stderr?:string};
    if(typeof err.code!=='number') throw new Error('check-si-key test subprocess did not exit normally');
    code=err.code;stdout=err.stdout ?? '';stderr=err.stderr ?? '';
  }
  expect(stdout+stderr).not.toContain(apiKey);
  return {code,result:JSON.parse(stdout)};
}
const preview = (base:string, key:string, mode='1') => realFetch(base+'/api/v1/ai/keys',{
  headers:{authorization:'Bearer '+key,'X-Sigilrail-Scope-Preview':mode},
});

it('rejects old-epoch snapshots while preserving live pause, resume and revocation', async ()=>{
  const modelHub=ModelHubSchema.parse({...hub(),universalKeys:{...options(),authorizationEpochEnv:epochEnv}});
  const stop=async()=>{await gateway?.stop();gateway=undefined;};
  const subject=async(base:string)=>{
    const created=await create(base,{...scope,rpm:6,ttlSeconds:300});
    expect(created.status).toBe(201);
    const issued=await created.json();
    expect(issued.key).not.toHaveProperty('authorizationEpoch');
    expect(issued.key).not.toHaveProperty('ownerBinding');
    return issued as {key:{id:string};apiKey:string};
  };
  let base=await start();
  const legacy=await subject(base);
  await stop();
  for (const invalid of [undefined, 'not-a-uuid', '00000000-0000-0000-0000-000000000000']) {
    vi.stubEnv(epochEnv,invalid);
    await expect(start(auth,modelHub)).rejects.toThrow('Universal model key store unavailable');
    expect(gateway?.address()).toBeFalsy();
  }
  let requests=0;
  let observedProviderAuth:string|undefined;
  const provider=createServer((req,res)=>{
    requests++;
    observedProviderAuth=req.headers.authorization;
    req.resume();
    req.once('end',()=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
      model:'fixture',object:'response',status:'completed',output:[{type:'message',role:'assistant',
        content:[{type:'output_text',text:'Epoch fixture response'}]}],
    })));
  });
  try {
    await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
    const endpoint='http://127.0.0.1:' + (provider.address() as AddressInfo).port;
    vi.spyOn(globalThis,'fetch').mockImplementation((destination,init)=>{
      if (String(destination)!=='https://api.openai.com/v1/responses') throw Error('Unexpected provider destination');
      return realFetch(endpoint,init);
    });
    const inference=(key:string)=>call(base,'/v1/responses',key,'POST',{model:alias,input:'isolated fixture'});
    const earlyEpoch=randomUUID(), currentEpoch=randomUUID();
    vi.stubEnv(epochEnv,earlyEpoch);
    base=await start(auth,modelHub);
    expect((await inference(legacy.apiKey)).status).toBe(401);
    expect(requests).toBe(0);
    const old=await subject(base);
    expect((await inference(old.apiKey)).status).toBe(200);
    expect(observedProviderAuth).toBe('Bearer '+secret);
    await stop();
    const earlierSnapshot=readFileSync(dbPath);

    vi.stubEnv(epochEnv,currentEpoch);
    base=await start(auth,modelHub);
    await subject(base); // Commit an actual later-epoch state before the restore.
    await stop();
    writeFileSync(dbPath,earlierSnapshot,{mode:0o600});
    base=await start(auth,modelHub);
    expect((await inference(old.apiKey)).status).toBe(401);
    expect((await call(base,'/v1/models',old.apiKey)).status).toBe(401);
    expect(await (await call(base,'/api/v1/ai/keys',issuer)).json()).toEqual({keys:[]});
    expect((await call(base,'/api/v1/ai/keys/'+old.key.id+'/resume',issuer,'POST')).status).toBe(404);
    expect(requests).toBe(1);

    const now=await subject(base);
    const keyPath='/api/v1/ai/keys/'+now.key.id;
    expect((await call(base,keyPath+'/pause',issuer,'POST')).status).toBe(204);
    expect((await inference(now.apiKey)).status).toBe(401);
    expect((await call(base,keyPath+'/resume',issuer,'POST')).status).toBe(204);
    expect((await inference(now.apiKey)).status).toBe(200);
    expect((await call(base,keyPath,issuer,'DELETE')).status).toBe(204);
    expect((await inference(now.apiKey)).status).toBe(401);
    expect(requests).toBe(2);

    const retained=await subject(base);
    vi.stubEnv(epochEnv,earlyEpoch);
    expect((await inference(retained.apiKey)).status).toBe(503);
    expect(requests).toBe(2);
    vi.stubEnv(epochEnv,currentEpoch);
    await stop();
    // A deployed epoch-bound store cannot silently revert to default mode.
    await expect(start()).rejects.toThrow('Universal model key store unavailable');
    expect(gateway?.address()).toBeFalsy();
  } finally {
    provider.closeAllConnections();
    if(provider.listening) await new Promise<void>(resolve=>provider.close(()=>resolve()));
  }
}, 30_000);

it('projects only per-slot next steps to the manager, excluding absent, restricted and inactive issuers', async ()=>{
  const manager = 'fixture-provider-manager';
  const slot = (owner:string) => ({credentialSource:'managed-memory',models:['fixture'],clientIds:['key:'+owner]});
  const modelHub = ModelHubSchema.parse({
    openaiCompatibleCatalog:true,openaiCompatibleInference:true,
    universalKeys:{...options(),issuerClientIds:['key:a','key:expired','key:restricted','key:disabled','key:missing']},
    credentialManagement:{mode:'memory',managerClientIds:['key:manager']},
    openai:slot('a'),gemini:slot('expired'),xai:slot('restricted'),deepseek:slot('disabled'),moonshot:slot('missing'),
    qwen:slot('b'),zai:slot('a'),anthropic:hub().anthropic,
  });
  gateway = new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],modelHub,auth:{...auth,apiKeys:[
    ...auth.apiKeys,{name:'manager',key:manager},
    {name:'expired',key:'expired-gateway-fixture',expiresAt:'2000-01-01T00:00:00Z'},
    {name:'restricted',key:'restricted-gateway-fixture',tools:[]},
    {name:'disabled',key:'disabled-gateway-fixture',disabled:true},
  ]}});
  await gateway.start();
  const base='http://127.0.0.1:'+gateway.address()!.port;
  const path='/api/v1/ai/credentials';
  const get=(token:string)=>realFetch(base+path,{headers:{authorization:'Bearer '+token,'X-Sigilrail-Onboarding':'1'}});
  const legacy=await (await call(base,path,manager)).json();
  const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('Unrequested network access'));
  const listed=await get(manager);
  expect(listed.status).toBe(200);
  expect(listed.headers.get('cache-control')).toBe('no-store');
  const expected=['openai','gemini','xai','deepseek','moonshot','qwen','zai'].map(provider=>({
    provider,configured:false,revision:expect.any(String),
  }));
  expect(legacy).toEqual({credentials:expected});
  expect(await listed.json()).toEqual({credentials:expected.map(row=>({...row,onboarding:{
    catalog:['zai','qwen'].includes(row.provider)?'manual':'provider',
    siKey:['openai','zai'].includes(row.provider)?'issuer-sign-in':'no-matching-issuer',
  }}))});
  expect((await get(issuer)).status).toBe(403);
  expect((await get(other)).status).toBe(403);
  expect((await create(base,scope,manager)).status).toBe(403);
  expect((await preview(base,manager)).status).toBe(403);
  const offered = (token:string) => realFetch(base+'/api/v1/ai/models',{
    headers:{authorization:'Bearer '+token,'X-Sigilrail-Onboarding':'1'},
  });
  const eligible = await offered(issuer);
  expect(eligible.headers.get('cache-control')).toBe('no-store');
  expect(await eligible.json()).toEqual({canPrepareKey:true,models:['openai','anthropic','zai'].map(provider=>({
    provider,id:'fixture',modalities:['text'],verification:'operator-configured',catalog:provider==='zai'?'manual':'provider',
  }))});
  for (const token of [issuer,other]) {
    expect(await (await call(base,'/api/v1/ai/models',token)).json()).not.toHaveProperty('canPrepareKey');
  }
  expect((await offered(manager)).status).toBe(403);
  expect(await (await offered(other)).json()).toEqual({models:[{
    provider:'qwen',id:'fixture',modalities:['text'],verification:'operator-configured',catalog:'manual',
  }]});
  expect((await create(base,{...scope,models:['qwen/fixture']},other)).status).toBe(403);
  expect(await (await call(base,'/api/v1/ai/keys',issuer)).json()).toEqual({keys:[]});
  expect(outbound).not.toHaveBeenCalled();
});

it.each([false,true])('rechecks the current catalog caller after one rate decision (onboarding: %s)', async onboarding=>{
  // Keep the real sliding-window counters in one window throughout the reload.
  vi.spyOn(Date,'now').mockReturnValue(Date.now());
  const config={host:'127.0.0.1',port:0,logLevel:'error' as const,servers:[],auth,modelHub:hub(),
    rateLimit:{limit:2,windowSeconds:60}};
  gateway=new Gateway(config);
  await gateway.start();
  const url='http://127.0.0.1:'+gateway.address()!.port+'/api/v1/ai/models';
  const get=(token:string)=>realFetch(url,{headers:{
    authorization:'Bearer '+token,...(onboarding?{'X-Sigilrail-Onboarding':'1'}:{}),
  }});
  const replacement='fixture-rotated-parent-key';
  const router=gateway['router']!;
  const take=router.takeRateLimit;
  // Delay only completion of the actual rate decision until the new identity is live.
  const reads=vi.spyOn(router,'takeRateLimit').mockImplementationOnce(async req=>{
    const decision=await take(req);
    await gateway!.reload({...config,auth:{...auth,apiKeys:[{name:'a',key:hashApiKey(replacement)},auth.apiKeys[1]!]}});
    return decision;
  });
  const old=await get(issuer);
  expect(old.status).toBe(401);
  expect(await old.json()).toEqual({error:'Unauthorized',message:'Valid API key required'});
  const fresh=await get(replacement);
  expect(fresh.status).toBe(200);
  expect(fresh.headers.get('x-ratelimit-remaining')).toBe('0');
  const row=(provider:string,id:string)=>({provider,id,modalities:['text'],verification:'operator-configured',
    ...(onboarding?{catalog:'provider'}:{})});
  expect(await fresh.json()).toEqual({...(onboarding?{canPrepareKey:true}:{}),
    models:[row('openai','fixture'),row('openai','not-granted'),row('anthropic','fixture')]});
  const limited=await get(replacement);
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({error:'rate-limited',status:'not-dispatched'});
  expect(reads).toHaveBeenCalledTimes(3);
});

it('issues a real persistent, owner-bound one-time key; permits exact SDK aliases only and enforces the key budget', async ()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(Response.json({
    object:'response',status:'completed',usage:{input_tokens:2,output_tokens:1,total_tokens:3},output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'Hi'}]}]}));
  let base=await start();
  const response=await create(base);
  expect(response.status).toBe(201);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const {key,apiKey}=await response.json();
  expect(apiKey).toMatch(/^sk-si-[A-Za-z0-9_-]{43}$/);
  expect(Buffer.from(apiKey.slice(6),'base64url')).toHaveLength(32);
  expect(readFileSync(dbPath).includes(apiKey)).toBe(false);
  const own=await (await call(base,'/api/v1/ai/keys',issuer)).text();
  expect(own).toContain(key.id);expect(own).not.toContain(apiKey);expect(own).not.toContain('sha256:');
  expect(await (await call(base,'/api/v1/ai/keys',other)).json()).toEqual({keys:[]});
  expect((await create(base,scope,other)).status).toBe(403);
  expect((await create(base,scope,apiKey)).status).toBe(401);
  expect((await call(base,'/api/v1/ai/models',apiKey)).status).toBe(401);
  expect((await realFetch(base+'/api/v1/ai/models',{
    headers:{authorization:'Bearer '+apiKey,'X-Sigilrail-Onboarding':'1'},
  })).status).toBe(401);
  expect((await call(base,'/v1/models/'+encodeURIComponent('openai/not-granted'),apiKey)).status).toBe(404);
  expect((await call(base,'/v1/responses',apiKey,'POST',{model:'openai/not-granted',input:'hi'})).status).toBe(404);
  expect((await call(base,'/api/v1/ai/keys/'+key.id,other,'DELETE')).status).toBe(404);
  await gateway!.stop();base=await start();
  expect((await (await call(base,'/v1/models',apiKey)).json()).data.map((model:{id:string})=>model.id)).toEqual([alias,second]);
  expect((await call(base,'/v1/responses',apiKey,'POST',{model:alias,input:'hi'})).status).toBe(200);
  expect((await call(base,'/v1/responses',apiKey,'POST',{model:second,input:'hi'})).status).toBe(429);
  expect(outbound).toHaveBeenCalledTimes(1);
  const after = await (await call(base,'/api/v1/ai/keys',issuer)).json();
  expect(after.keys[0]).toMatchObject({localAttempts:1,lastUsedAt:expect.any(Number),observedTokens:3,reportedUsageAttempts:1,unknownUsageAttempts:0});
});

it('previews only the bound issuer scope without changing the legacy listing, auditing secrets or contacting providers', async ()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected'));
  let base=await start();
  const {key,apiKey}=await (await create(base,{...scope,name:'private name',note:'private note'})).json();
  const path='/api/v1/ai/keys';
  const legacy=await (await call(base,path,issuer)).json();
  expect(legacy).toEqual({keys:[{...key,localAttempts:0,lastUsedAt:null,observedTokens:null,
    reportedUsageAttempts:0,unknownUsageAttempts:0}]});
  const events=vi.spyOn(ops,'emitOpsEvent');
  const response=await preview(base,issuer);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('vary')?.toLowerCase()).toContain('x-sigilrail-scope-preview');
  expect(await response.json()).toEqual({scopePreview:[{id:key.id,keyState:'active',issuedCount:2,
    outsideScopeCount:0,effectiveAliases:[alias,second]}]});
  expect(events.mock.calls.filter(([e])=>e.source==='model-hub')).toEqual([]);
  expect(await (await preview(base,other)).json()).toEqual({scopePreview:[]});
  expect((await preview(base,issuer,'0')).status).toBe(400);
  expect((await preview(base,apiKey)).status).toBe(401);
  expect(await (await call(base,path,issuer)).json()).toEqual(legacy);
  expect((await call(base,path+'/'+key.id+'/pause',issuer,'POST')).status).toBe(204);
  expect(await (await preview(base,issuer)).json()).toEqual({scopePreview:[{id:key.id,keyState:'paused',
    issuedCount:2,outsideScopeCount:0,effectiveAliases:[]}]});
  expect((await call(base,'/v1/models',apiKey)).status).toBe(401);
  expect((await call(base,path+'/'+key.id+'/resume',issuer,'POST')).status).toBe(204);
  expect((await (await preview(base,issuer)).json()).scopePreview[0].effectiveAliases).toEqual([alias,second]);
  await gateway!.stop();
  const next='new-fixture-issuer-same-label';
  base=await start({...auth,apiKeys:[{name:'a',key:next},auth.apiKeys[1]!]});
  expect(await (await preview(base,next)).json()).toEqual({scopePreview:[]});
  expect(outbound).not.toHaveBeenCalled();
});

it('previews each authorized alias output limit, but none for paused or other issuers', async ()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('Unrequested network access'));
  const original=hub();
  const base=await start(auth,ModelHubSchema.parse({...original,
    openai:{...original.openai,maxOutputTokens:32},anthropic:{...original.anthropic,maxOutputTokens:128}}));
  const created=await create(base,{...scope,maxOutputTokens:64});
  expect(created.status).toBe(201);
  const {key,apiKey}=await created.json();
  expect(await (await preview(base,issuer)).json()).toEqual({scopePreview:[{
    id:key.id,keyState:'active',issuedCount:2,outsideScopeCount:0,effectiveAliases:[alias,second],
    outputTokenLimits:[{alias,deploymentMaximum:32,effectiveMaximum:32},
      {alias:second,deploymentMaximum:128,effectiveMaximum:64}],
  }]});
  expect(await (await preview(base,other)).json()).toEqual({scopePreview:[]});
  expect((await preview(base,apiKey)).status).toBe(401);
  expect((await call(base,'/api/v1/ai/keys/'+key.id+'/pause',issuer,'POST')).status).toBe(204);
  expect(await (await preview(base,issuer)).json()).toEqual({scopePreview:[{
    id:key.id,keyState:'paused',issuedCount:2,outsideScopeCount:0,effectiveAliases:[],
  }]});
  expect(outbound).not.toHaveBeenCalled();
});

it('previews retained future and expired keys without making either usable', async ()=>{
  const store=UniversalModelKeys.open(options());
  const parent=hashApiKey(issuer), grant={models:[alias],rpm:1,concurrency:1}, now=Date.now();
  // Provision an issuance in a later clock epoch, then an older one. Both
  // MAC-protected rows are retained; neither is currently valid.
  const future=store.issue('key:a',parent,grant,now+180_000,now+120_000)!;
  const expired=store.issue('key:a',parent,grant,now-60_000,now-120_000)!;
  store.clear();
  const base=await start();
  expect(await (await preview(base,issuer)).json()).toEqual({scopePreview:[
    {id:future.key.id,keyState:'not-yet-valid',issuedCount:1,outsideScopeCount:0,effectiveAliases:[]},
    {id:expired.key.id,keyState:'expired',issuedCount:1,outsideScopeCount:0,effectiveAliases:[]},
  ]});
  for (const token of [expired.secret,future.secret]) expect((await call(base,'/v1/models',token)).status).toBe(401);
});

it('uses the CLI with an existing persisted SI Key and reports exact scope, pause, and lost grants without inference',async()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('unexpected supplier call'));
  let base=await start();
  const issued=await create(base);
  expect(issued.status).toBe(201);
  const {key,apiKey}=await issued.json();
  expect(await cliCatalog(base+'/v1',apiKey)).toEqual({code:0,
    result:{status:'available',models:[second,alias],missing:[],unexpected:[]}});
  expect(await cliCatalog(base+'/v1',apiKey,['--expect',alias])).toEqual({code:2,
    result:{status:'mismatch',models:[second,alias],missing:[],unexpected:[second]}});
  const path='/api/v1/ai/keys/'+key.id;
  expect((await call(base,path+'/pause',issuer,'POST')).status).toBe(204);
  expect(await cliCatalog(base+'/v1',apiKey)).toEqual({code:1,result:{status:'error',reason:'authentication-refused'}});
  expect((await call(base,path+'/resume',issuer,'POST')).status).toBe(204);
  await gateway!.stop();
  const narrowed=hub();
  narrowed.openai!.models=['not-granted'];
  base=await start(auth,narrowed);
  expect(await cliCatalog(base+'/v1',apiKey,['--expect',second,alias])).toEqual({code:2,
    result:{status:'mismatch',models:[second],missing:[alias],unexpected:[]}});
  expect(await cliCatalog(base+'/v1',apiKey,['--expect',second])).toEqual({code:0,
    result:{status:'match',models:[second],missing:[],unexpected:[]}});
  const current=await (await call(base,'/api/v1/ai/keys',issuer)).json();
  expect(current.keys).toMatchObject([{id:key.id,localAttempts:0}]);
  expect(outbound).not.toHaveBeenCalled();
},30_000);

it('does not send an SI Key to a proxy, redirects, unexpected origins or HTTP debug logging',async()=>{
  const apiKey='sk-si-'+randomBytes(32).toString('base64url');
  let proxyRequests=0,catalogRequests=0,mode='catalog';
  const proxy=createServer((_req,res)=>{proxyRequests++;res.writeHead(500).end();});
  const fixture=createServer((req,res)=>{
    catalogRequests++;
    if(req.url!=='/v1/models'||req.method!=='GET'||req.headers.authorization!=='Bearer '+apiKey){
      res.writeHead(404).end();return;
    }
    if(mode==='redirect'){
      res.writeHead(302,{location:'http://127.0.0.1:'+(proxy.address() as AddressInfo).port+'/v1/models'}).end();
      return;
    }
    res.setHeader('content-type','application/json');
    if(mode==='oversize'){res.end(Buffer.alloc(17 * 1024,65));return;}
    if(mode==='empty'){res.end(JSON.stringify({object:'list',data:[]}));return;}
    if(mode==='echo'){res.end(JSON.stringify({object:'list',data:[{object:'model',id:'openai/'+apiKey}]}));return;}
    res.end(JSON.stringify({object:'list',data:[{object:'model',id:alias}]}));
  });
  const fixtures=[proxy,fixture];
  try {
    await Promise.all(fixtures.map(server=>new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))));
    const port=(fixture.address() as AddressInfo).port;
    const base='http://127.0.0.1:'+port+'/v1';
    const proxyAddress='http://127.0.0.1:'+(proxy.address() as AddressInfo).port;
    const proxies={NODE_USE_ENV_PROXY:'1',http_proxy:proxyAddress,HTTP_PROXY:proxyAddress,NO_PROXY:'',no_proxy:''};
    expect(await cliCatalog(base,apiKey,['--expect',alias],proxies)).toEqual({code:0,
      result:{status:'match',models:[alias],missing:[],unexpected:[]}});
    expect(await cliCatalog('http://localhost:'+port+'/v1',apiKey,[],proxies)).toEqual({code:1,
      result:{status:'error',reason:'invalid-input'}});
    expect(await cliCatalog(base+'\n',apiKey)).toEqual({code:1,result:{status:'error',reason:'invalid-input'}});
    expect(await cliCatalog(base,apiKey,[],{...proxies,NODE_DEBUG:'http'})).toEqual({code:1,
      result:{status:'error',reason:'http-debug-enabled'}});
    expect(catalogRequests).toBe(1);
    mode='redirect';
    expect(await cliCatalog(base,apiKey,[],proxies)).toEqual({code:1,result:{status:'error',reason:'unavailable'}});
    expect(proxyRequests).toBe(0);
    mode='empty';
    expect(await cliCatalog(base,apiKey)).toEqual({code:2,result:{status:'empty',models:[],missing:[],unexpected:[]}});
    mode='oversize';
    expect(await cliCatalog(base,apiKey)).toEqual({code:1,result:{status:'error',reason:'limit-exceeded'}});
    mode='echo';
    expect(await cliCatalog(base,apiKey)).toEqual({code:1,result:{status:'error',reason:'invalid-catalog'}});
    expect(catalogRequests).toBe(5);
  } finally {
    await Promise.all(fixtures.filter(server=>server.listening).map(server=>{
      server.closeAllConnections();
      return new Promise<void>(resolve=>server.close(()=>resolve()));
    }));
  }
},30_000);

it('intersects an existing SI grant with the restarted deployment on every model surface', async ()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected'));
  let base=await start();
  const issued=await create(base);
  expect(issued.status).toBe(201);
  const {key,apiKey}=await issued.json();
  await gateway!.stop();

  // Remove one alias and add a new one. The same model ID on another
  // provider stays granted, and the original SI key must not gain the new alias.
  const current=hub();
  current.openai!.models=['added'];
  gateway=new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],auth,modelHub:current});
  await gateway.start();
  base='http://127.0.0.1:'+gateway.address()!.port;
  const offered=await (await call(base,'/api/v1/ai/models',issuer)).json();
  expect(offered.models.map((row:{provider:string;id:string})=>row.provider+'/'+row.id)).toEqual(['openai/added',second]);
  const list=await (await call(base,'/v1/models',apiKey)).json();
  expect(list.data.map((row:{id:string})=>row.id)).toEqual([second]);
  expect(await (await preview(base,issuer)).json()).toEqual({scopePreview:[{id:key.id,keyState:'active',
    issuedCount:2,outsideScopeCount:1,effectiveAliases:[second]}]});
  expect((await call(base,'/v1/models/'+encodeURIComponent(second),apiKey)).status).toBe(200);
  for (const model of [alias,'openai/added']) {
    expect((await call(base,'/v1/models/'+encodeURIComponent(model),apiKey)).status).toBe(404);
    expect((await call(base,'/v1/responses',apiKey,'POST',{model,input:'hi'})).status).toBe(404);
    expect((await call(base,'/v1/chat/completions',apiKey,'POST',{model,messages:[{role:'user',content:'hi'}]})).status).toBe(404);
  }
  expect((await call(base,'/api/v1/ai/inference',issuer,'POST',{provider:'openai',model:'fixture',input:'hi'})).status).toBe(403);
  expect((await create(base)).status).toBe(403);
  expect((await call(base,'/api/v1/ai/keys/'+key.id+'/rotate',issuer,'POST')).status).toBe(404);
  expect((await call(base,'/api/v1/ai/keys/'+key.id+'/pause',issuer,'POST')).status).toBe(204);
  expect((await call(base,'/api/v1/ai/keys/'+key.id+'/resume',issuer,'POST')).status).toBe(404);
  expect((await call(base,'/v1/models',apiKey)).status).toBe(401);
  expect(outbound).not.toHaveBeenCalled();
});

it('atomically rotates, revokes across restart and invalidates delegations when issuer material changes', async ()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected'));
  let base=await start();
  const first=await (await create(base)).json();
  const rotate=()=>call(base,'/api/v1/ai/keys/'+first.key.id+'/rotate',issuer,'POST');
  const changed=await rotate();expect(changed.status).toBe(201);
  const second=await changed.json();
  expect((await (await preview(base,issuer)).json()).scopePreview.map((row:{id:string})=>row.id)).toEqual([second.key.id]);
  expect((await rotate()).status).toBe(404);
  expect((await call(base,'/v1/models',first.apiKey)).status).toBe(401);
  expect((await call(base,'/v1/models',second.apiKey)).status).toBe(200);
  expect((await call(base,'/api/v1/ai/keys/'+second.key.id,issuer,'DELETE')).status).toBe(204);
  expect(await (await preview(base,issuer)).json()).toEqual({scopePreview:[]});
  const third=await (await create(base)).json();
  await gateway!.stop();base=await start();
  expect((await call(base,'/v1/models',second.apiKey)).status).toBe(401);
  expect((await call(base,'/v1/models',third.apiKey)).status).toBe(200);
  await gateway!.stop();base=await start({...auth,apiKeys:[{name:'a',key:'replacement-parent-different'},auth.apiKeys[1]!]});
  expect((await call(base,'/v1/responses',third.apiKey,'POST',{model:alias,input:'hi'})).status).toBe(401);
  expect(outbound).not.toHaveBeenCalled();
});

it('fails closed on expiry and persisted state alteration; refuses overwriting an initialized store', ()=>{
  expect(()=>UniversalModelKeys.open(options(),true)).toThrow();
  const store=UniversalModelKeys.open(options());
  const issued=store.issue('key:a',hashApiKey(issuer),{models:scope.models,rpm:scope.rpm,concurrency:scope.concurrency},31_000,1000)!;
  // Only test bounded times here; the HTTP issuer independently checks actual TTL.
  expect(store.find(issued.secret,30_999)?.id).toBe(issued.key.id);
  expect(store.find(issued.secret,31_000)).toBeUndefined();
  store.clear();
  const sqlite=loadSqlite()!;
  const db=new sqlite.DatabaseSync(dbPath);
  db.exec("UPDATE model_keys SET body='[]'");
  db.close();
  expect(()=>UniversalModelKeys.open(options())).toThrow('Universal model key store unavailable');
});

it('persists pause and metadata, preserves pause on rotation, and resumes only for the bound issuer', async ()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected'));
  let base=await start();
  const created=await create(base,{...scope,name:'Build pipeline',note:'Nightly SDK'});
  expect(created.status).toBe(201);
  const original=await created.json();
  expect(original.key).toMatchObject({name:'Build pipeline',note:'Nightly SDK'});
  const action=(id:string,method:string,owner=issuer,value?:unknown)=>call(base,'/api/v1/ai/keys/'+id+'/'+method,owner,'POST',value);
  expect((await action(original.key.id,'pause',other)).status).toBe(404);
  expect((await action(original.key.id,'pause',issuer,{extra:true})).status).toBe(400);
  expect((await action(original.key.id,'pause')).status).toBe(204);
  expect((await action(original.key.id,'pause')).status).toBe(204);
  await gateway!.stop();base=await start();
  expect((await call(base,'/v1/models',original.apiKey)).status).toBe(401);
  expect((await call(base,'/v1/responses',original.apiKey,'POST',{model:alias,input:'hi'})).status).toBe(401);
  const listed=await (await call(base,'/api/v1/ai/keys',issuer)).json();
  expect(listed.keys[0]).toMatchObject({paused:true,name:'Build pipeline',note:'Nightly SDK',localAttempts:0});
  expect(JSON.stringify(listed)).not.toContain(original.apiKey);
  const rotated=await action(original.key.id,'rotate');
  expect(rotated.status).toBe(201);
  const next=await rotated.json();
  expect(next.key).toMatchObject({paused:true,name:'Build pipeline',note:'Nightly SDK',expiresAt:original.key.expiresAt});
  expect((await call(base,'/v1/models',next.apiKey)).status).toBe(401);
  expect((await action(original.key.id,'resume')).status).toBe(404);
  expect((await action(next.key.id,'resume',other)).status).toBe(404);
  expect((await action(next.key.id,'resume')).status).toBe(204);
  expect((await call(base,'/v1/models',next.apiKey)).status).toBe(200);
  expect((await call(base,'/v1/models',original.apiKey)).status).toBe(401);
  expect(outbound).not.toHaveBeenCalled();
});

it('does not resume expired keys, keys with changed parent credentials, or no-longer-authorized grants', ()=>{
  const store=UniversalModelKeys.open(options());
  try {
    const parent=hashApiKey(issuer), newParent=hashApiKey('replacement-issuer');
    const issued=store.issue('key:a',parent,{models:[alias],rpm:1,concurrency:1},31_000,1000)!;
    expect(store.setPaused('key:a',parent,issued.key.id,true,()=>false,2000)).toBe('updated');
    expect(store.setPaused('key:a',parent,issued.key.id,false,()=>false,3000)).toBeUndefined();
    expect(store.setPaused('key:a',newParent,issued.key.id,false,()=>true,3000)).toBeUndefined();
    expect(store.setPaused('key:a',parent,issued.key.id,false,()=>true,31_000)).toBeUndefined();
    expect(store.find(issued.secret,4000)).toBeUndefined();
  } finally { store.clear(); }
});

it('keeps bounded SDK dialogue on the original SI alias, RPM, usage and revocation path', async ()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected'))
    .mockResolvedValueOnce(Response.json({object:'response',status:'completed',
      usage:{input_tokens:4,output_tokens:1,total_tokens:5},output:[
        {type:'message',role:'assistant',content:[{type:'output_text',text:'Hi'}]}]}));
  const base=await start();
  const issued=await create(base,{...scope,models:[alias]});
  expect(issued.status).toBe(201);
  const {key,apiKey}=z.object({key:z.object({id:z.uuid()}),apiKey:z.string().startsWith('sk-si-')}).parse(await issued.json());
  const messages=[{role:'system',content:'Short replies'}, {role:'user',content:'Hi'},
    {role:'assistant',content:'Hey'}, {role:'user',content:'Again'}];
  const send=(model:string)=>call(base,'/v1/chat/completions',apiKey,'POST',{model,messages});
  expect((await send('openai/not-granted')).status).toBe(404);
  expect(outbound).not.toHaveBeenCalled();
  expect((await send(alias)).status).toBe(200);
  expect((await send(alias)).status).toBe(429);
  const after=await (await call(base,'/api/v1/ai/keys',issuer)).json();
  expect(after).toMatchObject({keys:[{localAttempts:1,observedTokens:5,reportedUsageAttempts:1}]});
  expect((await call(base,'/api/v1/ai/keys/'+key.id,issuer,'DELETE')).status).toBe(204);
  expect((await send(alias)).status).toBe(401);
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(outbound.mock.calls[0]?.[1]?.headers).toMatchObject({authorization:'Bearer '+secret});
});

it('reports the normal Gateway rate limit on a persisted SI Key catalog without inference', async ()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('unexpected supplier call'));
  let base=await start();
  const issued=await create(base);
  expect(issued.status).toBe(201);
  const {apiKey}=await issued.json();
  await gateway!.stop();
  gateway=new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],auth,modelHub:hub(),
    rateLimit:{limit:1,windowSeconds:60}});
  await gateway.start();
  base='http://127.0.0.1:'+gateway.address()!.port;
  const catalog=await call(base,'/v1/models',apiKey);
  expect(catalog.status).toBe(200);
  expect((await catalog.json()).data.map((model:{id:string})=>model.id)).toEqual([alias,second]);
  const limited=await call(base,'/v1/models',apiKey);
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({error:'rate-limited',status:'not-dispatched'});
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(outbound).not.toHaveBeenCalled();
});
