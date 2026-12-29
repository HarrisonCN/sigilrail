import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, createSecretKey, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashApiKey } from '../src/auth/middleware.js';
import { loadConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { TokenUsageLedger } from '../src/observability/token-usage.js';
import { loadReviewedLocalModelRelay, reviewLocalModelRelayAuthorization } from '../src/setup/local-model-authorization-review.js';
import { parseLocalRelayPort, provisionLocalModelRelay, relayRootNames } from '../src/setup/local-model-relay.js';

describe.skipIf(process.platform==='win32')('opt-in local text relay configuration',()=>{
  let parent:string, dir:string, gateway:Gateway|undefined;
  const nativeFetch = globalThis.fetch;
  const alias = 'gemini/one-text-model';
  const root = () => randomBytes(32).toString('base64url');
  const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url));
  const withoutRoots=()=>Object.fromEntries(Object.entries(process.env)
    .filter(([name])=>name!==relayRootNames.vault&&name!==relayRootNames.issuance));
  const reviewArgs=(configPath:string,...options:string[])=>[
    '--import','tsx',cli,'review-model-relay-authorization','--config',configPath,'--model',alias,...options,
  ];
  const hasReviewTerminal=process.platform==='linux' &&
    /util-linux/.test(spawnSync('script',['--version'],{encoding:'utf8'}).stdout ?? '');
  async function reviewInTerminal(configPath:string,answer:string,onPreview:(text:string)=>void=()=>{},options:string[]=[]) {
    // A real Linux PTY. Quote every fixed test-only command argument; this is
    // not a production subprocess or a path accepting shell text from users.
    const shellArg=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
    const cmd=[process.execPath,...reviewArgs(configPath,'--interactive',...options)].map(shellArg).join(' ');
    const child=spawn('script',['-q','-e','-f','-E','never','-c',cmd,'/dev/null'],{
      env:{...withoutRoots(),TERM:'dumb',SHELL:'/bin/sh'},stdio:['pipe','pipe','pipe'],
    });
    let output='';
    const observe=(chunk:Buffer)=>{output=(output+chunk.toString()).slice(-8192);};
    child.stdout.on('data',observe); child.stderr.on('data',observe);
    const closed=once(child,'close');
    // Attach a rejection handler while waiting to observe the prompt.
    closed.catch(()=>{});
    let timeout:NodeJS.Timeout|undefined;
    try {
      await vi.waitFor(()=>expect(output).toContain('Type STAGE to write only the candidate shown above'),
        {timeout:8_000,interval:25});
      onPreview(output);
      child.stdin.write(answer);
      const [code]=await Promise.race([closed,new Promise<never>((_,reject)=>{
        timeout=setTimeout(()=>reject(new Error('Interactive review did not exit')),8_000);
      })]);
      return {code,output};
    } finally {clearTimeout(timeout);child.stdin.destroy();child.kill();}
  }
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
    expect(config.port).toBe(4000);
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
  it('validates the custom setup port before creating a configuration or opening its stores',async()=>{
    for(const input of ['0','1023','65536','04000','4e3','4.0','+4000','4000 ','127.0.0.1:4000']) {
      expect(()=>parseLocalRelayPort(input)).toThrow('1024 to 65535');
    }
    for(const input of [0,1023,65536,4000.5,NaN]) {
      await expect(provisionLocalModelRelay(dir,[alias],undefined,[],input)).rejects.toThrow('1024 to 65535');
    }
    expect(readdirSync(parent)).toEqual([]);
    expect([undefined,'1024','65535'].map(parseLocalRelayPort)).toEqual([4000,1024,65535]);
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
  it('does not accept an interactive approval over a pipe or in combination with the prior-digest mode',async()=>{
    const setup=await provisionLocalModelRelay(dir,[],undefined,['gemini']);
    const preview=reviewLocalModelRelayAuthorization(setup.configPath,[alias]);
    const snapshot=readdirSync(dir).sort();
    const env=withoutRoots();
    const pipe=spawnSync(process.execPath,reviewArgs(setup.configPath,'--interactive'),
      {input:'STAGE\n',encoding:'utf8',timeout:8_000,env});
    expect(pipe.status).toBe(1);
    expect(pipe.stderr).toContain('requires a private terminal');
    expect(pipe.stdout).toBe('');
    const both=spawnSync(process.execPath,reviewArgs(setup.configPath,'--interactive','--write-candidate',preview.reviewDigest),
      {input:'STAGE\n',encoding:'utf8',timeout:8_000,env});
    expect(both.status).toBe(1);
    expect(both.stderr).toContain('not both');
    expect(readdirSync(dir).sort()).toEqual(snapshot);
  });

  it.skipIf(!hasReviewTerminal)('cancels interactive staging and rejects a changed review without touching the relay',async()=>{
    const setup=await provisionLocalModelRelay(dir,['openai/existing-model'],undefined,['gemini']);
    const original=readFileSync(setup.configPath,'utf8');
    const before=readdirSync(dir).sort();
    const preview=reviewLocalModelRelayAuthorization(setup.configPath,[alias]);
    for(const input of ['\n','\x03','\x04']) {
      const cancel=await reviewInTerminal(setup.configPath,input,output=>{
        expect(output).toContain(preview.reviewDigest);
        expect(output).toContain('openai/existing-model');
        expect(output).toContain(alias);
        expect(readdirSync(dir).sort()).toEqual(before);
      });
      expect(cancel.code).toBe(1);
      expect(cancel.output).toContain('No candidate was written');
    }
    const changed=JSON.parse(original);
    changed.modelHub.openai.models=['other-existing-model'];
    const replaced=JSON.stringify(changed,null,2)+'\n';
    const stale=await reviewInTerminal(setup.configPath,'STAGE\n',()=>{
      expect(readdirSync(dir).sort()).toEqual(before);
      writeFileSync(setup.configPath,replaced);
    });
    expect(stale.code).toBe(1);
    expect(stale.output).toContain('review digest does not match');
    expect(readFileSync(setup.configPath,'utf8')).toBe(replaced);
    expect(readdirSync(dir).sort()).toEqual(before);
  },45_000);

  it('pins the exact source and selected models, refuses unsafe files and never replaces an existing candidate',async()=>{
    const setup=await provisionLocalModelRelay(dir,['openai/existing-model'],undefined,['gemini','anthropic']);
    const original=readFileSync(setup.configPath,'utf8');
    const before=readdirSync(dir).sort();
    const preview=reviewLocalModelRelayAuthorization(setup.configPath,[alias]);
    expect(preview).toMatchObject({mode:'preview-only',authorizationApplied:false,
      caller:'key:model-issuer',addedAliases:[alias],preservedAliases:['openai/existing-model']});
    expect(()=>loadReviewedLocalModelRelay(setup.configPath,preview.reviewDigest)).toThrow('gateway.authorized.json is missing');
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,['openai/another-model'])).toThrow('discovery-only');
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,['gemini/sk-fixture'])).toThrow('Never enter a credential');
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,['gemini/different-model'],preview.reviewDigest))
      .toThrow('does not match');
    const changed=JSON.parse(original);
    // Another valid installer-shaped source must trigger a new review even
    // when the requested provider and model are unchanged.
    changed.modelHub.openai.models=['other-existing-model'];
    writeFileSync(setup.configPath,JSON.stringify(changed,null,2)+'\n');
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,[alias],preview.reviewDigest)).toThrow('does not match');
    writeFileSync(setup.configPath,original.replace('"port": 4000','"port": 4001'));
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,[alias],preview.reviewDigest)).toThrow('does not match');
    expect(reviewLocalModelRelayAuthorization(setup.configPath,[alias])).toMatchObject({loopbackPort:4001});
    writeFileSync(setup.configPath,original.replace('"port": 4000','"port": 1023'));
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,[alias])).toThrow('unmodified private gateway.json');
    writeFileSync(setup.configPath,original.replace('"host": "127.0.0.1"','"host": "0.0.0.0"'));
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,[alias])).toThrow('unmodified private gateway.json');
    writeFileSync(setup.configPath,original);
    chmodSync(setup.configPath,0o644);
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,[alias])).toThrow('unmodified private gateway.json');
    chmodSync(setup.configPath,0o600);
    symlinkSync(dir,join(parent,'untrusted-directory'));
    expect(()=>reviewLocalModelRelayAuthorization(join(parent,'untrusted-directory','gateway.json'),[alias]))
      .toThrow('unmodified private gateway.json');
    expect(readdirSync(dir).sort()).toEqual(before);
    writeFileSync(preview.candidatePath,'existing candidate',{mode:0o600});
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,[alias],preview.reviewDigest)).toThrow('not overwritten');
    expect(readFileSync(preview.candidatePath,'utf8')).toBe('existing candidate');
    rmSync(preview.candidatePath);
    expect(readdirSync(dir).sort()).toEqual(before);
    const candidate=reviewLocalModelRelayAuthorization(setup.configPath,[alias],preview.reviewDigest);
    expect(candidate).toMatchObject({mode:'candidate-created',authorizationApplied:false,
      candidateSha256:preview.candidateSha256,reviewDigest:preview.reviewDigest});
    expect(readdirSync(dir).sort()).toEqual([...before,'gateway.authorized.json'].sort());
    const out=await loadConfig(candidate.candidatePath), from=await loadConfig(setup.configPath);
    expect(out.modelHub).toEqual({...from.modelHub,gemini:{credentialSource:'managed-encrypted',
      models:[alias.split('/')[1]!],clientIds:['key:model-issuer']}});
    expect(out.auth).toEqual(from.auth);
    expect(readFileSync(setup.configPath,'utf8')).toBe(original);
    expect(loadReviewedLocalModelRelay(setup.configPath,preview.reviewDigest).modelHub).toEqual(out.modelHub);
    // Keep permission checks, changes and bytes on the same owned fixture
    // descriptor instead of checking a path and reopening it for writes.
    const fd=openSync(candidate.candidatePath,constants.O_RDWR|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const st=fstatSync(fd);
      expect(st.isFile()).toBe(true);
      expect(st.uid).toBe(process.getuid!());
      expect(st.mode&0o777).toBe(0o600);
      expect(st.nlink).toBe(1);
      const originalCandidate=readFileSync(fd,'utf8');
      const rewrite=(text:string)=>{
        const bytes=Buffer.from(text,'utf8');
        ftruncateSync(fd,0);
        expect(writeSync(fd,bytes,0,bytes.length,0)).toBe(bytes.length);
      };
      fchmodSync(fd,0o644);
      expect(()=>loadReviewedLocalModelRelay(setup.configPath,preview.reviewDigest)).toThrow('gateway.authorized.json is missing, nonprivate');
      fchmodSync(fd,0o600);
      const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
      const altered=JSON.parse(originalCandidate);
      altered.modelHub.universalKeys.storeId=randomUUID();
      const wrongStore=JSON.stringify(altered,null,2)+'\n';
      rewrite(wrongStore);
      expect(()=>loadReviewedLocalModelRelay(setup.configPath,preview.reviewDigest)).toThrow('does not match');
      const foreignReviewDigest=sha(JSON.stringify(['sigilrail:local-relay-configuration-review:v1',sha(original),sha(wrongStore)]));
      expect(()=>loadReviewedLocalModelRelay(setup.configPath,foreignReviewDigest)).toThrow('does not match');
      rewrite(originalCandidate);
    } finally { closeSync(fd); }
    writeFileSync(setup.configPath,JSON.stringify(changed,null,2)+'\n');
    expect(()=>loadReviewedLocalModelRelay(setup.configPath,preview.reviewDigest)).toThrow('does not match');
    writeFileSync(setup.configPath,original);
    expect(loadReviewedLocalModelRelay(setup.configPath,preview.reviewDigest).modelHub).toEqual(out.modelHub);
  });
  it('keeps the existing primary digest and pins the second candidate to its own fixed slot',async()=>{
    const setup=await provisionLocalModelRelay(dir,['openai/existing-model'],undefined,['gemini','anthropic']);
    const primary=reviewLocalModelRelayAuthorization(setup.configPath,[alias]);
    const sameModels=reviewLocalModelRelayAuthorization(setup.configPath,[alias],undefined,'next');
    const next=reviewLocalModelRelayAuthorization(setup.configPath,[alias,'anthropic/late-model'],undefined,'next');
    expect(primary.reviewDigest).toBe(createHash('sha256').update(JSON.stringify([
      'sigilrail:local-relay-configuration-review:v1',primary.sourceSha256,primary.candidateSha256,
    ])).digest('hex'));
    expect(sameModels.candidateSha256).toBe(primary.candidateSha256);
    expect(sameModels.reviewDigest).not.toBe(primary.reviewDigest);
    expect(next).toMatchObject({candidateSlot:'next',candidatePath:join(dir,'gateway.authorized.next.json'),
      authorizationApplied:false,addedAliases:[alias,'anthropic/late-model'],preservedAliases:['openai/existing-model']});
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,[alias],undefined,'undefined-slot')).toThrow('Use primary or next');
    reviewLocalModelRelayAuthorization(setup.configPath,[alias],primary.reviewDigest);
    const first=readFileSync(primary.candidatePath);
    expect(()=>loadReviewedLocalModelRelay(setup.configPath,sameModels.reviewDigest,'next'))
      .toThrow('gateway.authorized.next.json is missing');
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,[alias],primary.reviewDigest,'next'))
      .toThrow('review digest does not match');
    expect(readdirSync(dir)).not.toContain('gateway.authorized.next.json');
    reviewLocalModelRelayAuthorization(setup.configPath,next.addedAliases,next.reviewDigest,'next');
    const staged=readFileSync(next.candidatePath);
    expect(()=>reviewLocalModelRelayAuthorization(setup.configPath,next.addedAliases,next.reviewDigest,'next'))
      .toThrow('not overwritten');
    expect(readFileSync(primary.candidatePath)).toEqual(first);
    expect(readFileSync(next.candidatePath)).toEqual(staged);
    expect(()=>loadReviewedLocalModelRelay(setup.configPath,next.reviewDigest)).toThrow('review digest does not match');
    expect(()=>loadReviewedLocalModelRelay(setup.configPath,primary.reviewDigest,'next')).toThrow('review digest does not match');
    expect(loadReviewedLocalModelRelay(setup.configPath,primary.reviewDigest).modelHub?.anthropic?.models).toEqual([]);
    expect(loadReviewedLocalModelRelay(setup.configPath,next.reviewDigest,'next').modelHub?.anthropic?.models).toEqual(['late-model']);
  });

  it.each(['primary','next'] as const)('starts the real CLI from the %s slot and never reloads a different file into its scope',async(slot)=>{
    // Use fixed unprivileged ports outside the default Linux ephemeral range
    // for the two sequential real CLI launches; neither uses --port override.
    const port=slot==='next'?14648:14649;
    const setup=await provisionLocalModelRelay(dir,[],undefined,['gemini'],port);
    // In the next-slot case the legacy position is already occupied by a
    // different candidate, so successful startup must select the explicit slot.
    if(slot==='next'){
      const models=['gemini/earlier-model'];
      const first=reviewLocalModelRelayAuthorization(setup.configPath,models);
      reviewLocalModelRelayAuthorization(setup.configPath,models,first.reviewDigest);
    }
    const preview=reviewLocalModelRelayAuthorization(setup.configPath,[alias],undefined,slot);
    const candidate=reviewLocalModelRelayAuthorization(setup.configPath,[alias],preview.reviewDigest,slot);
    expect(preview).toMatchObject({loopbackPort:port});
    expect(loadReviewedLocalModelRelay(setup.configPath,preview.reviewDigest,slot).port).toBe(port);
    const flags=slot==='next'?['--candidate-slot','next']:[];
    const args=(digest:string)=>['--import','tsx',cli,'start','--config',setup.configPath,
      '--reviewed-model-relay',digest,...flags];
    const clean=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('MCP_GATEWAY_')));
    if(slot==='next'){
      const omitted=spawnSync(process.execPath,args(preview.reviewDigest).slice(0,-2),{encoding:'utf8',timeout:15_000,env:clean});
      expect(omitted.status).toBe(1);
      expect(omitted.stderr+omitted.stdout).toMatch(/review digest does not match/);
      expect(omitted.stderr+omitted.stdout).not.toContain('listening on');
      const noReview=spawnSync(process.execPath,['--import','tsx',cli,'start','--config',setup.configPath,
        '--candidate-slot','next','--port','0'],{encoding:'utf8',timeout:15_000,env:clean});
      expect(noReview.status).toBe(1);
      expect(noReview.stderr+noReview.stdout).toContain('--candidate-slot requires --reviewed-model-relay');
      expect(noReview.stderr+noReview.stdout).not.toContain('listening on');
    }
    const wrong=spawnSync(process.execPath,args('0'.repeat(64)),{encoding:'utf8',timeout:15_000,env:clean});
    expect(wrong.status).toBe(1);
    expect(wrong.stderr+wrong.stdout).toMatch(/review digest does not match/);
    expect(wrong.stderr+wrong.stdout).not.toContain('listening on');
    const override=spawnSync(process.execPath,args(preview.reviewDigest),{encoding:'utf8',timeout:15_000,
      env:{...clean,MCP_GATEWAY_HOST:'127.0.0.2'}});
    expect(override.status).toBe(1);
    expect(override.stderr+override.stdout).toMatch(/Unset the MCP_GATEWAY_\*/);
    expect(override.stderr+override.stdout).not.toContain('listening on');
    const child=spawn(process.execPath,args(preview.reviewDigest),{env:clean,stdio:['ignore','pipe','pipe']});
    const closed=once(child,'close');
    let transcript='';
    for(const stream of [child.stdout,child.stderr])
      stream.on('data',data=>{transcript=(transcript+data.toString()).slice(-8192);});
    try {
      const base=await vi.waitFor(()=>{
        const address=/listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(transcript)?.[1];
        if(!address) throw new Error('Reviewed CLI did not bind the IPv4 loopback listener');
        return address;
      },{timeout:15_000,interval:25});
      expect(base).toBe('http://127.0.0.1:'+port);
      const headers={authorization:'Bearer '+setup.issuerKey};
      const listed=async(token:string)=>{
        const response=await nativeFetch(base+'/v1/models',{headers:{authorization:'Bearer '+token},
          signal:AbortSignal.timeout(2000)});
        expect(response.status).toBe(200);
        return (await response.json()).data.map((row:{id:string})=>row.id);
      };
      expect(await listed(setup.issuerKey)).toEqual([alias]);
      const minted=await nativeFetch(base+'/api/v1/ai/keys',{method:'POST',
        headers:{...headers,'content-type':'application/json'},signal:AbortSignal.timeout(2000),
        body:JSON.stringify({models:[alias],rpm:6,concurrency:1,ttlSeconds:300})});
      expect(minted.status).toBe(201);
      const {apiKey}=await minted.json();
      expect(await listed(apiKey)).toEqual([alias]);
      const replacement=JSON.parse(readFileSync(candidate.candidatePath,'utf8'));
      replacement.modelHub.gemini.models=['not-reviewed'];
      writeFileSync(candidate.candidatePath,JSON.stringify(replacement,null,2)+'\n');
      expect(child.kill('SIGHUP')).toBe(true);
      await vi.waitFor(()=>expect(transcript.includes('reviewed local relay authorization is fixed until restart')).toBe(true));
      const reload=await nativeFetch(base+'/api/v1/admin/reload',{method:'POST',headers,signal:AbortSignal.timeout(2000)});
      expect(reload.status).toBe(403);
      expect(await listed(setup.issuerKey)).toEqual([alias]);
      expect(await listed(apiKey)).toEqual([alias]);
    } finally {
      child.kill('SIGTERM');
      const limit=setTimeout(()=>child.kill('SIGKILL'),3000).unref();
      try { await closed; } finally {clearTimeout(limit);}
    }
  },60_000);
  it.each([['gemini',false],['anthropic',false],['gemini',true],['anthropic',true]] as const)('relays bounded %s Responses dialogue (typed parts: %s) and OpenAI text with the same persisted scoped SI Key',async (provider,typed)=>{
    const providerSecret=root(), openaiSecret=root(), openaiAlias='openai/fixture-text', model='one-text-model';
    const nativeAlias=provider+'/'+model, withheld=provider+'/withheld-model', reply=provider+' fixture reply';
    const initialParts=[' First colour. ','保留顺序。'];
    const finalParts=['它的色值？',' 仅回答色值。'];
    const contents=[{role:'user',parts:(typed?initialParts:initialParts.slice(0,1)).map(text=>({text}))},
      {role:'model',parts:[{text:'Teal.'}]},{role:'user',parts:(typed?finalParts:finalParts.slice(0,1)).map(text=>({text}))}];
    const turns=[{role:'user',content:initialParts[0]},{role:'assistant',content:'Teal.'},{role:'user',content:finalParts[0]}];
    const input=typed ? [
      {role:'user',type:'message',content:initialParts.map(text=>({type:'input_text',text}))},turns[1],
      {role:'user',content:finalParts.map(text=>({type:'input_text',text}))},
    ] : turns;
    const messages=typed ? [
      {role:'user',content:initialParts.map(text=>({type:'text',text}))},turns[1],
      {role:'user',content:finalParts.map(text=>({type:'text',text}))},
    ] : turns;
    const seen:Array<{route:string;auth:string|undefined;google:string|string[]|undefined;anthropic:string|string[]|undefined;version:string|string[]|undefined;body:any}>=[];
    const fixture=createServer(async(req,res)=>{
      let raw='';for await(const chunk of req)raw+=chunk;
      const body=JSON.parse(raw); seen.push({route:req.url!,auth:req.headers.authorization,google:req.headers['x-goog-api-key'],
        anthropic:req.headers['x-api-key'],version:req.headers['anthropic-version'],body});
      res.setHeader('content-type','application/json');
      if(req.url==='/gemini'&&req.headers['x-goog-api-key']===providerSecret){
        if(body.systemInstruction?.parts[0]?.text==='Unknown local result')return req.socket.destroy();
        const reported=body.systemInstruction?.parts[0]?.text!=='No reported usage';
        return res.end(JSON.stringify({modelVersion:'fixture-revision',candidates:[{finishReason:'STOP',content:{role:'model',parts:[
          {thought:true,text:'hidden fixture thought'},{text:reply},
        ]}}],...(reported?{usageMetadata:{promptTokenCount:7,candidatesTokenCount:2,thoughtsTokenCount:1,
          cachedContentTokenCount:2,totalTokenCount:10}}:{})}));
      }
      if(req.url==='/anthropic'&&req.headers['x-api-key']===providerSecret&&req.headers['anthropic-version']==='2023-06-01'){
        if(body.system==='Unknown local result')return req.socket.destroy();
        const reported=body.system!=='No reported usage';
        return res.end(JSON.stringify({type:'message',role:'assistant',model:'fixture-revision',stop_reason:'end_turn',content:[
          {type:'thinking',thinking:'hidden fixture thought'},{type:'text',text:reply},
        ],...(reported?{usage:{input_tokens:4,cache_read_input_tokens:2,cache_creation_input_tokens:3,output_tokens:1}}:{})}));
      }
      if(req.url==='/openai'&&req.headers.authorization==='Bearer '+openaiSecret){
        return res.end(JSON.stringify({object:'response',model:'fixture-text',status:'completed',output:[{type:'message',role:'assistant',
          content:[{type:'output_text',text:'OpenAI fixture reply'}]}],usage:{input_tokens:4,output_tokens:2,total_tokens:6}}));
      }
      res.writeHead(401).end();
    });
    await new Promise<void>(resolve=>fixture.listen(0,'127.0.0.1',resolve));
    try {
      vi.spyOn(globalThis,'fetch').mockImplementation((target,options)=>{
        const endpoint=String(target);
        const route=endpoint==='https://generativelanguage.googleapis.com/v1beta/models/one-text-model:generateContent'&&provider==='gemini'?'/gemini':
          endpoint==='https://api.anthropic.com/v1/messages'&&provider==='anthropic'?'/anthropic':
          endpoint==='https://api.openai.com/v1/responses'?'/openai':undefined;
        if(!route||options?.redirect!=='manual')throw Error('Unexpected provider destination');
        return nativeFetch('http://127.0.0.1:'+(fixture.address() as AddressInfo).port+route,options);
      });
      const setup=await provisionLocalModelRelay(dir,[nativeAlias,openaiAlias,withheld]);
      const config=await loadConfig(setup.configPath), usageFile=join(dir,'usage.sqlite');
      new TokenUsageLedger({enabled:true},usageFile).close();
      const runtime={...config,port:0,logLevel:'error' as const,tokenIntelligence:{enabled:true,sqlitePath:usageFile}};
      const start=async()=>{gateway=new Gateway(runtime);await gateway.start();return 'http://127.0.0.1:'+gateway.address()!.port;};
      let base=await start();
      const send=(path:string,key:string,method='GET',body?:unknown)=>nativeFetch(base+path,{method,headers:{authorization:'Bearer '+key,
        ...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
      const slots=await send('/api/v1/ai/credentials',setup.managerKey);
      expect(slots.status).toBe(200);
      for(const row of (await slots.json()).credentials){
        const value=row.provider===provider?providerSecret:openaiSecret;
        expect((await send('/api/v1/ai/credentials/'+row.provider,setup.managerKey,'PUT',{secret:value,expectedRevision:row.revision})).status).toBe(200);
      }
      const issued=await send('/api/v1/ai/keys',setup.issuerKey,'POST',{models:[nativeAlias,openaiAlias],ttlSeconds:240,rpm:6,concurrency:1,maxOutputTokens:64});
      expect(issued.status).toBe(201);
      const grant=await issued.json(), apiKey=grant.apiKey;
      expect((await(await send('/v1/models',apiKey)).json()).data.map((row:{id:string})=>row.id).sort()).toEqual([nativeAlias,openaiAlias].sort());
      const response=(body:unknown)=>send('/v1/responses',apiKey,'POST',body);
      expect((await response({model:withheld,input,instructions:'Reply briefly.',max_output_tokens:32})).status).toBe(404);
      const overLimit=await response({model:nativeAlias,input,instructions:'Reply briefly.',max_output_tokens:65});
      expect(overLimit.status).toBe(400);
      expect(await overLimit.json()).toMatchObject({error:{code:'model_output_limit_exceeds_policy'}});
      expect(seen).toHaveLength(0);
      const first=await response({model:nativeAlias,input,instructions:'Reply briefly.',store:false,max_output_tokens:32});
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({object:'response',model:nativeAlias,status:'completed',max_output_tokens:32,output:[{content:[{text:reply}]}],
        usage:{input_tokens:provider==='gemini'?7:9,output_tokens:provider==='gemini'?3:1,total_tokens:10,
          input_tokens_details:{cached_tokens:2},output_tokens_details:{reasoning_tokens:provider==='gemini'?1:null}}});
      const noUsage=await response({model:nativeAlias,input:[{role:'system',content:'No reported usage'},...input]});
      expect(noUsage.status).toBe(200);expect(await noUsage.json()).toMatchObject({model:nativeAlias,usage:null});
      const primary=await response({model:openaiAlias,input:'One colour.',max_output_tokens:16});
      expect(primary.status).toBe(200);expect(await primary.json()).toMatchObject({model:openaiAlias,max_output_tokens:16,output:[{content:[{text:'OpenAI fixture reply'}]}]});
      const unknown=await response({model:nativeAlias,input,instructions:'Unknown local result'});
      expect(unknown.status).toBe(502);expect(unknown.headers.get('x-should-retry')).toBe('false');
      expect(await unknown.json()).toMatchObject({error:{code:'provider_outcome_unknown'}});
      const completeChat=async(system:string,model=nativeAlias,limit=32)=>send('/v1/chat/completions',apiKey,'POST',{
        model,messages:[{role:'system',content:system},...messages],max_tokens:limit,
      });
      if(typed){
        expect((await completeChat('Unavailable scope',withheld)).status).toBe(404);
        expect((await completeChat('Limit refusal',nativeAlias,65)).status).toBe(400);
        expect(seen).toHaveLength(4);
        const accepted=await completeChat('Reply through Chat.');
        expect(accepted.status).toBe(200);
        expect(await accepted.json()).toMatchObject({object:'chat.completion',model:nativeAlias,usage:{total_tokens:10},
          choices:[{message:{content:reply}}]});
      }
      const native=(system:string,maxOutputTokens=64)=>provider==='gemini'?({route:'/gemini',auth:undefined,google:providerSecret,anthropic:undefined,version:undefined,
        body:{contents,systemInstruction:{parts:[{text:system}]},generationConfig:{maxOutputTokens,candidateCount:1}}}):
        ({route:'/anthropic',auth:undefined,google:undefined,anthropic:providerSecret,version:'2023-06-01',
          body:{model,max_tokens:maxOutputTokens,messages,system}});
      expect(seen).toEqual([native('Reply briefly.',32),native('No reported usage'),
        {route:'/openai',auth:'Bearer '+openaiSecret,google:undefined,anthropic:undefined,version:undefined,
          body:{model:'fixture-text',input:'One colour.',max_output_tokens:16,store:false}},native('Unknown local result'),
        ...(typed?[native('Reply through Chat.',32)]:[])]);
      expect((await send('/api/v1/ai/keys/'+grant.key.id,setup.issuerKey,'DELETE')).status).toBe(204);
      await gateway!.stop();gateway=undefined;base=await start();
      expect((await response({model:nativeAlias,input,instructions:'Reply briefly.',max_output_tokens:32})).status).toBe(401);
      if(typed)expect((await completeChat('Revoked Chat')).status).toBe(401);
      const count=typed?5:4;
      expect(seen).toHaveLength(count);
      const usage=await send('/api/v1/token-usage',setup.issuerKey);
      expect(usage.status).toBe(200);const {events}=await usage.json();
      expect(events).toHaveLength(count);expect(new Set(events.map((event:{attemptId:string})=>event.attemptId)).size).toBe(count);
      expect(events.every((event:any)=>event.siKeyId===grant.key.id&&event.invocationSurface==='si-key'&&event.cost===null)).toBe(true);
      const nativeEvents=events.filter((event:any)=>event.provider===provider);
      expect(nativeEvents).toHaveLength(typed?4:3);
      expect(nativeEvents.filter((event:any)=>event.totalTokens===10&&event.status==='success')).toHaveLength(typed?2:1);
      expect(nativeEvents.filter((event:any)=>event.totalTokens===null)).toHaveLength(2);
      expect(nativeEvents.filter((event:any)=>event.status==='unknown')).toHaveLength(1);
      for(const privateText of [providerSecret,openaiSecret,apiKey,...(typed?[...initialParts,...finalParts]:[initialParts[0],finalParts[0]]),'Teal.','Reply briefly.', 'hidden fixture thought'])
        expect(JSON.stringify(events)).not.toContain(privateText);
    } finally {fixture.closeAllConnections();if(fixture.listening)await new Promise<void>(resolve=>fixture.close(()=>resolve()));}
  },30_000);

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
      async function start(reviewDigest?:string){
        const config=reviewDigest ? loadReviewedLocalModelRelay(setup.configPath,reviewDigest,'next') : await loadConfig(setup.configPath);
        gateway=new Gateway({...config,port:0,logLevel:'error'},reviewDigest?{pinConfigUntilRestart:true}:{});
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
      const before=readFileSync(setup.configPath,'utf8');
      const privateFiles=['provider-vault.sqlite','si-keys.sqlite'].map(file=>join(dir,file));
      const oldDatabases=privateFiles.map(file=>readFileSync(file));
      const prior=reviewLocalModelRelayAuthorization(setup.configPath,['gemini/another-listed-model']);
      reviewLocalModelRelayAuthorization(setup.configPath,prior.addedAliases,prior.reviewDigest);
      const oldCandidate=readFileSync(prior.candidatePath);
      const runReview=(options:string[]=[])=>JSON.parse(execFileSync(process.execPath,
        reviewArgs(setup.configPath,'--candidate-slot','next',...options),
        {encoding:'utf8',timeout:15_000,env:Object.fromEntries(Object.entries(process.env)
          .filter(([name])=>name!==relayRootNames.vault&&name!==relayRootNames.issuance))}));
      const preview=runReview();
      expect(preview).toMatchObject({mode:'preview-only',candidateSlot:'next',authorizationApplied:false,addedAliases:[alias]});
      if(hasReviewTerminal) {
        const terminal=await reviewInTerminal(setup.configPath,'STAGE\n',output=>{
          expect(output).toContain(preview.reviewDigest);
          expect(output).toContain(alias);
          expect(readdirSync(dir)).not.toContain('gateway.authorized.next.json');
        },['--candidate-slot','next']);
        expect(terminal.code).toBe(0);
        expect(terminal.output).toContain('"mode": "candidate-created"');
        expect(terminal.output).toContain('"authorizationApplied": false');
        expect(terminal.output).toContain(preview.reviewDigest);
      } else {
        const candidate=runReview(['--write-candidate',preview.reviewDigest]);
        expect(candidate).toMatchObject({mode:'candidate-created',authorizationApplied:false,reviewDigest:preview.reviewDigest});
      }
      expect(readFileSync(setup.configPath,'utf8')).toBe(before);
      expect(privateFiles.every((file,i)=>readFileSync(file).equals(oldDatabases[i]!))).toBe(true);
      expect(readFileSync(prior.candidatePath)).toEqual(oldCandidate);
      expect(seen).toEqual(['GET /v1beta/models']);
      // The old configuration still denies access after both CLI commands.
      await start();
      expect((await provision(alias)).status).toBe(403);
      await gateway!.stop();gateway=undefined;
      // Explicitly starting the verified snapshot is the deployment action.
      await start(preview.reviewDigest);
      await expect(gateway!.reload(await loadConfig(setup.configPath))).rejects.toThrow('fixed until restart');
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
      expect(readFileSync(preview.candidatePath,'utf8')).not.toContain(secret);
    } finally {
      fixture.closeAllConnections();
      await new Promise<void>(resolve=>fixture.close(()=>resolve()));
    }
  },30_000);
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
