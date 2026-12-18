import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { inspectPlannedModelRelayHttps, parsePlannedModelRelayBaseUrl } from '../src/setup/model-relay-https-preflight.js';

const leafPath=fileURLToPath(new URL('./fixtures/model-relay-preflight-leaf.pem',import.meta.url));
const goodUrl='https://relay.example.net/v1';
const publicLeaf=readFileSync(leafPath,'utf8');
const issued=new X509Certificate(publicLeaf);
const fingerprint=issued.fingerprint256.replaceAll(':','').toLowerCase();
const validTime=Date.parse(issued.validFrom)+1000;
const raw={
  version:13,host:'127.0.0.1',servers:[],
  auth:{strategy:'api-key',apiKeys:[{name:'relay-owner',key:'sha256:'+'1'.repeat(64)}]},
  modelHub:{
    openaiCompatibleCatalog:true,openaiCompatibleInference:true,
    openai:{apiKeyEnv:'SIGILRAIL_PROVIDER_UNUSED_PREFLIGHT',models:['existing-model'],clientIds:['key:relay-owner']},
    universalKeys:{file:'/example-only/si-keys.sqlite',storeId:'d66f34a2-153b-4516-8a17-4ec63b18af49',
      integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_UNUSED_PREFLIGHT',issuerClientIds:['key:relay-owner']},
  },
};

describe('offline Model Hub HTTPS preflight',()=>{
  let dir:string;
  beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'relay-https-preflight-'));});
  afterEach(()=>{vi.restoreAllMocks();rmSync(dir,{recursive:true,force:true});});

  it.each([
    'http://relay.example.net/v1','https://relay.example.net/v1/','https://relay.example.net:443/v1',
    'https://relay.example.net:0/v1','https://relay.example.net/v1?query',
    'https://relay.example.net/a/../v1','https://relay.example.net/v1#part',
    'https://user@example.net/v1','https://localhost/v1','https://some.localhost/v1',
    'https://proxy.internal/v1','https://127.0.0.1/v1','https://[::1]/v1','https://docker/v1',
    'https://relay.example.net./v1','https://Relay.example.net/v1','https://relay.example.net\\v1',
  ])('refuses noncanonical or non-DNS address %s',url=>{
    expect(()=>parsePlannedModelRelayBaseUrl(url)).toThrow('canonical HTTPS DNS address');
  });

  it('checks one explicit address without changing configuration or calling the network',async()=>{
    const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('offline only'));
    const config=validateConfig(raw), original=JSON.stringify(config);
    const report=await inspectPlannedModelRelayHttps(config,goodUrl,leafPath,fingerprint,validTime);
    expect(report).toEqual({result:'offline-leaf-match',plannedBaseUrl:goodUrl,
      leafFingerprintSha256:fingerprint,leafNotAfter:new Date(Date.parse(issued.validTo)).toISOString(),fingerprintPinned:true,
      dns:'not-checked',certificateChain:'not-checked',liveTlsAndProxy:'not-checked',siKeyRemoteAccess:'disabled'});
    expect(parsePlannedModelRelayBaseUrl('https://relay.example.net:8443/v1').port).toBe('8443');
    expect(JSON.stringify(config)).toBe(original);
    expect(outbound).not.toHaveBeenCalled();
  });

  it('requires SANs, a valid window, and an exact optional fingerprint',async()=>{
    const c=validateConfig(raw);
    for(const host of ['cn-only.example.net','nested.name.edge.example.net','wrong.example.net']){
      await expect(inspectPlannedModelRelayHttps(c,'https://'+host+'/v1',leafPath,undefined,validTime)).rejects.toThrow('DNS SAN');
    }
    await expect(inspectPlannedModelRelayHttps(c,'https://one.edge.example.net/v1',leafPath,undefined,validTime))
      .resolves.toMatchObject({siKeyRemoteAccess:'disabled'});
    for(const time of [Date.parse(issued.validFrom)-1,Date.parse(issued.validTo),NaN]){
      await expect(inspectPlannedModelRelayHttps(c,goodUrl,leafPath,undefined,time)).rejects.toThrow('not currently valid');
    }
    await expect(inspectPlannedModelRelayHttps(c,goodUrl,leafPath,'0'.repeat(64),validTime)).rejects.toThrow('does not match');
    await expect(inspectPlannedModelRelayHttps(c,goodUrl,leafPath,'wrong',validTime)).rejects.toThrow('hexadecimal digits');
  });

  it('rejects private or bundled inputs and a non-loopback or proxy configuration',async()=>{
    const c=validateConfig(raw), file=join(dir,'input.pem');
    for(const content of [publicLeaf+publicLeaf,'-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----',
      'A'.repeat(16*1024+1)]){
      writeFileSync(file,content);
      await expect(inspectPlannedModelRelayHttps(c,goodUrl,file,undefined,validTime)).rejects.toThrow('one readable public PEM leaf');
    }
    for(const invalid of [{...c,host:'0.0.0.0'},{...c,security:{...c.security,trustProxy:true}}]){
      await expect(inspectPlannedModelRelayHttps(invalid,goodUrl,leafPath,undefined,validTime)).rejects.toThrow('direct-loopback');
    }
  });

  it('uses the real CLI and explicit input, with no store files or new configuration',()=>{
    const file=join(dir,'gateway.json'), saved=JSON.stringify(raw);
    writeFileSync(file,saved);
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('MCP_GATEWAY_')));
    function run(url:string){
      return spawnSync(process.execPath,['--import','tsx','src/cli.ts','check-model-relay-https',
        '--config',file,'--public-base-url',url,'--leaf-cert',leafPath,'--expected-fingerprint',fingerprint],
        {env,encoding:'utf8',timeout:15000});
    }
    const good=run(goodUrl);
    expect(good.status).toBe(0);
    expect(JSON.parse(good.stdout)).toMatchObject({plannedBaseUrl:goodUrl,fingerprintPinned:true,siKeyRemoteAccess:'disabled'});
    const bad=run('https://wrong.example.net/v1');
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe('');
    expect(bad.stderr).toMatch(/DNS SAN/);
    expect(readFileSync(file,'utf8')).toBe(saved);
    expect(readdirSync(dir)).toEqual(['gateway.json']);
  },25000);
});
