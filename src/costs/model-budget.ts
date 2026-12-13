/** Durable, bounded local Model Hub budget accounting. Not a provider invoice. */
import { createHmac, createSecretKey, timingSafeEqual, type KeyObject } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from '../security/durable-trust.js';
import type { TokenCounts } from '../observability/token-normalize.js';
import { isModelCurrency, MAX_MODEL_MONEY, quoteTextPrice, type TextPrice } from './model-pricing.js';

const maxEntries = 768;
const snapshotBudget = 512 * 1024;
const diskBudget = 2 * 1024 * 1024;
const ddl = 'CREATE TABLE model_budget (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, mac BLOB NOT NULL CHECK(length(mac)=32)) STRICT';
const scopeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,95}$/);
const attemptId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const money = z.string().regex(/^(?:0|[1-9]\d{0,18})$/).refine(v => /^\d+$/.test(v) && BigInt(v) <= MAX_MODEL_MONEY);
const millis = z.number().int().min(0).max(253402300799999);
const mismatchReason = z.enum(['ceiling-exceeded','model-mismatch']);
const rowSchema = z.object({
  id: attemptId, at: millis, scopes: z.array(scopeId).min(1).max(4), maximum: money,
  phase: z.enum(['reserved','dispatched','pending','cancelled','settled','overrun','mismatch']),
  actual: money.nullable(),
  mismatch: mismatchReason.nullable(),
  // Opt-in row extension. Legacy strict readers reject rather than settle a bound row by amount.
  textQuoteV1: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict().refine(row => new Set(row.scopes).size===row.scopes.length &&
  (row.phase==='mismatch') === (row.mismatch!==null) &&
  ((row.phase==='settled' || row.phase==='overrun') === (row.actual!==null)) &&
  (row.actual===null || (row.phase==='overrun') === (BigInt(row.actual)>BigInt(row.maximum))));
const stateSchema = z.object({floor:millis, rows:z.array(rowSchema).max(maxEntries)}).strict()
  .refine(s => new Set(s.rows.map(r => r.id)).size===s.rows.length && s.rows.every(r=>r.at<=s.floor));
type State = z.infer<typeof stateSchema>;
type Row = z.infer<typeof rowSchema>;

const periods = ['day','week','month','lifetime'] as const;
const thresholds = [50,80,90,100] as const;
export type ModelBudgetPeriod = typeof periods[number];
export type ModelBudgetLimit = {period:ModelBudgetPeriod; mode:'hard'|'soft'; maximum:bigint};
export type ModelBudgetScope = {
  /** Stable authenticated, tenant-qualified subject ID. Never derive from untrusted headers or a credential itself. */
  id:string;
  limits:readonly ModelBudgetLimit[];
};
export type ModelBudgetMismatch = z.infer<typeof mismatchReason>;
export type ModelBudgetWarning = {scope:string; period:ModelBudgetPeriod; threshold:typeof thresholds[number]};
export type ModelBudgetPermit = Readonly<{
  markDispatch():boolean;
  cancelBeforeDispatch():boolean;
}>;
export type ModelBudgetReservation = {kind:'admitted'; warnings:ModelBudgetWarning[]; permit:ModelBudgetPermit} |
  {kind:'denied'; reason:'limit'|'capacity'|'overrun'|'mismatch'|'expired'} | {kind:'duplicate'};
export type TextBudgetTerms = {
  /** All fields come from trusted server configuration and a qualified adapter, never request metadata. */
  provider:string;
  model:string;
  price:TextPrice|null;
  /** Inclusive upper bounds for all billable tokens; null if either cannot be guaranteed. */
  ceiling:{inputTokens:number; outputTokens:number}|null;
};
export type TextBudgetObservation = {
  /** The trusted adapter must correlate one provider observation with this server-created attempt. */
  attemptId:string;
  provider:string;
  actualModel:string|null;
  final:boolean;
  usage:TokenCounts|null;
};
type Settlement = bigint|null|{mismatch:ModelBudgetMismatch};
type SettlementResult = 'settled'|'pending'|'overrun'|'mismatch'|'duplicate'|'conflict';
type TextReservation = ModelBudgetReservation | {kind:'denied'; reason:'unpriced'};
export type ModelBudgetStoreOptions = {file:string; storeId:string; integrityKeyEnv:string; currency:string};
const unavailable = () => new Error('Model Budget store unavailable');
const validAmount = (v: bigint) => typeof v==='bigint' && v>=0n && v<=MAX_MODEL_MONEY;
const DAY = 86_400_000;

function startOf(now:number, period:ModelBudgetPeriod):number {
  if(period==='lifetime') return 0;
  const day = Math.floor(now/DAY)*DAY;
  if(period==='day') return day;
  const d = new Date(now);
  if(period==='week') return day-((d.getUTCDay()+6)%7)*DAY;
  d.setUTCDate(1);
  d.setUTCHours(0,0,0,0);
  return d.getTime();
}

function quarantined(state:State):boolean {
  return state.rows.some(row=>row.phase==='overrun'||row.phase==='mismatch');
}

function occupied(row:Row):bigint {
  return row.phase==='cancelled' ? 0n : BigInt(row.actual ?? row.maximum);
}

/**
 * Private, canonical POSIX path and a trusted owner (same boundary as Model Hub keys).
 * SQLite serializes concurrent writers; lock conflicts deny dispatch. A retained whole-file
 * rollback or administrator changing scope IDs is outside this store's trust boundary.
 * No TTL cleanup or automatic release: unknown/restarted requests stay charged at their upper bound.
 * Capacity causes explicit refusal rather than resetting lifetime budgets or attempt identity.
 */
export class ModelBudgetStore {
  #secret: KeyObject | undefined;
  private constructor(private readonly options:Readonly<ModelBudgetStoreOptions>,private readonly db:SqliteDatabase,
    key:KeyObject,private readonly check:()=>void,private readonly clock:()=>number) {this.#secret=key;}

  static open(input:ModelBudgetStoreOptions, initialize=false, clock:()=>number=Date.now):ModelBudgetStore {
    const {file:pathname,storeId,integrityKeyEnv,currency}=input;
    const options=Object.freeze({file:pathname,storeId,integrityKeyEnv,currency});
    if(!scopeId.safeParse(options.storeId).success || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(options.integrityKeyEnv) ||
      !isModelCurrency(options.currency) || !options.file) throw unavailable();
    const env=process.env[options.integrityKeyEnv];
    if(!env || !/^[A-Za-z0-9_-]{43}$/.test(env)) throw unavailable();
    const bytes=Buffer.from(env,'base64url');
    if(bytes.length!==32 || bytes.toString('base64url')!==env) {bytes.fill(0);throw unavailable();}
    const key=createSecretKey(bytes);
    bytes.fill(0);
    const sqlite=loadSqlite();
    if(!sqlite) throw unavailable();
    const file=databasePath(options.file,initialize), identity=lstatSync(file);
    const check=()=>{
      const next=lstatSync(databasePath(file,false));
      if(next.dev!==identity.dev || next.ino!==identity.ino || next.size>diskBudget) throw unavailable();
      const journal=lstatSync(file+'-journal',{throwIfNoEntry:false});
      if(journal && journal.size>diskBudget*2) throw unavailable();
    };
    check();
    const db=new sqlite.DatabaseSync(file);
    try {
      requireRollbackJournal(db);
      db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA busy_timeout = 150');
      const pageSize=Number(db.prepare('PRAGMA page_size').all()[0]?.page_size);
      if(!Number.isSafeInteger(pageSize)||pageSize<512||pageSize>65536) throw unavailable();
      db.exec('PRAGMA max_page_count = '+Math.floor(diskBudget/pageSize));
      const store=new ModelBudgetStore(options,db,key,check,clock);
      store.#transaction(() => {
        if(initialize) {
          const body='{"floor":0,"rows":[]}';
          db.exec(ddl);
          db.prepare('INSERT INTO model_budget VALUES(1,?,?)').run(body,store.#mac(body));
        }
        store.#read();
      });
      if(initialize) {
        const fd=openSync(dirname(file),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
        try{fsyncSync(fd);}finally{closeSync(fd);}
      }
      return store;
    } catch {db.close();throw unavailable();}
  }

  get currency():string {return this.options.currency;}

  #mac(body:string) {
    return createHmac('sha256',this.#secret!).update(JSON.stringify(['sigilrail:model-budget:v1',this.options.storeId,this.options.currency,body])).digest();
  }

  #read():State {
    const schema=this.db.prepare('SELECT type, CASE WHEN length(sql)<=1024 THEN sql END AS sql FROM sqlite_schema LIMIT 2').all();
    if(schema.length!==1 || schema[0]?.type!=='table' || schema[0].sql!==ddl) throw unavailable();
    const rows=this.db.prepare('SELECT id, CASE WHEN length(CAST(body AS BLOB)) <= ? THEN body END AS body, CASE WHEN length(mac)=32 THEN mac END AS mac FROM model_budget LIMIT 2').all(snapshotBudget);
    const row=rows[0];
    if(rows.length!==1 || row?.id!==1 || typeof row.body!=='string' || !(row.mac instanceof Uint8Array) ||
      !timingSafeEqual(row.mac,this.#mac(row.body))) throw unavailable();
    return stateSchema.parse(JSON.parse(row.body));
  }

  #write(s:State):void {
    const body=JSON.stringify(s);
    if(Buffer.byteLength(body)>snapshotBudget) throw unavailable();
    if(this.db.prepare('UPDATE model_budget SET body=?, mac=? WHERE id=1').run(body,this.#mac(body)).changes!==1) throw unavailable();
  }

  #transaction<T>(action:()=>T):T {
    if(!this.#secret) throw unavailable();
    this.check();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result=action();
      this.db.exec('COMMIT');
      return result;
    } catch {
      try{this.db.exec('ROLLBACK');}catch{/* do not assume recovery */}
      throw unavailable();
    }
  }

  #quote(terms:TextBudgetTerms, now:number) {
    if(!terms.price || !terms.ceiling || terms.ceiling.inputTokens===0 || terms.ceiling.outputTokens===0 ||
       !millis.safeParse(terms.price.expiresAt).success) return null;
    return quoteTextPrice(terms.price, {provider:terms.provider, model:terms.model, currency:this.currency}, terms.ceiling, now);
  }

  reserve(id:string, maximum:bigint, scopes:readonly ModelBudgetScope[], expiresAt?:number):ModelBudgetReservation {
    if(!validAmount(maximum) || (expiresAt!==undefined && !millis.safeParse(expiresAt).success))
      throw new Error('Invalid model budget reservation');
    return this.#reserve(id,scopes,{maximum,expiresAt});
  }

  /** Quote and reserve in a single transaction, using its current time and the store's currency. */
  reserveText(id:string, terms:TextBudgetTerms, scopes:readonly ModelBudgetScope[]):TextReservation {
    return this.#reserve(id,scopes,{terms});
  }

  #reserve(id:string, scopes:readonly ModelBudgetScope[], request:{maximum:bigint; expiresAt?:number}):ModelBudgetReservation;
  #reserve(id:string, scopes:readonly ModelBudgetScope[], request:{terms:TextBudgetTerms}):TextReservation;
  #reserve(id:string, scopes:readonly ModelBudgetScope[], request:{maximum:bigint; expiresAt?:number}|{terms:TextBudgetTerms}):TextReservation {
    if(!attemptId.safeParse(id).success || scopes.length<1 || scopes.length>4 ||
      scopes.some(s=>!scopeId.safeParse(s.id).success || s.limits.length>4 ||
        new Set(s.limits.map(l=>l.period)).size!==s.limits.length ||
        s.limits.some(l=>!periods.includes(l.period) || (l.mode!=='hard' && l.mode!=='soft') || !validAmount(l.maximum))) ||
      new Set(scopes.map(s=>s.id)).size!==scopes.length || scopes.every(s=>s.limits.length===0)) throw new Error('Invalid model budget reservation');
    return this.#transaction(()=>{
      const s=this.#read();
      if(s.rows.some(r=>r.id===id)) return {kind:'duplicate'};
      if(quarantined(s)) return {kind:'denied',reason:s.rows.some(r=>r.phase==='mismatch')?'mismatch':'overrun'};
      if(s.rows.length>=maxEntries) return {kind:'denied',reason:'capacity'};
      const now=millis.parse(this.clock());
      if(now<s.floor) throw unavailable();
      const quote='terms' in request ? this.#quote(request.terms,now) : request;
      if(!quote) {
        if(now>s.floor) {s.floor=now;this.#write(s);}
        return {kind:'denied',reason:'unpriced'};
      }
      const {maximum,expiresAt}=quote;
      if(expiresAt!==undefined && now>=expiresAt) {
        if(now>s.floor) {s.floor=now;this.#write(s);}
        return {kind:'denied',reason:'expired'};
      }
      const warnings:ModelBudgetWarning[]=[];
      let denied=false;
      for(const scope of scopes) {
        for(const limit of scope.limits) {
          const start=startOf(now,limit.period);
          const before=s.rows.reduce((sum,r)=> r.at>=start && r.scopes.includes(scope.id) ? sum+occupied(r):sum,0n);
          const after=before+maximum;
          if(limit.mode==='hard' && after>limit.maximum) denied=true;
          for(const threshold of thresholds) {
            const boundary=limit.maximum*BigInt(threshold);
            if(before*100n<boundary && after*100n>=boundary) warnings.push({scope:scope.id,period:limit.period,threshold});
          }
        }
      }
      // Remember the latest observed clock even when an amount limit refused this attempt.
      if(denied) {
        if(now>s.floor) {s.floor=now;this.#write(s);}
        return {kind:'denied',reason:'limit'};
      }
      s.floor=now;
      s.rows.push({id,at:now,scopes:scopes.map(x=>x.id),maximum:String(maximum),phase:'reserved',actual:null,mismatch:null,
        ...('commitment' in quote ? {textQuoteV1:quote.commitment} : {})});
      this.#write(s);
      let attempted=false;
      return {kind:'admitted',warnings,permit:Object.freeze({
        markDispatch:()=>{
          if(attempted) return false;
          attempted=true;
          return this.#markDispatch(id,expiresAt);
        },
        cancelBeforeDispatch:()=>this.#cancelBeforeDispatch(id),
      })};
    });
  }

  /**
   * Commits the point of no refund. Call only on the reservation returned to the original request,
   * immediately before dispatch; duplicate/recovered requests must not enter this method.
   */
  #markDispatch(id:string,expiresAt?:number):boolean {
    return this.#transaction(()=>{
      const s=this.#read(), now=millis.parse(this.clock()), row=s.rows.find(r=>r.id===id);
      if(now<s.floor) throw unavailable();
      if(row?.phase!=='reserved' || quarantined(s) || now-row.at>30_000 || (expiresAt!==undefined && now>=expiresAt) ||
        periods.some(period=>period!=='lifetime' && startOf(row.at,period)!==startOf(now,period))) {
        if(now>s.floor) {s.floor=now;this.#write(s);}
        return false;
      }
      s.floor=now;
      row.phase='dispatched';
      this.#write(s);
      return true;
    });
  }

  /** Only a reservation that never committed dispatch can be released without provider usage. */
  #cancelBeforeDispatch(id:string):boolean {
    return this.#transaction(()=>{
      const s=this.#read(), row=s.rows.find(r=>r.id===id);
      if(row?.phase!=='reserved') return false;
      row.phase='cancelled';this.#write(s);return true;
    });
  }

  /** Repeated identical reconciliation has no effect; contradictory reconciliation cannot refund. */
  settle(id:string, actual:Settlement):SettlementResult {
    if(typeof actual==='object' && actual!==null) actual={mismatch:mismatchReason.parse(actual.mismatch)};
    else if(actual!==null && !validAmount(actual)) throw new Error('Invalid model budget settlement');
    return this.#settle(id,row=>row.textQuoteV1===undefined ? actual : undefined);
  }

  /** Reconstruct the original quote even after expiry; no new dispatch authority is ever returned. */
  settleText(id:string, terms:TextBudgetTerms, observation:TextBudgetObservation):SettlementResult {
    return this.#settle(id,row=>{
      if(!row.textQuoteV1 || observation.attemptId!==id) return undefined;
      const quote=this.#quote(terms,row.at);
      if(!quote || quote.commitment!==row.textQuoteV1 || quote.maximum!==BigInt(row.maximum)) return undefined;
      if(observation.provider!==quote.provider || (observation.actualModel!==null && observation.actualModel!==quote.model))
        return {mismatch:'model-mismatch'};
      const evaluation=observation.usage && quote.evaluateCounts(observation.usage);
      if(evaluation?.kind==='mismatch') return {mismatch:evaluation.reason};
      return observation.final===true && observation.actualModel===quote.model && evaluation?.kind==='priced'
        ? evaluation.actual : null;
    });
  }

  // undefined = conflicting evidence, null = unresolved outcome, never a zero-cost settlement.
  #settle(id:string, resolve:(row:Row)=>Settlement|undefined):SettlementResult {
    return this.#transaction(()=>{
      const s=this.#read(), row=s.rows.find(r=>r.id===id);
      if(!row || row.phase==='reserved'||row.phase==='cancelled') return 'conflict';
      const actual=resolve(row);
      if(actual===undefined) return 'conflict';
      const reason=typeof actual==='object' && actual!==null ? actual.mismatch : undefined;
      if(row.phase==='mismatch') return reason===row.mismatch?'duplicate':'conflict';
      if(row.phase==='settled'||row.phase==='overrun') return typeof actual==='bigint' && row.actual===String(actual)?'duplicate':'conflict';
      if(row.phase==='pending' && actual===null) return 'duplicate';
      if(reason!==undefined) {
        row.mismatch=reason;
        row.phase='mismatch';
        this.#write(s);
        return 'mismatch';
      }
      const observed=typeof actual==='bigint'?actual:null;
      row.actual=observed===null?null:String(observed);
      row.phase=observed===null?'pending':observed>BigInt(row.maximum)?'overrun':'settled';
      this.#write(s);return row.phase;
    });
  }

  /** Internal audit lookup. Caller supplies an already-authorized tenant-qualified scope. */
  inspect(id:string, authorizedScope:string):Readonly<{
    phase:Row['phase']; at:number; amountHeld:bigint; maximum:bigint; actual:bigint|null; mismatch:ModelBudgetMismatch|null;
  }> | undefined {
    if(!attemptId.safeParse(id).success || !scopeId.safeParse(authorizedScope).success) return undefined;
    return this.#transaction(()=>{
      const row=this.#read().rows.find(r=>r.id===id && r.scopes.includes(authorizedScope));
      return row && Object.freeze({phase:row.phase,at:row.at,amountHeld:occupied(row),maximum:BigInt(row.maximum),
        actual:row.actual===null?null:BigInt(row.actual),mismatch:row.mismatch});
    });
  }

  close():void {
    if(!this.#secret) return;
    this.#secret=undefined;
    this.db.close();
  }
}
