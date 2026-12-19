import { createSecretKey, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashApiKey } from '../src/auth/middleware.js';
import { loadConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { provisionLocalModelRelay, relayRootNames } from '../src/setup/local-model-relay.js';

describe.skipIf(process.platform==='win32')('opt-in local text relay configuration',()=>{
  let parent:string, dir:string, gateway:Gateway|undefined;
  const nativeFetch = globalThis.fetch;
  const alias = 'gemini/one-text-model';
  const root = () => randomBytes(32).toString('base64url');
  beforeEach(()=>{
    parent=mkdtempSync(join(realpathSync(tmpdir()),'local-model-relay-'));
    dir=join(parent,'new');
    vi.stubEnv(relayRootNames.vault,root());
    vi.stubEnv(relayRootNames.issuance,root());
  });
  afterEach(async()=>{
    await gateway?.stop(); gateway=undefined;
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    rmSync(parent,{recursive:true,force:true});
  });
  it('creates both private stores, publishes exactly one authorized model and starts the real Gateway',async()=>{
    const outbound = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('unexpected supplier call'));
    const setup=await provisionLocalModelRelay(dir,[alias]);
    expect(setup.configPath).toBe(join(dir,'gateway.json'));
    expect(setup.managerKey).not.toBe(setup.issuerKey);
    for(const key of [setup.managerKey,setup.issuerKey]) expect(key).toMatch(/^sr-local-[A-Za-z0-9_-]{43}$/);
    expect(readdirSync(dir).sort()).toEqual(['gateway.json','provider-vault.sqlite','si-keys.sqlite']);
    expect(lstatSync(dir).mode&0o777).toBe(0o700);
    for(const name of readdirSync(dir)) expect(lstatSync(join(dir,name)).mode&0o777).toBe(0o600);
    const saved=readFileSync(setup.configPath,'utf8');
    for(const secret of [setup.managerKey,setup.issuerKey,process.env[relayRootNames.vault]!,process.env[relayRootNames.issuance]!])
      expect(saved).not.toContain(secret);
    const config=await loadConfig(setup.configPath);
    expect(config.auth?.apiKeys).toEqual([
      {name:'provider-manager',key:hashApiKey(setup.managerKey)}, {name:'model-issuer',key:hashApiKey(setup.issuerKey)},
    ]);
    expect(config.modelHub?.gemini).toEqual({
      credentialSource:'managed-encrypted',clientIds:['key:model-issuer'],models:['one-text-model'],
    });
    gateway=new Gateway({...config,port:0,logLevel:'error'});
    await gateway.start();
    const base='http://127.0.0.1:'+gateway.address()!.port;
    const modelList=(token:string)=>nativeFetch(base+'/v1/models',{headers:{authorization:'Bearer '+token}});
    expect((await modelList(setup.managerKey)).status).toBe(403);
    expect((await (await modelList(setup.issuerKey)).json()).data.map((r:{id:string})=>r.id)).toEqual([alias]);
    const status=(token:string)=>nativeFetch(base+'/api/v1/ai/credentials',{headers:{authorization:'Bearer '+token}});
    expect((await status(setup.managerKey)).status).toBe(200);
    expect((await status(setup.issuerKey)).status).toBe(403);
    expect(outbound).not.toHaveBeenCalled();
    await expect(provisionLocalModelRelay(dir,[alias])).rejects.toThrow('Existing files were not changed');
    expect(readFileSync(setup.configPath,'utf8')).toBe(saved);
  });
  it('rejects missing roots, the same root twice, and unknown or credential-like model aliases before installation',async()=>{
    vi.stubEnv(relayRootNames.issuance,undefined);
    await expect(provisionLocalModelRelay(dir,[alias])).rejects.toThrow('separate canonical');
    vi.stubEnv(relayRootNames.issuance,process.env[relayRootNames.vault]);
    await expect(provisionLocalModelRelay(dir,[alias])).rejects.toThrow('separate canonical');
    vi.stubEnv(relayRootNames.issuance,root());
    for(const malformed of ['other/model','openai/sk-fixture','gemini/models/one','gemini/a:b','gemini/'+root()])
      await expect(provisionLocalModelRelay(dir,[malformed])).rejects.toThrow();
    for (const invalid of [[],[alias,alias],Array.from({length:17},(_,i)=>'gemini/fixture-'+i)])
      await expect(provisionLocalModelRelay(dir,invalid)).rejects.toThrow('1–16 distinct');
    expect(readdirSync(parent)).toEqual([]);
  });
  it('groups models by exact provider and permits the same distinct alias suffix at two providers',async()=>{
    const setup=await provisionLocalModelRelay(dir,[alias,'openai/one-text-model','gemini/other-text-model']);
    const config=await loadConfig(setup.configPath);
    expect(config.modelHub?.gemini?.models).toEqual(['one-text-model','other-text-model']);
    expect(config.modelHub?.openai?.models).toEqual(['one-text-model']);
    expect(config.modelHub?.anthropic).toBeUndefined();
    expect(config.modelHub?.credentialManagement?.managerClientIds).toEqual(['key:provider-manager']);
  });
  it('rejects ambiguous discovery slots before creating any files',async()=>{
    for (const [models,slots] of [
      [[alias],['gemini']], [[],['gemini','gemini']], [[],['qwen']], [[],['zai']], [[],['unknown']],
    ] as const) {
      await expect(provisionLocalModelRelay(dir,models,undefined,slots)).rejects.toThrow('catalog-enabled');
    }
    expect(readdirSync(parent)).toEqual([]);
  });
  it('allows catalog discovery before authorization, then reuses that vault entry for an explicitly authorized SI Key after restart',async()=>{
    const secret='fixture-gemini-secret-'+root();
    const model='one-text-model';
    const seen:string[]=[];
    const fixture=createServer((req,res)=>{
      if(req.headers['x-goog-api-key']!==secret){res.writeHead(401).end();return;}
      const path=new URL(req.url!,'http://127.0.0.1').pathname;
      seen.push(req.method+' '+path);
      res.setHeader('content-type','application/json');
      if(req.method==='GET'&&path==='/v1beta/models')return res.end(JSON.stringify({models:[
        {name:'models/'+model,supportedGenerationMethods:['generateContent']},
        {name:'models/another-listed-model',supportedGenerationMethods:['generateContent']},
      ]}));
      if(req.method==='POST'&&path==='/v1beta/models/'+model+':generateContent'){
        req.resume();
        return res.end(JSON.stringify({modelVersion:model,candidates:[
          {finishReason:'STOP',content:{role:'model',parts:[{text:'fixture answer'}]}},
        ],usageMetadata:{promptTokenCount:2,candidatesTokenCount:1,totalTokenCount:3}}));
      }
      res.writeHead(404).end();
    });
    await new Promise<void>(resolve=>fixture.listen(0,'127.0.0.1',resolve));
    try {
      vi.spyOn(globalThis,'fetch').mockImplementation((target,options)=>{
        const url=new URL(String(target));
        if(url.origin!=='https://generativelanguage.googleapis.com'||!url.pathname.startsWith('/v1beta/models')||
            options?.redirect!=='manual') throw Error('Unexpected outbound request');
        return nativeFetch('http://127.0.0.1:'+(fixture.address() as AddressInfo).port+url.pathname+url.search,options);
      });
      const setup=await provisionLocalModelRelay(dir,[],undefined,['gemini']);
      const config=await loadConfig(setup.configPath);
      const hub=config.modelHub!;
      const slot=hub.gemini!;
      expect(slot).toEqual({discoveryOnly:true,credentialSource:'managed-encrypted',clientIds:[],models:[]});
      for (const invalid of [{...slot,models:[model]},{...slot,clientIds:['key:model-issuer']},
        {...slot,credentialSource:'managed-memory'},{...slot,apiKeyEnv:'SIGILRAIL_PROVIDER_FIXTURE'},
        {credentialSource:'managed-encrypted',clientIds:[],models:[]}])
        expect(ModelHubSchema.safeParse({...hub,gemini:invalid}).success).toBe(false);
      expect(ModelHubSchema.safeParse({...hub,geminiChatStreaming:true}).success).toBe(false);
      expect(ModelHubSchema.safeParse({...hub,qwen:slot}).success).toBe(false);
      let base='';
      async function start(){
        gateway=new Gateway({...await loadConfig(setup.configPath),port:0,logLevel:'error'});
        await gateway.start();
        base='http://127.0.0.1:'+gateway.address()!.port;
      }
      const request=(path:string,key:string,method='GET',body?:unknown,headers?:Record<string,string>) =>
        nativeFetch(base+path,{method,headers:{authorization:'Bearer '+key,...headers,
          ...(body===undefined?{}:{'content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
      const api='/api/v1/ai';
      const provision=(selected:string,key=setup.issuerKey)=>request(api+'/keys',key,'POST',
        {models:[selected],rpm:6,concurrency:1,ttlSeconds:300});
      await start();
      const slots=()=>request(api+'/credentials',setup.managerKey,'GET',undefined,{'X-Sigilrail-Onboarding':'1'});
      const status=(await (await slots()).json()).credentials[0];
      expect(status).toMatchObject({provider:'gemini',configured:false,
        onboarding:{catalog:'provider',siKey:'deployment-approval-required'}});
      expect((await request(api+'/credentials',setup.issuerKey)).status).toBe(403);
      expect((await request(api+'/models/discovery/gemini',setup.issuerKey,'POST')).status).toBe(403);
      const save=await request(api+'/credentials/gemini',setup.managerKey,'PUT',{secret,expectedRevision:status.revision});
      expect(save.status).toBe(200);
      const {revision}=await save.json();
      expect(seen).toEqual([]);
      const catalog=await request(api+'/models/discovery/gemini',setup.managerKey,'POST',undefined,
        {'X-Sigilrail-Credential-Revision':revision});
      expect(catalog.status).toBe(200);
      const inventory=await catalog.json();
      expect(inventory).toMatchObject({complete:true,canPreviewAuthorization:true,total:2});
      expect(inventory.models.every((row:{configuredForGateway:boolean})=>row.configuredForGateway===false)).toBe(true);
      const review=await request(api+'/models/authorization-preview',setup.managerKey,'POST',
        {selections:[{provider:'gemini',revision,viewId:inventory.catalogViewId,models:[model]}]});
      expect(await review.json()).toMatchObject({authorizationChanged:false,
        models:[{provider:'gemini',id:model,deploymentPolicy:'approval-required',providerEntitlement:'unknown'}]});
      expect((await provision(alias,setup.managerKey)).status).toBe(403);
      expect((await provision(alias)).status).toBe(403);
      expect((await request('/v1/models',setup.issuerKey)).status).toBe(403);
      expect((await request('/v1/responses',setup.issuerKey,'POST',{model:alias,input:'fixture prompt'})).status).toBe(403);
      expect(seen).toEqual(['GET /v1beta/models']);
      await gateway!.stop();gateway=undefined;
      // Only a deployment operator can make this separate configuration
      // change. Preserve both SQLite files and the issuing principal.
      const operator=JSON.parse(readFileSync(setup.configPath,'utf8'));
      operator.modelHub.gemini={credentialSource:'managed-encrypted',models:[model],clientIds:['key:model-issuer']};
      writeFileSync(setup.configPath,JSON.stringify(operator)+'\n');
      await start();
      const persisted=(await (await slots()).json()).credentials[0];
      expect(persisted).toMatchObject({configured:true,revision,onboarding:{siKey:'issuer-sign-in'}});
      expect((await provision('gemini/another-listed-model')).status).toBe(403);
      const issue=await provision(alias);
      expect(issue.status).toBe(201);
      const {apiKey}=await issue.json();
      const listed=await request('/v1/models',apiKey);
      expect((await listed.json()).data.map((row:{id:string})=>row.id)).toEqual([alias]);
      expect((await request('/v1/responses',apiKey,'POST',{model:'gemini/another-listed-model',input:'fixture prompt'})).status).toBe(404);
      const inference=await request('/v1/responses',apiKey,'POST',{model:alias,input:'fixture prompt'});
      expect(inference.status).toBe(200);
      expect(await inference.json()).toMatchObject({status:'completed',usage:{total_tokens:3},
        output:[{content:[{type:'output_text',text:'fixture answer'}]}]});
      expect(seen).toEqual(['GET /v1beta/models','POST /v1beta/models/one-text-model:generateContent']);
      expect(readFileSync(setup.configPath,'utf8')).not.toContain(secret);
    } finally {
      fixture.closeAllConnections();
      await new Promise<void>(resolve=>fixture.close(()=>resolve()));
    }
  });
  it('keeps prompted native roots outside the environment and opens the same stores with independent environment custody',async()=>{
    for(const name of Object.values(relayRootNames))vi.stubEnv(name,undefined);
    const vault=randomBytes(32), issuance=randomBytes(32);
    const keys={vault:createSecretKey(vault),issuance:createSecretKey(issuance)};
    try {
      await expect(provisionLocalModelRelay(dir,[alias],{vault:keys.vault,issuance:keys.vault})).rejects.toThrow('two distinct');
      expect(readdirSync(parent)).toEqual([]);
      const setup=await provisionLocalModelRelay(dir,[alias],keys);
      expect(process.env[relayRootNames.vault]).toBeUndefined();
      expect(process.env[relayRootNames.issuance]).toBeUndefined();
      const saved=readFileSync(setup.configPath,'utf8');
      expect(saved).not.toContain(vault.toString('base64url'));
      expect(saved).not.toContain(issuance.toString('base64url'));
      const config={...await loadConfig(setup.configPath),port:0,logLevel:'error' as const};
      await expect(new Gateway({...config,host:'0.0.0.0'}).start(keys)).rejects.toThrow('dedicated local');
      gateway=new Gateway(config);
      await gateway.start(keys);
      await gateway.stop();gateway=undefined;
      vi.stubEnv(relayRootNames.vault,vault.toString('base64url'));
      vi.stubEnv(relayRootNames.issuance,issuance.toString('base64url'));
      await expect(new Gateway(config).start(keys)).rejects.toThrow('Unset the two local relay root');
      gateway=new Gateway(config);
      await gateway.start();
      const base='http://127.0.0.1:'+gateway.address()!.port;
      const response=await nativeFetch(base+'/v1/models',{headers:{Authorization:'Bearer '+setup.issuerKey}});
      expect(response.status).toBe(200);
      expect((await response.json()).data.map((model:{id:string})=>model.id)).toEqual([alias]);
    } finally {vault.fill(0);issuance.fill(0);}
  });

  it('does not follow a symlink or change an existing directory or file',async()=>{
    const old=join(parent,'old');
    writeFileSync(old,'do not replace',{mode:0o600});
    symlinkSync(parent,join(parent,'alias'));
    await expect(provisionLocalModelRelay(join(parent,'alias','new'),[alias])).rejects.toThrow('canonical parent');
    await expect(provisionLocalModelRelay(parent,[alias])).rejects.toThrow('Existing files were not changed');
    await expect(provisionLocalModelRelay(old,[alias])).rejects.toThrow('Existing files were not changed');
    expect(readFileSync(old,'utf8')).toBe('do not replace');
    expect(readdirSync(parent).sort()).toEqual(['alias','old']);
    chmodSync(parent,0o777);
    await expect(provisionLocalModelRelay(dir,[alias])).rejects.toThrow('not writable by others');
    expect(readdirSync(parent).sort()).toEqual(['alias','old']);
  });
});
