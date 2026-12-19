import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';

const local=globalThis.fetch;
const owner='fixture-si-key-rpm-owner';
const env='SIGILRAIL_PROVIDER_RPM_RESTART_FIXTURE';
const secret='fixture-provider-rpm-only';
const keyEnv='SIGILRAIL_UNIVERSAL_KEYS_RPM_RESTART_FIXTURE';
const alias='openai/rpm-model';
const payload={model:alias,input:'one controlled request'};
let gateway:Gateway|undefined, server:Server|undefined, dir:string|undefined, base:string;
let keyFile:string;
let calls=0;
let config:ReturnType<typeof ModelHubSchema.parse>;
afterEach(async()=>{
  server?.closeAllConnections();
  await gateway?.stop();gateway=undefined;
  if(server?.listening)await new Promise<void>(resolve=>server!.close(()=>resolve()));
  if(dir)rmSync(dir,{recursive:true,force:true});
  calls=0;server=undefined;dir=undefined;
  vi.restoreAllMocks();vi.unstubAllEnvs();
});
async function fixture(){
  dir=mkdtempSync(join(realpathSync(tmpdir()),'si-rpm-restart-'));
  keyFile=join(dir,'keys.sqlite');
  vi.stubEnv(keyEnv,randomBytes(32).toString('base64url'));
  vi.stubEnv(env,secret);
  config=ModelHubSchema.parse({openaiCompatibleCatalog:true,openaiCompatibleInference:true,
    openai:{models:['rpm-model','other'],clientIds:['key:owner'],apiKeyEnv:env},
    universalKeys:{file:keyFile,storeId:randomUUID(),integrityKeyEnv:keyEnv,issuerClientIds:['key:owner']}});
  UniversalModelKeys.open(config.universalKeys!,true).clear();
  server=createServer((req,res)=>{
    expect(req.headers.authorization).toBe('Bearer '+secret);
    calls++;
    req.resume();
    req.once('end',()=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
      model:'rpm-model',object:'response',status:'completed',output:[{type:'message',role:'assistant',
        content:[{type:'output_text',text:'fixture answer'}]}],
    })));
  });
  await new Promise<void>(resolve=>server!.listen(0,'127.0.0.1',resolve));
  const upstream='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  vi.spyOn(globalThis,'fetch').mockImplementation((destination,opts)=>{
    expect(destination).toBe('https://api.openai.com/v1/responses');
    expect(opts?.redirect).toBe('manual');
    return local(upstream,opts);
  });
}
async function start(protect=false){
  gateway=new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],
    auth:{strategy:'api-key',apiKeys:[{name:'owner',key:owner}]},
    tokenIntelligence:{enabled:true},
    modelHub:{...config,universalKeys:{...config.universalKeys!,...(protect?{restartRpmSafetyHold:true as const}:{})}}});
  await gateway.start();base='http://127.0.0.1:'+gateway.address()!.port;
}
const post=(path:string,key:string,body?:unknown)=>local(base+path,{method:'POST',
  headers:{authorization:'Bearer '+key,...(body===undefined?{}:{'content-type':'application/json'})},
  ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(10_000)});
async function mint(){
  const r=await post('/api/v1/ai/keys',owner,{models:[alias],rpm:1,concurrency:1,ttlSeconds:240});
  expect(r.status).toBe(201);
  return r.json() as Promise<{key:{id:string};apiKey:string}>;
}
async function rotate(id:string){
  const r=await post('/api/v1/ai/keys/'+id+'/rotate',owner);
  expect(r.status).toBe(201);
  return r.json() as Promise<{key:{id:string};apiKey:string}>;
}
async function recovery(r:Response,retry:string){
  expect(r.status).toBe(429);
  expect(r.headers.get('retry-after')).toBe(retry);
  expect(r.headers.get('x-should-retry')).toBe('false');
  expect(await r.json()).toMatchObject({error:{code:'model_api_key_rpm_recovery'}});
}

describe.skipIf(process.platform==='win32')('SI Key startup RPM safety against the real dispatch boundary',()=>{
  it('does not refill via restart, rotation, or a wall-clock advance; supported named Gateway keys retain behavior',async()=>{
    let mono=100_000;
    const wall=Date.now();
    vi.spyOn(performance,'now').mockImplementation(()=>mono);
    const date=vi.spyOn(Date,'now').mockReturnValue(wall);
    await fixture();await start(true);
    const provisioned=await mint();
    expect((await post('/v1/responses',provisioned.apiKey,{...payload,model:'openai/other'})).status).toBe(404);
    await recovery(await post('/v1/responses',provisioned.apiKey,payload),'60');
    expect(calls).toBe(0);
    expect((await post('/v1/responses',owner,payload)).status).toBe(200);
    expect(calls).toBe(1);

    mono+=59_999;
    date.mockReturnValue(wall+120_000);
    await recovery(await post('/v1/responses',provisioned.apiKey,payload),'1');
    mono++;
    expect((await post('/v1/responses',provisioned.apiKey,payload)).status).toBe(200);
    expect(calls).toBe(2);

    const moved=await rotate(provisioned.key.id);
    expect((await post('/v1/responses',provisioned.apiKey,payload)).status).toBe(401);
    const spent=await post('/v1/responses',moved.apiKey,payload);
    expect(spent.status).toBe(429);
    expect(await spent.json()).toMatchObject({error:'model-api-key-capacity'});
    await gateway!.stop();await start(true);
    const next=await rotate(moved.key.id);
    await recovery(await post('/v1/responses',next.apiKey,payload),'60');
    mono+=59_999;
    await recovery(await post('/v1/responses',next.apiKey,payload),'1');
    expect(calls).toBe(2);
    const replayPeriod=await local(base+'/api/v1/token-usage',{headers:{authorization:'Bearer '+owner}});
    expect(replayPeriod.status).toBe(200);
    expect(await replayPeriod.json()).toMatchObject({events:[]});
    mono++;
    expect((await post('/v1/responses',next.apiKey,payload)).status).toBe(200);
    expect(calls).toBe(3);
  });

  it.runIf(process.env.SIGILRAIL_SI_REAL_TIME_TEST==='1')('refuses real monotonic restart traffic until a full minute elapses',async()=>{
    await fixture();await start();
    const provisioned=await mint();
    expect((await post('/v1/responses',provisioned.apiKey,payload)).status).toBe(200);
    await gateway!.stop();
    await start(true);
    const ready=performance.now();
    const early=await post('/v1/responses',provisioned.apiKey,payload);
    expect(early.status).toBe(429);
    expect(Number(early.headers.get('retry-after'))).toBeGreaterThan(55);
    expect(calls).toBe(1);
    // Keep an actual active restart period, rather than considering wall-clock arithmetic proof.
    await sleep(60_100);
    expect(performance.now()-ready).toBeGreaterThanOrEqual(60_000);
    expect((await post('/v1/responses',provisioned.apiKey,payload)).status).toBe(200);
    expect(calls).toBe(2);
  },70_000);
});
