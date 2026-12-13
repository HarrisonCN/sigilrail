import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import { normalizeTokenUsage } from '../src/observability/token-normalize.js';
import { ModelBudgetStore, type ModelBudgetScope, type TextBudgetObservation, type TextBudgetTerms } from '../src/costs/model-budget.js';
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
  function open(initialize=false) {
    const store=ModelBudgetStore.open({file:join(dir,'budget.sqlite'),storeId:'test.instance',integrityKeyEnv,currency:'USD'},
      initialize,()=>now);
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
      const store=ModelBudgetStore.open({file,storeId:'test.instance',integrityKeyEnv,currency:'USD'},true,()=>terms.price.validFrom);
      const result=store.reserveText(id,terms,[{id:'tenant-a/client-a',limits:[{period:'day',mode:'hard',maximum:BigInt(limit)}]}]);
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
