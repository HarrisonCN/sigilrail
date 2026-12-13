import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSqlite, type SqliteDatabase } from '../src/monitor/audit.js';
import { normalizeTokenUsage } from '../src/observability/token-normalize.js';
import { ModelBudgetStore, type ModelBudgetScope, type ReadTextBudgetPolicy, type TextBudgetObservation, type TextBudgetTerms } from '../src/costs/model-budget.js';
import { parseModelMoney, quoteTextPrice, textTokenBreakdown, type TextPrice } from '../src/costs/model-pricing.js';

// Test-only schedule and ceilings. No current live adapter is asserted to enforce these bounds.
const start = Date.parse('2026-12-10T12:00Z');
const target = { provider:'openai', model:'text-exact-model', currency:'USD' };
const price:TextPrice = {
  ...target, kind:'flat-text-token-v1', version:'fixture-1', source:{kind:'administrator'},
  validFrom:start, expiresAt:start+10_000,
  rates:{input:'1', cachedInput:'0.2', cacheWriteInput:'3', output:'5', reasoningOutput:'7'},
};
const ceiling = {inputTokens:1000, outputTokens:1000};
const terms:TextBudgetTerms = {provider:target.provider, model:target.model, price, ceiling};
const counts = normalizeTokenUsage('openai-responses', {usage:{
  input_tokens:700, output_tokens:500, total_tokens:1200,
  input_tokens_details:{cached_tokens:100,cache_write_tokens:200},
  output_tokens_details:{reasoning_tokens:250},
}});
const held = parseModelMoney('0.01');
const actual = parseModelMoney('0.00402');

describe('exact local text quote binding',()=>{
  it('matches the observed breakdown to the class detail required by each flat rate schedule',()=>{
    for (const flatInput of [false,true]) for (const flatOutput of [false,true]) {
      const rates={...price.rates};
      if (flatInput) rates.cachedInput=rates.cacheWriteInput=rates.input;
      if (flatOutput) rates.reasoningOutput=rates.output;
      const quote=quoteTextPrice({...price,rates},target,ceiling,start)!;
      for (const cached of [null,0,100,701]) for (const write of [null,0,200,650])
        for (const reasoning of [null,0,250,501]) {
          const observation={...counts,cachedInputTokens:cached,cacheReadTokens:cached,
            cacheWriteTokens:write,reasoningTokens:reasoning};
          const evidence=textTokenBreakdown(observation);
          const supported=evidence==='allClassesReported' || (flatInput && evidence==='missingInputDetail') ||
            (flatOutput && evidence==='missingOutputDetail') || (flatInput && flatOutput && evidence==='missingBothDetails');
          expect(quote.evaluateCounts(observation).kind).toBe(supported?'priced':'unknown');
        }
    }
  });

  it('uses a stable, value-based commitment and refuses unsupported price components',()=>{
    const quote=quoteTextPrice(price,target,ceiling,start)!;
    expect(quote.maximum).toBe(held);
    expect(quote.commitment).toMatch(/^[a-f0-9]{64}$/);
    const equivalent={...price,rates:{...price.rates,input:'1.000000000'}};
    expect(quoteTextPrice(equivalent,target,ceiling,start+1)?.commitment).toBe(quote.commitment);
    const extra={...price,rates:{...price.rates,perRequest:'1'}};
    expect(quoteTextPrice(extra,target,ceiling,start)).toBeNull();
    const tiered={...price,tiers:[]};
    expect(quoteTextPrice(tiered,target,ceiling,start)).toBeNull();
    expect(quoteTextPrice({...price,version:1 as unknown as string},target,ceiling,start)).toBeNull();
    expect(quoteTextPrice({...price,source:{kind:'official',url:'https://example.test/price'}},target,ceiling,start)?.commitment)
      .not.toBe(quote.commitment);
  });

  it('never counts cached or reasoning tokens twice and never silently drops a reported extra class',()=>{
    const quote=quoteTextPrice(price,target,ceiling,start)!;
    expect(quote.evaluateCounts(counts)).toEqual({kind:'priced',actual});
    for(const delta of [{totalTokens:1201},{totalTokens:null},{cacheReadTokens:99},{inputTokens:null},
      {cacheWriteTokens:null},{reasoningTokens:null}])
      expect(quote.evaluateCounts({...counts,...delta})).toEqual({kind:'unknown'});
    for(const delta of [{inputTokens:1001},{outputTokens:1001},{totalTokens:2001},{reasoningTokens:1001},
      {cachedInputTokens:1001},{cacheReadTokens:1001},{cacheWriteTokens:1001}])
      expect(quote.evaluateCounts({...counts,...delta})).toEqual({kind:'mismatch',reason:'ceiling-exceeded'});
  });
});

describe.skipIf(process.platform==='win32' || !loadSqlite())('price-bound SQLite reservation',()=>{
  const integrityKeyEnv='SIGILRAIL_TEST_TEXT_BUDGET_HMAC';
  const scopes:ModelBudgetScope[]=[{id:'tenant-a/client-a',limits:[{period:'day',mode:'hard',maximum:held}]}];
  let dir:string, now:number;
  const stores:ModelBudgetStore[]=[];
  beforeEach(()=>{
    now=start;
    dir=mkdtempSync(join(realpathSync(tmpdir()),'sigil-text-budget-'));
    chmodSync(dir,0o700);
    process.env[integrityKeyEnv]=randomBytes(32).toString('base64url');
  });
  afterEach(()=>{
    for(const store of stores.splice(0)) store.close();
    delete process.env[integrityKeyEnv];
    rmSync(dir,{recursive:true,force:true});
  });
  const active = (attemptId:string) => ({
    attemptId,actor:scopes[0].id,revision:'test-v1',observedAt:start,expiresAt:start+5000,
    terms:structuredClone(terms),scopes:structuredClone(scopes),
  });
  function open(initialize=false,read:ReadTextBudgetPolicy|null=active) {
    const store=ModelBudgetStore.open({file:join(dir,'budget.sqlite'),storeId:'test.instance',integrityKeyEnv,currency:'USD'},
      initialize,()=>now,read ?? undefined);
    stores.push(store);
    return store;
  }
  function evidence(attemptId:string):TextBudgetObservation {
    return {attemptId,provider:target.provider,actualModel:target.model,final:true,usage:counts};
  }
  function dispatch(store:ModelBudgetStore,id:string) {
    const reservation=store.reserveText(id,terms,scopes);
    if(reservation.kind!=='admitted') throw new Error('test setup');
    expect(store.settleText(id,terms,evidence(id))).toBe('conflict');
    expect(reservation.permit.markDispatch()).toBe(true);
    expect(reservation.permit.markDispatch()).toBe(false);
    expect(reservation.permit.cancelBeforeDispatch()).toBe(false);
  }

  it('refuses a new text hold without current policy; amount-only holds remain independent',()=>{
    const store=open(true,null),id=randomUUID();
    expect(store.reserveText(id,terms,scopes)).toEqual({kind:'denied',reason:'policy'});
    expect(store.inspect(id,scopes[0].id)).toBeUndefined();
    const amount=store.reserve(id,held,scopes);
    if(amount.kind!=='admitted') throw new Error('test setup');
    expect(amount.permit.markDispatch()).toBe(true);
    expect(store.settle(id,actual)).toBe('settled');
  });

  it('checks the server record against both the proposed quote and the complete funded scopes',()=>{
    const id=randomUUID();
    let policy=active(id);
    const store=open(true,()=>policy);
    for (const change of [
      {attemptId:randomUUID()}, {actor:'unfunded'}, {revision:''}, {observedAt:start+1}, {expiresAt:start},
      {expiresAt:start+30001}, {terms:{...terms,price:null}}, {scopes:[]},
      {scopes:[{id:scopes[0].id,limits:[{period:'day' as const,mode:'soft' as const,maximum:held}]}]},
      {terms:{...terms,ceiling:{inputTokens:993,outputTokens:1003}}}, // same maximum, different ceilings
    ]) {
      policy={...active(id),...change};
      expect(store.reserveText(id,terms,scopes)).toEqual({kind:'denied',reason:'policy'});
      expect(store.inspect(id,scopes[0].id)).toBeUndefined();
    }
    policy=active(id);
    dispatch(store,id);
  });

  it('checks the active actor, revision, full scope policy and tariff again inside the dispatch transaction',()=>{
    const funded=[...scopes,{id:'tenant-a/client-b',limits:[]}];
    let read:ReadTextBudgetPolicy;
    const current=(id:string)=>({...active(id),scopes:structuredClone(funded)});
    const store=open(true,id=>read(id));
    const changes:ReadTextBudgetPolicy[]=[
      ()=>null, ()=>{throw Error('test-only unavailable policy');},
      ()=>current(randomUUID()),
      id=>({...current(id),actor:funded[1].id}),
      id=>({...current(id),revision:'test-v2'}),
      id=>({...current(id),scopes}),
      id=>({...current(id),scopes:[...funded].reverse()}),
      id=>({...current(id),scopes:[{id:scopes[0].id,limits:[{period:'day',mode:'hard',maximum:held-1n}]},funded[1]]}),
      id=>({...current(id),observedAt:start-1}),
      id=>({...current(id),expiresAt:start}),
      id=>({...current(id),terms:{...terms,ceiling:null}}),
      id=>({...current(id),terms:{...terms,ceiling:{inputTokens:993,outputTokens:1003}}}),
      id=>({...current(id),terms:{...terms,model:'other',price:{...price,model:'other'}}}),
      id=>({...current(id),terms:{...terms,provider:'other',price:{...price,provider:'other'}}}),
      id=>({...current(id),terms:{...terms,price:{...price,currency:'EUR'}}}),
      id=>({...current(id),terms:{...terms,price:{...price,version:'fixture-2'}}}),
      id=>({...current(id),terms:{...terms,price:{...price,source:{kind:'official',url:'https://example.test/tariff'}}}}),
      id=>({...current(id),terms:{...terms,price:{...price,rates:{...price.rates,input:'2'}}}}),
    ];
    for(const changed of changes) {
      read=current;
      const id=randomUUID(),r=store.reserveText(id,terms,funded);
      if(r.kind!=='admitted') throw new Error('test setup');
      read=changed;
      expect(r.permit.markDispatch()).toBe(false);
      expect(store.inspect(id,scopes[0].id)).toMatchObject({phase:'reserved',amountHeld:held});
      read=current;
      expect(r.permit.markDispatch()).toBe(false);
      expect(r.permit.cancelBeforeDispatch()).toBe(true);
    }
  });

  it('accepts an equivalent fresh read under the SQLite write lock; a restarted reader cannot regain dispatch',()=>{
    const id=randomUUID(), seen:string[]=[];
    let other:SqliteDatabase;
    const store=open(true,requested=>{
      // Test-only lock witness: no production resolver may perform I/O.
      expect(()=>other.exec('BEGIN IMMEDIATE')).toThrow(/locked|busy/i);
      seen.push(requested);
      const policy=active(requested);
      policy.observedAt=now;
      if(seen.length===2) policy.terms.price!.rates.input='1.000000000';
      return policy;
    });
    const sqlite=loadSqlite()!;
    other=new sqlite.DatabaseSync(join(dir,'budget.sqlite'));
    try {
      other.exec('PRAGMA busy_timeout=0');
      const r=store.reserveText(id,terms,scopes);
      if(r.kind!=='admitted') throw new Error('test setup');
      now+=100;
      expect(r.permit.markDispatch()).toBe(true);
      expect(seen).toEqual([id,id]);
      expect(r.permit.cancelBeforeDispatch()).toBe(false);
    } finally {other.close();store.close();}
    const recovered=open(false,null);
    expect(recovered.reserveText(id,terms,scopes)).toEqual({kind:'duplicate'});
    expect(recovered.inspect(id,scopes[0].id)).toMatchObject({phase:'dispatched',amountHeld:held});
    expect(recovered.settleText(id,terms,{...evidence(id),final:false})).toBe('pending');
    expect(recovered.settleText(id,terms,evidence(id))).toBe('settled');
  });

  it('bounds local permit lifetime even with a stalled wall clock, and refuses clock rollback',()=>{
    const store=open(true);
    const tick=vi.spyOn(performance,'now').mockReturnValue(100);
    try {
      const first=store.reserveText(randomUUID(),terms,scopes);
      if(first.kind!=='admitted') throw new Error('test setup');
      tick.mockReturnValue(5100);
      expect(first.permit.markDispatch()).toBe(false);
      expect(first.permit.cancelBeforeDispatch()).toBe(true);
      const next=store.reserveText(randomUUID(),terms,scopes);
      if(next.kind!=='admitted') throw new Error('test setup');
      now--;
      expect(()=>next.permit.markDispatch()).toThrow('unavailable');
      now++;
      expect(next.permit.markDispatch()).toBe(false);
    } finally {tick.mockRestore();}
  });

  it('does not extend the original deadline, regress the clock, or release a failed reservation on restart',()=>{
    const id=randomUUID();
    let renewal=false;
    const store=open(true,attempt=> {
      if(renewal) now=start+5000; // the deadline passes during the lookup
      return {...active(attempt),observedAt:now,expiresAt:now+5000};
    });
    const r=store.reserveText(id,terms,scopes);
    if(r.kind!=='admitted') throw new Error('test setup');
    renewal=true;
    expect(r.permit.markDispatch()).toBe(false);
    store.close();
    const recovered=open();
    expect(recovered.inspect(id,scopes[0].id)).toMatchObject({phase:'reserved',amountHeld:held});
    expect(recovered.reserveText(id,terms,scopes)).toEqual({kind:'duplicate'});
    expect(recovered.settleText(id,terms,evidence(id))).toBe('conflict');
    now--;
    expect(()=>recovered.reserveText(randomUUID(),terms,scopes)).toThrow('unavailable');
  });

  it('opens pre-policy SQLite text rows for inspection and settlement only',()=>{
    // Recorded row bytes from reserveText at 22754ada. Synthetic test key; do not re-sign on read.
    process.env[integrityKeyEnv]=Buffer.alloc(32,0x4f).toString('base64url');
    const ids=[1,2,3].map(n=>'00000000-0000-4000-8000-00000000000'+n);
    const body=JSON.stringify({floor:start,rows:['reserved','dispatched','pending'].map((phase,i)=>({
      id:ids[i],at:start,scopes:['tenant-a/client-a'],maximum:'10000000',phase,actual:null,mismatch:null,
      textQuoteV1:'885898dbc4d5283808ffd513e3a8eef13f38f8341bebcb1d80b3ec0245a3febc',
    }))});
    const mac=Buffer.from('FBBCC44A759C39533C9CE69BB5B092A314F35844D5ED38EC76656C973120FFA4','hex');
    open(true,null).close();
    const sqlite=loadSqlite()!,db=new sqlite.DatabaseSync(join(dir,'budget.sqlite'));
    try {db.prepare('UPDATE model_budget SET body=?, mac=? WHERE id=1').run(body,mac);} finally {db.close();}
    const recovered=open(false,null);
    for(const id of ids) {
      expect(recovered.inspect(id,scopes[0].id)?.amountHeld).toBe(held);
      expect(recovered.reserveText(id,terms,scopes)).toEqual({kind:'duplicate'});
      expect(recovered.settle(id,0n)).toBe('conflict');
      expect(recovered.settleText(id,terms,evidence(id))).toBe(id===ids[0]?'conflict':'settled');
    }
  });

  it('refuses missing bounds, unsupported targets and expired quotes before spending',()=>{
    const store=open(true), id=randomUUID();
    for(const change of [{price:null},{ceiling:null},{ceiling:{...ceiling,inputTokens:0}},{ceiling:{...ceiling,outputTokens:0}},
      {model:'different'},{provider:'different'},{price:{...price,currency:'EUR'}},{price:{...price,validFrom:start+1}}])
      expect(store.reserveText(id,{...terms,...change},scopes)).toEqual({kind:'denied',reason:'unpriced'});
    expect(store.inspect(id,scopes[0].id)).toBeUndefined();
    const original=store.reserveText(id,terms,scopes);
    if(original.kind!=='admitted') throw new Error('test setup');
    now=price.expiresAt;
    expect(original.permit.markDispatch()).toBe(false);
    expect(original.permit.cancelBeforeDispatch()).toBe(true);
    expect(store.reserveText(randomUUID(),terms,scopes)).toEqual({kind:'denied',reason:'unpriced'});
    now--;
    expect(()=>store.reserveText(randomUUID(),terms,scopes)).toThrow('unavailable');
  });

  it('preserves pending across restart, refuses substituted terms, then settles at the original rate after expiry',()=>{
    const a=open(true), b=open(), id=randomUUID();
    dispatch(a,id);
    expect(b.reserveText(id,terms,scopes)).toEqual({kind:'duplicate'});
    expect(b.reserveText(randomUUID(),terms,scopes)).toEqual({kind:'denied',reason:'limit'});
    const obs=evidence(id);
    expect(b.settle(id,0n)).toBe('conflict');
    expect(b.settleText(id,terms,evidence(randomUUID()))).toBe('conflict');
    expect(b.settleText(id,terms,{...obs,usage:null})).toBe('pending');
    expect(b.settleText(id,terms,{...obs,final:false})).toBe('duplicate');
    expect(b.settleText(id,terms,{...obs,actualModel:null})).toBe('duplicate');
    expect(b.settleText(id,terms,{...obs,usage:{...counts,totalTokens:1201}})).toBe('duplicate');
    a.close(); b.close(); now=price.expiresAt+1;
    const c=open();
    for(const change of [{price:null},{price:{...price,version:'new'}},{price:{...price,expiresAt:now+1}},
      {price:{...price,rates:{...price.rates,input:'0'}}},{ceiling:{inputTokens:993,outputTokens:1003}}])
      expect(c.settleText(id,{...terms,...change},obs)).toBe('conflict');
    expect(c.inspect(id,scopes[0].id)).toMatchObject({phase:'pending',amountHeld:held,actual:null});
    expect(c.inspect(id,'tenant-b')).toBeUndefined();
    expect(c.settleText(id,terms,obs)).toBe('settled');
    expect(c.settleText(id,terms,obs)).toBe('duplicate');
    expect(c.settleText(id,terms,{...obs,usage:{...counts,reasoningTokens:20}})).toBe('conflict');
    expect(c.inspect(id,scopes[0].id)).toMatchObject({actual,amountHeld:actual});
    expect(c.reserve(randomUUID(),held-actual+1n,scopes)).toEqual({kind:'denied',reason:'limit'});
    expect(c.reserve(randomUUID(),held-actual,scopes).kind).toBe('admitted');
  });

  it('preserves the full dispatched hold across abrupt process death',()=>{
    const id=randomUUID();
    const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',`
      import { ModelBudgetStore } from './src/costs/model-budget.ts';
      const {file,integrityKeyEnv,terms,id,limit}=JSON.parse(process.argv[1]);
      const scopes=[{id:'tenant-a/client-a',limits:[{period:'day',mode:'hard',maximum:BigInt(limit)}]}];
      const store=ModelBudgetStore.open({file,storeId:'test.instance',integrityKeyEnv,currency:'USD'},true,()=>terms.price.validFrom,
        attemptId=>({attemptId,actor:scopes[0].id,revision:'test-v1',observedAt:terms.price.validFrom,
          expiresAt:terms.price.expiresAt,terms,scopes}));
      const result=store.reserveText(id,terms,scopes);
      if(result.kind!=='admitted'||!result.permit.markDispatch()) throw new Error('test setup');
      process.kill(process.pid,'SIGKILL');
    `,JSON.stringify({file:join(dir,'budget.sqlite'),integrityKeyEnv,terms,id,limit:String(held)})],
      {timeout:10_000,encoding:'utf8'});
    expect(child.signal,child.stderr).toBe('SIGKILL');
    const recovered=open();
    expect(recovered.inspect(id,scopes[0].id)).toMatchObject({phase:'dispatched',amountHeld:held});
    expect(recovered.reserveText(id,terms,scopes)).toEqual({kind:'duplicate'});
    expect(recovered.reserveText(randomUUID(),terms,scopes)).toEqual({kind:'denied',reason:'limit'});
    expect(recovered.settleText(id,terms,evidence(id))).toBe('settled');
  });

  it('reads legacy rows but never switches a reservation between amount and quote modes',()=>{
    const a=open(true), id=randomUUID();
    const legacy=a.reserve(id,held,scopes);
    if(legacy.kind!=='admitted') throw new Error('test setup');
    expect(legacy.permit.markDispatch()).toBe(true);
    a.close();
    const b=open();
    expect(b.settleText(id,terms,evidence(id))).toBe('conflict');
    expect(b.settle(id,0n)).toBe('settled');
    const next=randomUUID();
    dispatch(b,next);
    expect(b.inspect(id,scopes[0].id)).toMatchObject({phase:'settled',actual:0n});
  });

  it.each([
    ['model-mismatch',{actualModel:'different'}],
    ['model-mismatch',{provider:'different'}],
    ['ceiling-exceeded',{final:false,actualModel:null,usage:{...counts,outputTokens:1001}}],
  ] as const)('quarantines %s without releasing a possibly charged request',(reason,change)=>{
    const a=open(true), id=randomUUID();
    dispatch(a,id);
    expect(a.settleText(id,terms,{...evidence(id),...change})).toBe('mismatch');
    a.close();
    const b=open();
    expect(b.inspect(id,scopes[0].id)).toMatchObject({phase:'mismatch',amountHeld:held,mismatch:reason});
    expect(b.reserveText(randomUUID(),terms,scopes)).toEqual({kind:'denied',reason:'mismatch'});
    expect(b.settle(id,0n)).toBe('conflict');
  });
});
