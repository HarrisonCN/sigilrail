import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import { ModelBudgetStore, type ModelBudgetScope, type ModelBudgetStoreOptions } from '../src/costs/model-budget.js';
import { formatModelMoney, parseModelMoney, quoteTextPrice, type TextPrice } from '../src/costs/model-pricing.js';

const amount = parseModelMoney;
describe('exact local text pricing',()=>{
  const now=Date.parse('2026-12-10T12:00Z');
  const target={provider:'anthropic',model:'test-text-exact-ID',currency:'USD'};
  const price:TextPrice={...target,kind:'flat-text-token-v1',version:'test-1',source:{kind:'administrator'},
    validFrom:now-1,expiresAt:now+1,rates:{input:'1',cachedInput:'0.2',cacheWriteInput:'3',output:'5',reasoningOutput:'7'}};

  it('rounds up once, never uses floating point, and bounds range and syntax',()=>{
    expect(formatModelMoney(amount('4.100000009'))).toBe('4.100000009');
    for(const invalid of ['-1','1e-2','0.0000000001','1000000000.1','01','NaN','',1])
      expect(() => amount(invalid)).toThrow();
    const p={...price,rates:{input:'0.000000001',cachedInput:'0.000000001',cacheWriteInput:'0.000000001',
      output:'0.000000001',reasoningOutput:'0.000000001'}};
    expect(quoteTextPrice(p,target,{inputTokens:1,outputTokens:1},now)?.maximum).toBe(1n);
  });

  it('uses the maximum rates for a bound and prices exact, disjoint usage partitions',()=>{
    const quote=quoteTextPrice(price,target,{inputTokens:1000,outputTokens:1000},now)!;
    expect(quote.maximum).toBe(amount('0.01'));
    const usage={inputTokens:700,outputTokens:500,cachedInputTokens:100,cacheWriteInputTokens:200,reasoningTokens:250};
    expect(quote.evaluate(usage)).toEqual({kind:'priced',actual:amount('0.00402')});
    expect(quote.evaluate({...usage,cacheWriteInputTokens:650})).toEqual({kind:'unknown'});
    expect(quote.evaluate({...usage,cachedInputTokens:null})).toEqual({kind:'unknown'});
    expect(quote.evaluate({...usage,reasoningTokens:501})).toEqual({kind:'unknown'});
    expect(quote.evaluate({...usage,inputTokens:1001})).toEqual({kind:'mismatch',reason:'ceiling-exceeded'});
    expect(quote.evaluate({...usage,inputTokens:1000000001,outputTokens:null})).toEqual({kind:'mismatch',reason:'ceiling-exceeded'});
    expect(quote.evaluate({...usage,outputTokens:null})).toEqual({kind:'unknown'});
  });

  it('rejects unknown, mismatched, expired and unsupported schedules',()=>{
    const ceiling={inputTokens:1,outputTokens:1};
    expect(quoteTextPrice(price,{...target,model:'other'},ceiling,now)).toBeNull();
    expect(quoteTextPrice(price,{...target,currency:'EUR'},ceiling,now)).toBeNull();
    expect(quoteTextPrice(price,target,ceiling,now+1)).toBeNull();
    expect(quoteTextPrice(price,target,{...ceiling,inputTokens:-1},now)).toBeNull();
    expect(quoteTextPrice({...price,source:{kind:'official',url:'http://example.test/'}},target,ceiling,now)).toBeNull();
  });
});

describe.skipIf(process.platform==='win32' || !loadSqlite())('durable Model Hub budget',()=>{
  let dir:string, now:number, opts:ModelBudgetStoreOptions;
  let stores:ModelBudgetStore[]=[];
  const env='SIGILRAIL_TEST_MODEL_BUDGET_HMAC';
  const policy=(maximum:string,mode:'hard'|'soft'='hard'):ModelBudgetScope[]=>[{id:'tenant-a/client-a',limits:[{
    mode,period:'lifetime',maximum:amount(maximum)}]}];
  beforeEach(()=>{
    now=Date.parse('2026-12-10T12:00Z');
    dir=mkdtempSync(join(realpathSync(tmpdir()),'sigil-budget-test-'));
    chmodSync(dir,0o700);
    process.env[env]=randomBytes(32).toString('base64url');
    opts={file:join(dir,'budget.sqlite'),storeId:'test.instance',integrityKeyEnv:env,currency:'USD'};
  });
  afterEach(()=>{
    for(const store of stores) store.close();
    stores=[];
    delete process.env[env];
    rmSync(dir,{recursive:true,force:true});
  });
  function open(initialize=false){
    const store=ModelBudgetStore.open(opts,initialize,()=>now);
    stores.push(store);
    return store;
  }
  it('serializes multiple SQLite connections and retains pending/settled spend across restart',()=>{
    const a=open(true), b=open(), id=randomUUID(), p=policy('1.0');
    const before=a.reserve(id,amount('0.75'),p);
    expect(before).toMatchObject({kind:'admitted',warnings:[{scope:'tenant-a/client-a',period:'lifetime',threshold:50}]});
    if(before.kind!=='admitted') throw new Error('test setup');
    expect(b.reserve(id,amount('0.75'),p)).toEqual({kind:'duplicate'});
    expect(b.reserve(randomUUID(),amount('0.26'),p)).toEqual({kind:'denied',reason:'limit'});
    expect(before.permit.markDispatch()).toBe(true);
    expect(before.permit.markDispatch()).toBe(false);
    expect(before.permit.cancelBeforeDispatch()).toBe(false);
    expect(b.settle(id,null)).toBe('pending');
    expect(b.settle(id,null)).toBe('duplicate');
    a.close(); b.close();
    const c=open();
    expect(c.reserve(randomUUID(),amount('0.26'),p)).toEqual({kind:'denied',reason:'limit'});
    expect(c.settle(id,amount('0.25'))).toBe('settled');
    expect(c.settle(id,amount('0.25'))).toBe('duplicate');
    expect(c.settle(id,amount('0.23'))).toBe('conflict');
    expect(c.reserve(randomUUID(),amount('0.76'),p)).toEqual({kind:'denied',reason:'limit'});
    expect(c.reserve(randomUUID(),amount('0.75'),p)).toMatchObject({kind:'admitted',warnings:[50,80,90,100].map(threshold=>({
      scope:'tenant-a/client-a',period:'lifetime',threshold}))});
  });

  it('releases only an original undispatched permit and never recreates it',()=>{
    const a=open(true), id=randomUUID(), p=policy('1');
    const reservation=a.reserve(id,amount('1'),p);
    if(reservation.kind!=='admitted') throw new Error('test setup');
    expect(a.settle(id,amount('0'))).toBe('conflict');
    expect(reservation.permit.cancelBeforeDispatch()).toBe(true);
    expect(reservation.permit.markDispatch()).toBe(false);
    a.close();
    const b=open();
    expect(b.reserve(id,amount('1'),p)).toEqual({kind:'duplicate'});
    expect(b.reserve(randomUUID(),amount('1'),p).kind).toBe('admitted');
  });

  it('keeps abandoned reservations held, preserves UTC period clocks, and rejects stale permits',()=>{
    const a=open(true), p=policy('1');
    const id=randomUUID();
    const quote=a.reserve(id,amount('0.5'),p,now+20);
    const previous=now;
    now+=25;
    if(quote.kind!=='admitted') throw new Error('test setup');
    expect(quote.permit.markDispatch()).toBe(false);
    now=previous;
    expect(quote.permit.markDispatch()).toBe(false);
    expect(()=>a.reserve(randomUUID(),amount('0.1'),p)).toThrow('unavailable');
    now=previous+25;
    a.close();
    const b=open();
    expect(b.reserve(id,amount('0.5'),p)).toEqual({kind:'duplicate'});
    expect(b.reserve(randomUUID(),amount('0.51'),p)).toEqual({kind:'denied',reason:'limit'});
    now=previous;
    expect(()=>b.reserve(randomUUID(),amount('0.1'),p)).toThrow('unavailable');
    now=previous+30;
    expect(b.reserve(randomUUID(),amount('1'),[{id:'tenant-b',limits:[{period:'day',mode:'hard',maximum:amount('1')}]}]).kind).toBe('admitted');
    now+=86400000;
    expect(b.reserve(randomUUID(),amount('1'),[{id:'tenant-b',limits:[{period:'day',mode:'hard',maximum:amount('1')}]}]).kind).toBe('admitted');
    expect(b.reserve(randomUUID(),amount('0.51'),p).kind).toBe('denied');
  });

  it('fails closed under real writer contention; reports soft thresholds without blocking',()=>{
    const a=open(true);
    const db=new (loadSqlite()!.DatabaseSync)(opts.file);
    try {
      db.exec('BEGIN IMMEDIATE');
      expect(()=>a.reserve(randomUUID(),amount('2'),policy('1','soft'))).toThrow();
      db.exec('COMMIT');
    } finally {db.close();}
    const reservation=a.reserve(randomUUID(),amount('2'),policy('1','soft'));
    expect(reservation.kind).toBe('admitted');
    if(reservation.kind!=='admitted') throw new Error('test setup');
    expect(reservation.warnings.map(x=>x.threshold)).toEqual([50,80,90,100]);
  });

  it('distinguishes unknown settlement from a reported ceiling mismatch, holding charges and quarantining after restart',()=>{
    const a=open(true), id=randomUUID(), p=policy('1');
    const original=a.reserve(id,amount('0.25'),p);
    if(original.kind!=='admitted') throw new Error('test setup');
    expect(original.permit.markDispatch()).toBe(true);
    expect(a.settle(id,null)).toBe('pending');
    expect(a.inspect(id,'tenant-a/client-a')).toMatchObject({phase:'pending',amountHeld:amount('0.25'),mismatch:null});
    expect(a.inspect(id,'tenant-b')).toBeUndefined();
    expect(a.settle(id,{mismatch:'ceiling-exceeded'})).toBe('mismatch');
    a.close();
    const b=open();
    expect(b.inspect(id,'tenant-a/client-a')).toMatchObject({phase:'mismatch',amountHeld:amount('0.25'),mismatch:'ceiling-exceeded',actual:null});
    expect(b.settle(id,{mismatch:'ceiling-exceeded'})).toBe('duplicate');
    expect(b.settle(id,amount('0'))).toBe('conflict');
    expect(b.reserve(randomUUID(),amount('0.1'),p)).toEqual({kind:'denied',reason:'mismatch'});
  });

  it('quarantines subsequent dispatch on an overrun and authenticates store scope, currency and data',()=>{
    const a=open(true), id=randomUUID(), waiting=randomUUID(), p=policy('1','soft');
    const first=a.reserve(id,amount('0.2'),p), second=a.reserve(waiting,amount('0.2'),p);
    if(first.kind!=='admitted'||second.kind!=='admitted') throw new Error('test setup');
    expect(first.permit.markDispatch()).toBe(true);
    expect(a.settle(id,amount('0.3'))).toBe('overrun');
    expect(second.permit.markDispatch()).toBe(false);
    expect(a.reserve(randomUUID(),amount('0.1'),p)).toEqual({kind:'denied',reason:'overrun'});
    a.close();
    expect(()=>ModelBudgetStore.open({...opts,currency:'CAD'})).toThrow('unavailable');
    const db=new (loadSqlite()!.DatabaseSync)(opts.file);
    try { db.prepare('UPDATE model_budget SET body=? WHERE id=1').run('{"floor":0,"rows":[]}'); }
    finally {db.close();}
    expect(()=>open()).toThrow('unavailable');
  });
});
