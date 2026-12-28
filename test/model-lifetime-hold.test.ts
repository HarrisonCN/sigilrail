import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { QUOTED_OPENAI_TEXT_MODEL } from '../src/costs/model-attempt-quote.js';
import { ModelBudgetStore } from '../src/costs/model-budget.js';
import { initializeModelHubLifetimeHold, lifetimeStoreOptions } from '../src/costs/model-lifetime-hold.js';
import { Gateway } from '../src/gateway/index.js';
import { openAiResponsesEndpoint } from '../src/providers/openai-text.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';
import type { GatewayConfig } from '../src/utils/types.js';

const local = globalThis.fetch;
const owner = 'lifetime-hold-owner-fixture';
const observer = randomBytes(32).toString('base64url');
const target = QUOTED_OPENAI_TEXT_MODEL;
const alias = 'openai/'+target;
const vaultEnv = 'SIGILRAIL_PROVIDER_LIFETIME_FIXTURE';
const keyEnv = 'SIGILRAIL_UNIVERSAL_KEYS_LIFETIME_FIXTURE';
const budgetEnv = 'SIGILRAIL_MODEL_BUDGET_LIFETIME_FIXTURE';
const oneQuote = '0.500160000'; // fixture tariff and 32 maximum output tokens
const oneTokenUpper = 400_032;
const legacyTokenUpper = 528_000;
const validKey = () => randomBytes(32).toString('base64url');

describe.skipIf(process.platform === 'win32')('opt-in deployment lifetime holds at the real SI Key dispatch boundary',()=>{
  let dir:string;
  let config:GatewayConfig;
  let gw:Gateway | undefined;
  let base:string;
  let fixture:Server | undefined;
  let upstreams:number;
  let onProvider:(() => void) | undefined;
  let releaseProvider:(() => void) | undefined;
  const budget = () => config.modelHub!.openaiTextAttemptQuote!.lifetimeReservation!;

  async function prepare(override:{end?:number;cap?:string;tokens?:number;minute?:number;initialize?:boolean;restartHold?:boolean;observer?:boolean}={}) {
    const now = Date.now();
    dir = mkdtempSync(join(realpathSync(tmpdir()),'si-lifetime-hold-'));
    const settings = validateConfig({
      version:13,host:'127.0.0.1',servers:[],logLevel:'error',
      auth:{strategy:'api-key',apiKeys:[{name:'owner',key:owner},{name:'budget-operator',key:observer}]},
      modelHub:{
        openaiCompatibleCatalog:true,openaiCompatibleInference:true,
        openai:{apiKeyEnv:vaultEnv,models:[target],clientIds:['key:owner'],maxOutputTokens:32},
        universalKeys:{file:join(dir,'keys.db'),storeId:randomUUID(),integrityKeyEnv:keyEnv,issuerClientIds:['key:owner'],
          ...(override.restartHold?{restartRpmSafetyHold:true}:{})},
        openaiTextAttemptQuote:{
          validFrom:now-30_000,expiresAt:now+(override.end??60_000),version:'lifetime-fixture-v1',maximumUsd:oneQuote,
          ratesUsdPerMillion:{input:'1',cachedInput:'0.1',cacheWriteInput:'1.25',output:'4',reasoningOutput:'5'},
          lifetimeReservation:{file:join(dir,'budget.db'),storeId:randomUUID(),integrityKeyEnv:budgetEnv,maximumUsd:override.cap??oneQuote,
            ...(override.tokens===undefined ? {} : {maximumReservedTokens:override.tokens}),
            ...(override.minute===undefined ? {} : {maximumReservedTokensPerMinute:override.minute}),
            ...(override.observer ? {observerClientIds:['key:budget-operator']} : {})},
        },
      },
    });
    config = {...settings,port:0};
    vi.stubEnv(keyEnv,validKey()); vi.stubEnv(budgetEnv,validKey()); vi.stubEnv(vaultEnv,'lifetime-provider-local-fixture');
    UniversalModelKeys.open(config.modelHub!.universalKeys!,true).clear();
    if (override.initialize!==false) initializeModelHubLifetimeHold(budget());
    upstreams=0; onProvider=undefined; releaseProvider=undefined;
    fixture=createServer((req,res)=>{
      upstreams++;
      req.resume();
      req.once('end',()=>{
        if (onProvider) {
          releaseProvider=()=>res.destroy();
          onProvider();
        } else {
          res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
            object:'response',model:target,status:'completed',output:[{type:'message',role:'assistant',
              content:[{type:'output_text',text:'controlled response'}]}],
            usage:{input_tokens:4,output_tokens:2,total_tokens:6},
          }));
        }
      });
    });
    await new Promise<void>(resolve=>fixture!.listen(0,'127.0.0.1',resolve));
    const endpoint = 'http://127.0.0.1:' + (fixture.address() as AddressInfo).port;
    vi.spyOn(globalThis,'fetch').mockImplementation((destination,options)=>{
      if (String(destination)!==openAiResponsesEndpoint) throw Error('Unexpected provider destination');
      return local(endpoint,options);
    });
  }
  async function start() {
    gw = new Gateway(config);
    await gw.start();
    base='http://127.0.0.1:'+gw.address()!.port;
  }
  async function stop() {
    if(gw?.address()) await gw.stop();
    gw=undefined;
  }
  const call = (path:string, credential:string, body:unknown) => local(base+path,{
    method:'POST',headers:{authorization:'Bearer '+credential,'content-type':'application/json'},
    body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(10_000),
  });
  const invoke = (key:string) => call('/v1/responses',key,{model:alias,input:'fixture only'});
  async function mint() {
    const res = await call('/api/v1/ai/keys',owner,{models:[alias],rpm:6,concurrency:2,ttlSeconds:300});
    expect(res.status).toBe(201);
    return (await res.json()).apiKey as string;
  }
  async function check(res:Response,status:number,code:string) {
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({error:{code}});
  }
  afterEach(async()=>{
    releaseProvider?.();
    await stop();
    if(fixture?.listening){
      fixture.closeAllConnections();
      await new Promise<void>(resolve=>fixture!.close(()=>resolve()));
    }
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    if(dir) rmSync(dir,{recursive:true,force:true});
  });

  const viewPath='/api/v1/ai/budget/lifetime';
  const inspectBudget=(credential:string, suffix='')=>local(base+viewPath+suffix,{
    headers:{authorization:'Bearer '+credential},redirect:'error',signal:AbortSignal.timeout(10_000),
  });
  const expectedView=(recordedHolds:number)=>({
    version:1,scope:'deployment-lifetime',basis:'conservative-local-reservations',currency:'USD',
    maximumUsd:oneQuote,reservedUsd:recordedHolds ? oneQuote : '0.000000000',
    remainingUsd:recordedHolds ? '0.000000000' : oneQuote,recordedHolds,
    lifetimeTokens:{maximum:oneTokenUpper,reservedUpperBound:recordedHolds ? oneTokenUpper : 0,
      remaining:recordedHolds ? 0 : oneTokenUpper},
    rollingMinuteTokens:null,
  });

  it('keeps the deployment view opt-in and separates it from caller and issuer permission',async()=>{
    await prepare(); await start();
    expect((await inspectBudget(observer)).status).toBe(404);
    expect(upstreams).toBe(0);
    await stop();
    const modelHub=config.modelHub!;
    const quote=modelHub.openaiTextAttemptQuote!;
    expect(()=>ModelHubSchema.parse({...modelHub,openaiTextAttemptQuote:{
      ...quote,lifetimeReservation:{...quote.lifetimeReservation,observerClientIds:['key:owner']},
    }})).toThrow(/Budget observers must be separate/);
  });

  it('reports the exact authenticated hold to the named observer without writes, even after unknown dispatch and restart',async()=>{
    await prepare({observer:true,tokens:oneTokenUpper}); await start();
    const issued=await mint();
    expect((await inspectBudget(owner)).status).toBe(403);
    expect((await inspectBudget(issued)).status).toBe(401);
    expect((await inspectBudget(observer,'?model=unneeded')).status).toBe(400);
    const originalFile=readFileSync(budget().file);
    const initial=await inspectBudget(observer);
    expect(initial.status).toBe(200);
    expect(initial.headers.get('cache-control')).toBe('no-store');
    expect(await initial.json()).toEqual(expectedView(0));
    expect(readFileSync(budget().file)).toEqual(originalFile);
    expect((await inspectBudget(observer)).status).toBe(429);
    expect(upstreams).toBe(0);

    const arrived=new Promise<void>(resolve=>{onProvider=resolve;});
    const waiting=invoke(issued);
    await arrived; releaseProvider!();
    await check(await waiting,502,'provider_outcome_unknown');
    expect(upstreams).toBe(1);
    await stop(); onProvider=undefined;
    await start();
    const heldFile=readFileSync(budget().file);
    const retained=await inspectBudget(observer);
    expect(retained.status).toBe(200);
    expect(await retained.json()).toEqual(expectedView(1));
    expect(readFileSync(budget().file)).toEqual(heldFile);
    await check(await invoke(await mint()),402,'model_lifetime_hold_exhausted');
    // The observation grant does not authorize creation of delegated keys.
    const rejected=await call('/api/v1/ai/keys',observer,{models:[alias],rpm:1,concurrency:1,ttlSeconds:60});
    expect(rejected.status).toBe(403);
    expect(upstreams).toBe(1);
  });

  it('does not convert typed user content or a stream into the quoted flat-input path or consume a hold',async()=>{
    await prepare();await start();
    const key=await mint();
    const typed = {model:alias,input:[{role:'user',content:[{type:'input_text',text:'fixture only'}]}]};
    await check(await call('/v1/responses',key,typed),403,'model_attempt_quote_scope');
    await check(await call('/v1/responses',key,{...typed,stream:true}),400,'unsupported_request');
    expect(upstreams).toBe(0);
    expect((await invoke(key)).status).toBe(200);
    await check(await invoke(key),402,'model_lifetime_hold_exhausted');
    expect(upstreams).toBe(1);
  });

  it('holds the full deployment amount and token upper bound for a smaller explicit output request',async()=>{
    await prepare({observer:true,tokens:oneTokenUpper,minute:oneTokenUpper});await start();
    const key=await mint();
    const request={model:alias,input:'fixture only',max_output_tokens:16};
    await check(await call('/v1/responses',key,{...request,max_output_tokens:33}),400,'model_output_limit_exceeds_policy');
    expect(upstreams).toBe(0);
    const first=await call('/v1/responses',key,request);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({max_output_tokens:16});
    expect(upstreams).toBe(1);
    const current=await inspectBudget(observer);
    expect(current.status).toBe(200);
    expect(await current.json()).toEqual({...expectedView(1),rollingMinuteTokens:{maximum:oneTokenUpper,
      reservedUpperBound:oneTokenUpper,remaining:0}});
    await stop();await start();
    await check(await call('/v1/responses',await mint(),request),402,'model_lifetime_hold_exhausted');
    expect(upstreams).toBe(1);
  });

  it.each([{tokens:oneTokenUpper-1,status:402,code:'model_lifetime_token_hold_exhausted'},
    {minute:oneTokenUpper-1,status:429,code:'model_token_minute_hold_exhausted'}])(
    'does not lower conservative token admission for a smaller request ($code)',async ({tokens,minute,status,code})=>{
      await prepare({cap:'4',...(tokens===undefined?{}:{tokens}),...(minute===undefined?{}:{minute})});await start();
      const key=await mint();
      await check(await call('/v1/responses',key,{model:alias,input:'fixture only',max_output_tokens:16}),status,code);
      expect(upstreams).toBe(0);
    });

  it('does not spend a strict lifetime hold while the SI Key restart window is closed',async()=>{
    let ticks=10_000;
    vi.spyOn(performance,'now').mockImplementation(()=>ticks);
    await prepare({end:120_000,restartHold:true});
    await start();
    const key=await mint();
    const waiting=await invoke(key);
    expect(waiting.headers.get('retry-after')).toBe('60');
    await check(waiting,429,'model_api_key_rpm_recovery');
    expect(upstreams).toBe(0);
    ticks+=60_000;
    expect((await invoke(key)).status).toBe(200);
    await check(await invoke(key),402,'model_lifetime_hold_exhausted');
    expect(upstreams).toBe(1);
  });

  it('reserves the only attempt before provider I/O; a concurrent call, restart and new key cannot spend it again',async()=>{
    await prepare(); await start();
    const key = await mint();
    const received = new Promise<void>(resolve=>{onProvider=resolve;});
    const pending = invoke(key);
    await received;
    await check(await invoke(key),402,'model_lifetime_hold_exhausted');
    expect(upstreams).toBe(1);
    releaseProvider!();
    const unresolved = await pending;
    await check(unresolved,502,'provider_outcome_unknown');
    const attempt = unresolved.headers.get('x-request-id')!;
    await stop(); onProvider=undefined;
    const ledger = ModelBudgetStore.open(lifetimeStoreOptions(budget()));
    try {
      expect(ledger.inspect(attempt,'hub-lifetime:'+budget().storeId)).toMatchObject({
        phase:'dispatched', actual:null, amountHeld:500_160_000n,
      });
      expect(ledger.settle(attempt,0n)).toBe('conflict');
      expect(ledger.inspect(attempt,'hub-lifetime:'+budget().storeId)?.amountHeld).toBe(500_160_000n);
    } finally { ledger.close(); }
    await start();
    await check(await invoke(key),402,'model_lifetime_hold_exhausted');
    await check(await invoke(await mint()),402,'model_lifetime_hold_exhausted');
    expect(upstreams).toBe(1);
  });

  it('atomically keeps the same upper bound after unknown outcome, restart and key replacement',async()=>{
    await prepare({cap:'4',tokens:oneTokenUpper}); await start();
    const key=await mint();
    const arrived=new Promise<void>(resolve=>{onProvider=resolve;});
    const pending=invoke(key);
    await arrived;
    await check(await invoke(key),402,'model_lifetime_token_hold_exhausted');
    expect(upstreams).toBe(1);
    releaseProvider!();
    const failed=await pending;
    await check(failed,502,'provider_outcome_unknown');
    await stop(); onProvider=undefined;
    const ledger=ModelBudgetStore.open(lifetimeStoreOptions(budget()));
    try {
      expect(ledger.inspect(failed.headers.get('x-request-id')!,'hub-lifetime:'+budget().storeId)).toMatchObject({
        actual:null, amountHeld:500_160_000n, reservedTokenUpper:oneTokenUpper,
      });
    } finally { ledger.close(); }
    await start();
    await check(await invoke(await mint()),402,'model_lifetime_token_hold_exhausted');
    expect(upstreams).toBe(1);
  });

  it('does not spend USD on token denial and retains a successful call at the full cap',async()=>{
    await prepare({tokens:oneTokenUpper-1}); await start();
    const key=await mint();
    await check(await invoke(key),402,'model_lifetime_token_hold_exhausted');
    expect(upstreams).toBe(0);
    await stop();
    budget().maximumReservedTokens=oneTokenUpper;
    await start();
    expect((await invoke(key)).status).toBe(200);
    expect(upstreams).toBe(1);
    // Money and tokens were committed together; no dependency on settled observation.
    const capped=new DatabaseSync(budget().file);
    try {
      const row=capped.prepare('SELECT body FROM model_budget').get()!;
      expect(JSON.parse(String(row.body)).rows).toEqual([
        expect.objectContaining({phase:'dispatched',maximum:'500160000',textTokensUpperV1:oneTokenUpper,actual:null}),
      ]);
    } finally { capped.close(); }
  });

  it('counts attempts written before opt-in at the v1 maximum, without changing old rows',async()=>{
    await prepare({cap:'4'}); await start();
    const key=await mint();
    expect((await invoke(key)).status).toBe(200);
    await stop();
    budget().maximumReservedTokens=legacyTokenUpper+oneTokenUpper-1;
    await start();
    await check(await invoke(key),402,'model_lifetime_token_hold_exhausted');
    expect(upstreams).toBe(1);
    await stop();
    budget().maximumReservedTokens=legacyTokenUpper+oneTokenUpper;
    await start();
    expect((await invoke(key)).status).toBe(200);
    await check(await invoke(key),402,'model_lifetime_token_hold_exhausted');
    expect(upstreams).toBe(2);
  });

  it.each([0,1.5,1_000_000_001])('rejects invalid provisioned maximumReservedTokens (%s)',async tokens=>{
    await expect(prepare({tokens})).rejects.toThrow(/maximumReservedTokens/);
  });

  it('refuses a busy or unavailable store before provider I/O and does not refund a completed attempt',async()=>{
    await prepare({tokens:2*oneTokenUpper,observer:true}); await start();
    const key=await mint();
    const externallyBusy=new DatabaseSync(budget().file);
    try {
      externallyBusy.exec('BEGIN IMMEDIATE');
      await check(await invoke(key),503,'model_lifetime_hold_unavailable');
      const summary=await inspectBudget(observer);
      expect(summary.status).toBe(503);
      expect(await summary.json()).toEqual({error:'model-budget-view-unavailable'});
      expect(upstreams).toBe(0);
    } finally { externallyBusy.close(); }
    const saved=budget().file+'.kept';
    renameSync(budget().file,saved);
    try {
      await check(await invoke(key),503,'model_lifetime_hold_unavailable');
      expect(upstreams).toBe(0);
    } finally { renameSync(saved,budget().file); }
    expect((await invoke(key)).status).toBe(200);
    await check(await invoke(key),402,'model_lifetime_hold_exhausted');
    expect(upstreams).toBe(1);
  });

  it.each([
    {end:-1,cap:oneQuote,status:503,code:'model_attempt_quote_unavailable'},
    {end:60_000,cap:'0.500159999',status:402,code:'model_lifetime_hold_exhausted'},
  ])('does not contact upstream when the quote or cumulative allowance fails ($code)',async ({end,cap,status,code})=>{
    await prepare({end,cap,tokens:2*oneTokenUpper}); await start();
    await check(await invoke(await mint()),status,code);
    expect(upstreams).toBe(0);
  });

  it('enforces a rolling Token upper with an exclusive writer, conservative restart and no lifetime refund',async()=>{
    const wall=Date.now.bind(Date);
    let wallOffset=0;
    vi.spyOn(Date,'now').mockImplementation(()=>wall()+wallOffset);
    await prepare({end:240_000,cap:'1.000320000',minute:oneTokenUpper,observer:true}); await start();
    const key=await mint();
    const monotonic=performance.now.bind(performance);
    let elapsed=0;
    vi.spyOn(performance,'now').mockImplementation(()=>monotonic()+elapsed);
    const child=spawnSync(process.execPath,['--input-type=module','-e',[
      "import { DatabaseSync } from 'node:sqlite';",
      "const db=new DatabaseSync(process.argv[1]);",
      "try { db.exec('PRAGMA busy_timeout=100; BEGIN IMMEDIATE'); process.exitCode=2; }",
      "catch (err) { if (!/database is locked/.test(err.message)) throw err; }",
      "finally { db.close(); }",
    ].join(' '),budget().file],{encoding:'utf8',timeout:8_000});
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    const arrived=new Promise<void>(resolve=>{onProvider=resolve;});
    const pending=invoke(key);
    await arrived;
    await check(await invoke(key),429,'model_token_minute_hold_exhausted');
    expect(upstreams).toBe(1);
    releaseProvider!();
    await check(await pending,502,'provider_outcome_unknown');
    await stop(); onProvider=undefined;
    expect(()=>ModelBudgetStore.open({...lifetimeStoreOptions(budget()),maximumReservedTokensPerMinute:undefined}))
      .toThrow('Model Budget store unavailable');
    await start();
    const newKey=await mint();
    const verifySnapshot=async (occupied:number,reservedUsd:string)=>{
      const before=readFileSync(budget().file);
      const summary=await inspectBudget(observer);
      expect(summary.status).toBe(200);
      expect(await summary.json()).toMatchObject({reservedUsd,lifetimeTokens:null,
        rollingMinuteTokens:{maximum:oneTokenUpper,reservedUpperBound:occupied,remaining:oneTokenUpper-occupied}});
      expect(readFileSync(budget().file)).toEqual(before);
    };
    await check(await invoke(newKey),429,'model_token_minute_hold_exhausted');
    await verifySnapshot(oneTokenUpper,oneQuote); // prior writer's unknown hold
    wallOffset=65_000;
    elapsed+=1100; // the observer's own read throttle
    await check(await invoke(newKey),429,'model_token_minute_hold_exhausted');
    await verifySnapshot(oneTokenUpper,oneQuote);
    expect(upstreams).toBe(1);
    elapsed+=60_100;
    await verifySnapshot(0,oneQuote);
    expect((await invoke(newKey)).status).toBe(200);
    expect(upstreams).toBe(2);
    elapsed+=60_100;
    await verifySnapshot(oneTokenUpper,'1.000320000'); // the dispatch lease still covers the hold
    // Expiring a rate-window hold must not refund even a cent of lifetime quote.
    elapsed+=5_100;
    await check(await invoke(newKey),402,'model_lifetime_hold_exhausted');
    await verifySnapshot(0,'1.000320000');
    expect(upstreams).toBe(2);
  });

  it('does not re-admit on a forward wall-clock change in the original writer',async()=>{
    const wall=Date.now.bind(Date);
    let wallOffset=0;
    vi.spyOn(Date,'now').mockImplementation(()=>wall()+wallOffset);
    await prepare({end:240_000,cap:'4',minute:oneTokenUpper}); await start();
    const key=await mint();
    expect((await invoke(key)).status).toBe(200);
    const monotonic=performance.now.bind(performance);
    wallOffset=65_000;
    await check(await invoke(key),429,'model_token_minute_hold_exhausted');
    let elapsed=60_100;
    vi.spyOn(performance,'now').mockImplementation(()=>monotonic()+elapsed);
    await check(await invoke(key),429,'model_token_minute_hold_exhausted');
    elapsed=65_100;
    expect((await invoke(key)).status).toBe(200);
    await check(await invoke(key),429,'model_token_minute_hold_exhausted');
    expect(upstreams).toBe(2);
  });

  it('refuses startup with a missing store, shared root or existing separate-purpose database',async()=>{
    await prepare({initialize:false});
    await expect(start()).rejects.toThrow(/^Model Budget store unavailable$/);
    expect(existsSync(budget().file)).toBe(false);
    expect(gw?.address()).toBeFalsy();
    vi.stubEnv(budgetEnv,process.env[keyEnv]!);
    await expect(start()).rejects.toThrow('distinct private integrity key');
    expect(gw?.address()).toBeFalsy();
    vi.stubEnv(budgetEnv,validKey());
    const {purpose,...old} = lifetimeStoreOptions(budget());
    ModelBudgetStore.open(old,true).close();
    await expect(start()).rejects.toThrow('Model Budget store unavailable');
    expect(gw?.address()).toBeFalsy();
    expect(upstreams).toBe(0);
  });

  it('explicit initialization never overwrites an existing file',async()=>{
    await prepare({initialize:false});
    writeFileSync(budget().file,'do not replace',{mode:0o600,flag:'wx'});
    expect(()=>initializeModelHubLifetimeHold(budget())).toThrow();
    expect(upstreams).toBe(0);
  });
});
