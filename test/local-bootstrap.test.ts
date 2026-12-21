import { mkdtempSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashApiKey } from '../src/auth/middleware.js';
import { loadConfig } from '../src/config/loader.js';
import { modelProviderIds } from '../src/providers/model-hub-config.js';
import { Gateway } from '../src/gateway/index.js';
import { beginLocalBootstrap, beginLocalRelayBootstrap, type LocalBootstrap } from '../src/setup/local-bootstrap.js';

import { relayRootNames } from '../src/setup/local-model-relay.js';

describe.skipIf(process.platform==='win32')('one-time private browser bootstrap',()=>{
  let parent:string, dir:string, setup:LocalBootstrap|undefined, gateway:Gateway|undefined;
  const key='sr-local-'+randomBytes(32).toString('base64url');
  const verifier=hashApiKey(key);
  beforeEach(()=>{parent=mkdtempSync(join(realpathSync(tmpdir()),'local-setup-'));dir=join(parent,'new');});
  afterEach(async()=>{
    if(setup){void setup.result.catch(()=>undefined);setup.cancel();setup=undefined;}
    await gateway?.stop();gateway=undefined;
    vi.unstubAllEnvs();
    rmSync(parent,{recursive:true,force:true});
  });
  const post=(s:LocalBootstrap,code=s.code,origin=s.url,body=JSON.stringify({code,verifier}))=>fetch(s.url+'/setup',
    {method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body});
  it('only publishes through a local owner-authorized request; installed configuration authenticates the real Gateway',async()=>{
    setup=await beginLocalBootstrap(dir);
    const page=await fetch(setup.url);
    expect(page.headers.get('content-security-policy')).toMatch(/default-src 'none'.*script-src 'sha256-/);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(await page.text()).not.toContain(setup.code);
    expect((await post(setup,setup.code,'https://outside.invalid')).status).toBe(403);
    expect((await post(setup,randomBytes(32).toString('base64url'))).status).toBe(403);
    expect(readdirSync(dir)).toEqual([]);
    const replies=await Promise.allSettled([post(setup),post(setup)]);
    const fulfilled=replies.flatMap(r=>r.status==='fulfilled'?[r.value.status]:[]);
    expect(fulfilled.filter(r=>r===201)).toHaveLength(1);
    const path=await setup.result;
    expect(path).toBe(join(dir,'gateway.json'));
    expect(readdirSync(dir)).toEqual(['gateway.json']);
    expect(lstatSync(path).mode&0o777).toBe(0o600);
    const bytes=readFileSync(path,'utf8');
    expect(bytes).toContain(verifier);expect(bytes).not.toContain(key);expect(bytes).not.toContain(setup.code);
    await expect(beginLocalBootstrap(dir)).rejects.toThrow('not empty');
    gateway=new Gateway({...await loadConfig(path),port:0,logLevel:'error'});
    await gateway.start();
    const url='http://127.0.0.1:'+gateway.address()!.port+'/api/v1/requests?limit=1';
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url,{headers:{Authorization:'Bearer '+key}})).status).toBe(200);
  });

  it('locks after five failures without creating an administrator; accepts a fresh local attempt only',async()=>{
    setup=await beginLocalBootstrap(dir);
    const failed=setup.result.catch(err=>err as Error);
    const wrong=randomBytes(32).toString('base64url');
    expect((await post(setup,wrong)).status).toBe(403);
    expect((await post(setup,setup.code,setup.url,JSON.stringify({code:setup.code,verifier,file:'/not-used'}))).status).toBe(403);
    expect((await post(setup,wrong)).status).toBe(403);
    expect((await post(setup,wrong)).status).toBe(403);
    expect((await post(setup,wrong)).status).toBe(429);
    expect((await failed)).toMatchObject({message:expect.stringMatching(/attempts exhausted/)});
    expect(readdirSync(dir)).toEqual([]);
    setup=await beginLocalBootstrap(dir);
    expect((await post(setup)).status).toBe(201);
    await setup.result;
  });

  it('retains a concurrent existing file and refuses aliased bootstrap directories',async()=>{
    symlinkSync(parent,join(parent,'alias'));
    await expect(beginLocalBootstrap(join(parent,'alias'))).rejects.toThrow('canonical');
    setup=await beginLocalBootstrap(dir);
    const stopped=setup.result.catch(err=>err as Error);
    const installed=join(dir,'gateway.json');
    writeFileSync(installed,'operator configuration',{mode:0o600});
    expect((await post(setup)).status).toBe(409);
    expect((await stopped)).toMatchObject({message:expect.stringMatching(/not confirm installation/)});
    expect(readFileSync(installed,'utf8')).toBe('operator configuration');
  });

  const choose=(s:LocalBootstrap,fields:Record<string,unknown>)=>
    post(s,s.code,s.url,JSON.stringify({code:s.code,verifier,...fields}));

  it('does not accept a browser grant when the terminal offered none',async()=>{
    setup=await beginLocalBootstrap(dir);
    expect(await (await fetch(setup.url)).text()).not.toContain('id="modelHubPreview"');
    expect((await choose(setup,{modelHubPreview:'enable'})).status).toBe(403);
    expect(readdirSync(dir)).toEqual([]);
    expect((await post(setup)).status).toBe(201);
    expect((await loadConfig(await setup.result)).modelHub).toBeUndefined();
  });

  it('validates the terminal selector before preparing any directory',async()=>{
    for(const alias of ['', 'other/model','openai/', 'gemini/a:b','gemini/a/b','openai/*',
      'openai/https://example.invalid','openai/sk-test','openai/'+'a'.repeat(129)]){
      await expect(beginLocalBootstrap(dir,alias)).rejects.toThrow('provider/exact-model-id');
    }
    expect(readdirSync(parent)).toEqual([]);
  });

  it('requires an exact decision on the offered grant and leaves an unchecked profile off',async()=>{
    setup=await beginLocalBootstrap(dir,'openai/text-fixture');
    for(const fields of [{},{modelHubPreview:false},{modelHubPreview:'unknown'},{modelHubPreview:'enable',model:'other'}]){
      expect((await choose(setup,fields)).status).toBe(403);
      expect(readdirSync(dir)).toEqual([]);
    }
    expect((await choose(setup,{modelHubPreview:'skip'})).status).toBe(201);
    expect((await loadConfig(await setup.result)).modelHub).toBeUndefined();
  });

  it('initializes the exact relay once from two distinct local-owner verifiers without contacting a provider',async()=>{
    for(const slot of Object.values(relayRootNames))vi.stubEnv(slot,randomBytes(32).toString('base64url'));
    const issuer=hashApiKey('sr-local-'+randomBytes(32).toString('base64url'));
    await expect(beginLocalRelayBootstrap(dir,['openai/<bad>'])).rejects.toThrow('1–16 distinct');
    setup=await beginLocalRelayBootstrap(dir,['gemini/model-one','openai/model-two'],undefined,[],4080);
    const body=(fields:Record<string,unknown>)=>JSON.stringify({code:setup!.code,managerVerifier:verifier,issuerVerifier:issuer,...fields});
    const page=await (await fetch(setup.url)).text();
    expect(page).toContain('<strong id="modelCount">2</strong>');
    expect(page).toContain('<code id="relayDashboard">http://127.0.0.1:4080/dashboard</code>');
    expect(page).not.toContain('openai/model-two');
    expect(page).not.toContain('gemini/model-one');
    expect((await post(setup,setup.code,setup.url,body({issuerVerifier:verifier}))).status).toBe(403);
    expect((await post(setup,setup.code,setup.url,body({model:'other'}))).status).toBe(403);
    expect((await post(setup,setup.code,setup.url,body({port:4090}))).status).toBe(403);
    expect(readdirSync(parent)).toEqual([]);
    const replies=await Promise.allSettled([post(setup,setup.code,setup.url,body({})),post(setup,setup.code,setup.url,body({}))]);
    expect(replies.filter(r=>r.status==='fulfilled'&&r.value.status===201)).toHaveLength(1);
    const config=await loadConfig(await setup.result);
    expect(config).toMatchObject({host:'127.0.0.1',port:4080});
    expect(config.auth?.apiKeys).toEqual([
      {name:'provider-manager',key:verifier},{name:'model-issuer',key:issuer},
    ]);
    expect(config.modelHub?.gemini?.models).toEqual(['model-one']);
    expect(config.modelHub?.openai?.models).toEqual(['model-two']);
    expect(readdirSync(dir).sort()).toEqual(['gateway.json','provider-vault.sqlite','si-keys.sqlite']);
  });

  it('does not open a relay setup without both roots or modify a destination created after start',async()=>{
    for(const slot of Object.values(relayRootNames))vi.stubEnv(slot,undefined);
    await expect(beginLocalRelayBootstrap(dir,['openai/model-two'])).rejects.toThrow('separate canonical');
    for(const slot of Object.values(relayRootNames))vi.stubEnv(slot,randomBytes(32).toString('base64url'));
    setup=await beginLocalRelayBootstrap(dir,['openai/model-two']);
    const outcome=setup.result.catch(err=>err as Error);
    writeFileSync(dir,'retain original content',{mode:0o600});
    const body=JSON.stringify({code:setup.code,managerVerifier:verifier,issuerVerifier:hashApiKey('other-generated-secret')});
    expect((await post(setup,setup.code,setup.url,body)).status).toBe(409);
    expect((await outcome)).toMatchObject({message:expect.stringMatching(/not confirm installation/)});
    expect(readFileSync(dir,'utf8')).toBe('retain original content');
  });

  it.each(modelProviderIds)('accepts a single %s preview with a fixed environment reference, not its value',async provider=>{
    const slot='SIGILRAIL_PROVIDER_'+provider.toUpperCase()+'_API_KEY';
    const marker='fixture-provider-not-a-secret';
    vi.stubEnv(slot,marker);
    setup=await beginLocalBootstrap(dir,provider+'/fixture-only');
    const page=await (await fetch(setup.url)).text();
    expect(page).toContain(slot);
    expect(page).not.toContain('fixture-only');
    expect(page).not.toContain(marker);
    expect(page).not.toContain(setup.code);
    expect((await choose(setup,{modelHubPreview:'enable'})).status).toBe(201);
    const path=await setup.result;
    const saved=readFileSync(path,'utf8');
    expect(saved).not.toContain(marker);
    expect(saved).not.toContain(key);
    expect(saved).not.toContain(setup.code);
    expect(JSON.parse(saved).version).toBe(13);
    const config=await loadConfig(path);
    expect(config.auth?.apiKeys).toEqual([{name:'local-admin',key:verifier}]);
    expect(config.modelHub).toEqual({[provider]:{apiKeyEnv:slot,models:['fixture-only'],clientIds:['key:local-admin']}});
  });
});
