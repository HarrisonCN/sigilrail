import { createSecretKey, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashApiKey } from '../src/auth/middleware.js';
import { loadConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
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
