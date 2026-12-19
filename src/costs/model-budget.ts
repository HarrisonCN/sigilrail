/** Durable, bounded local Model Hub budget accounting. Not a provider invoice. */
import { createHash, createHmac, createSecretKey, randomUUID, timingSafeEqual, type KeyObject } from 'node:crypto';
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
// All legacy Gateway rows in this purpose were restricted to the pinned
// 400k-input / 128k-output OpenAI snapshot. Never infer zero or actual usage.
const lifetimeV1LegacyTokenUpper = 528_000;
const maxReservedTokens = z.number().int().min(1).max(1_000_000_000);
const tokenMinuteMs = 60_000;
export const MODEL_HUB_MINUTE_DISPATCH_LEASE_MS = 5_000;
const mismatchReason = z.enum(['ceiling-exceeded','model-mismatch']);
const rowSchema = z.object({
  id: attemptId, at: millis, scopes: z.array(scopeId).min(1).max(4), maximum: money,
  phase: z.enum(['reserved','dispatched','pending','cancelled','settled','overrun','mismatch']),
  actual: money.nullable(),
  mismatch: mismatchReason.nullable(),
  // Opt-in row extension. Legacy strict readers reject rather than settle a bound row by amount.
  textQuoteV1: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  // Absent on legacy text holds. No persisted row can recreate a live permit.
  textPolicyV1: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  // Opt-in row extension. Older binaries fail closed rather than ignore it.
  textTokensUpperV1: z.number().int().min(1).max(lifetimeV1LegacyTokenUpper).optional(),
  minuteV1: z.object({writer:attemptId,at:millis}).strict().optional(),
}).strict().refine(row => new Set(row.scopes).size===row.scopes.length &&
  (row.textPolicyV1===undefined || row.textQuoteV1!==undefined) &&
  (row.textTokensUpperV1===undefined || row.textPolicyV1!==undefined) &&
  (row.minuteV1===undefined || row.textTokensUpperV1!==undefined) &&
  (row.phase==='mismatch') === (row.mismatch!==null) &&
  ((row.phase==='settled' || row.phase==='overrun') === (row.actual!==null)) &&
  (row.actual===null || (row.phase==='overrun') === (BigInt(row.actual)>BigInt(row.maximum))));
const stateSchema = z.object({floor:millis, rows:z.array(rowSchema).max(maxEntries), minuteWriterV1:attemptId.optional()}).strict()
  .refine(s => new Set(s.rows.map(r => r.id)).size===s.rows.length &&
    s.rows.every(r=>r.at<=s.floor && (r.minuteV1===undefined || s.minuteWriterV1!==undefined)));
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
  {kind:'denied'; reason:'limit'|'token-limit'|'token-minute-limit'|'capacity'|'overrun'|'mismatch'|'expired'} | {kind:'duplicate'};
export type TextBudgetTerms = {
  /** All fields come from trusted server configuration and a qualified adapter, never request metadata. */
  provider:string;
  model:string;
  price:TextPrice|null;
  /** Inclusive upper bounds for all billable tokens; null if either cannot be guaranteed. */
  ceiling:{inputTokens:number; outputTokens:number}|null;
};
/** Trusted in-process lookup of an active attempt, not a wire format or a policy verifier.
 * The owner must use independent, current authorization and adapter state, returning
 * null on revocation, cancellation or uncertainty. Synchronous, bounded, no I/O or
 * re-entry: this runs inside both SQLite write transactions. */
export type ReadTextBudgetPolicy = (attemptId:string) => Readonly<{
  attemptId:string;
  actor:string;
  revision:string;
  observedAt:number;
  expiresAt:number;
  terms:TextBudgetTerms;
  scopes:readonly ModelBudgetScope[];
}> | null;
type TextGuard = {digest:string; reservedAt:number; observedAt:number; expiresAt:number; monotonicEnd:number};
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
type TextReservation = ModelBudgetReservation | {kind:'denied'; reason:'unpriced'|'policy'};
export const MODEL_HUB_LIFETIME_HOLD_DOMAIN = 'sigilrail:model-hub:lifetime-hold:v1';
export type ModelBudgetStoreOptions = {file:string; storeId:string; integrityKeyEnv:string; currency:string;
  purpose?:typeof MODEL_HUB_LIFETIME_HOLD_DOMAIN; maximumReservedTokens?:number; maximumReservedTokensPerMinute?:number};
const unavailable = () => new Error('Model Budget store unavailable');
const validAmount = (v: bigint) => typeof v==='bigint' && v>=0n && v<=MAX_MODEL_MONEY;
const DAY = 86_400_000;
const permitLifetime = 30_000;

// Scope order is significant: changes refuse rather than inferring equivalent policies.
function scopeBinding(scopes:readonly ModelBudgetScope[]):string|null {
  if(!Array.isArray(scopes) || scopes.length<1 || scopes.length>4 ||
    scopes.some((s:ModelBudgetScope)=>!scopeId.safeParse(s.id).success || !Array.isArray(s.limits) || s.limits.length>4 ||
      new Set(s.limits.map(l=>l.period)).size!==s.limits.length ||
      s.limits.some(l=>!periods.includes(l.period) || (l.mode!=='hard' && l.mode!=='soft') || !validAmount(l.maximum))) ||
    new Set(scopes.map(s=>s.id)).size!==scopes.length || scopes.every(s=>s.limits.length===0)) return null;
  return JSON.stringify(scopes.map((s:ModelBudgetScope)=>[s.id,s.limits.map(l=>[l.period,l.mode,String(l.maximum)])]));
}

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
  #minute: {writer:string; startedAt?:number; last:number} | undefined;
  private constructor(private readonly options:Readonly<ModelBudgetStoreOptions>,private readonly db:SqliteDatabase,
    key:KeyObject,private readonly check:()=>void,private readonly clock:()=>number,
    private readonly readPolicy?:ReadTextBudgetPolicy) {
    this.#secret=key;
    if(options.maximumReservedTokensPerMinute!==undefined) this.#minute={writer:randomUUID(),last:0};
  }

  static open(input:ModelBudgetStoreOptions, initialize=false, clock:()=>number=Date.now,
    readPolicy?:ReadTextBudgetPolicy):ModelBudgetStore {
    const {file:pathname,storeId,integrityKeyEnv,currency,purpose,maximumReservedTokens,maximumReservedTokensPerMinute}=input;
    if (purpose !== undefined && purpose !== MODEL_HUB_LIFETIME_HOLD_DOMAIN) throw unavailable();
    for(const limit of [maximumReservedTokens,maximumReservedTokensPerMinute]) {
      if(limit!==undefined && (purpose!==MODEL_HUB_LIFETIME_HOLD_DOMAIN || !maxReservedTokens.safeParse(limit).success)) throw unavailable();
    }
    const options=Object.freeze({file:pathname,storeId,integrityKeyEnv,currency,purpose,maximumReservedTokens,maximumReservedTokensPerMinute});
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
      if(maximumReservedTokensPerMinute!==undefined &&
         db.prepare('PRAGMA main.locking_mode=EXCLUSIVE').all()[0]?.locking_mode!=='exclusive') throw unavailable();
      const pageSize=Number(db.prepare('PRAGMA page_size').all()[0]?.page_size);
      if(!Number.isSafeInteger(pageSize)||pageSize<512||pageSize>65536) throw unavailable();
      db.exec('PRAGMA max_page_count = '+Math.floor(diskBudget/pageSize));
      const store=new ModelBudgetStore(options,db,key,check,clock,readPolicy);
      store.#transaction(() => {
        if(initialize) {
          const body='{"floor":0,"rows":[]}';
          db.exec(ddl);
          db.prepare('INSERT INTO model_budget VALUES(1,?,?)').run(body,store.#mac(body));
        }
        const state=store.#read();
        if(store.#minute) {
          // A real write in EXCLUSIVE locking mode retains the local SQLite
          // file lock between transactions. Never compare two writers' clocks.
          state.minuteWriterV1=store.#minute.writer;
          store.#write(state);
        }
      });
      if(store.#minute) {
        const startedAt=performance.now();
        if(!Number.isFinite(startedAt) || startedAt<0) throw unavailable();
        store.#minute.startedAt=startedAt;
      }
      if(initialize) {
        const fd=openSync(dirname(file),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
        try{fsyncSync(fd);}finally{closeSync(fd);}
      }
      return store;
    } catch {db.close();throw unavailable();}
  }

  get currency():string {return this.options.currency;}

  #mac(body:string) {
    return createHmac('sha256',this.#secret!).update(JSON.stringify([this.options.purpose ?? 'sigilrail:model-budget:v1',this.options.storeId,this.options.currency,body])).digest();
  }

  #read():State {
    const schema=this.db.prepare('SELECT type, CASE WHEN length(sql)<=1024 THEN sql END AS sql FROM sqlite_schema LIMIT 2').all();
    if(schema.length!==1 || schema[0]?.type!=='table' || schema[0].sql!==ddl) throw unavailable();
    const rows=this.db.prepare('SELECT id, CASE WHEN length(CAST(body AS BLOB)) <= ? THEN body END AS body, CASE WHEN length(mac)=32 THEN mac END AS mac FROM model_budget LIMIT 2').all(snapshotBudget);
    const row=rows[0];
    if(rows.length!==1 || row?.id!==1 || typeof row.body!=='string' || !(row.mac instanceof Uint8Array) ||
      !timingSafeEqual(row.mac,this.#mac(row.body))) throw unavailable();
    const state=stateSchema.parse(JSON.parse(row.body));
    if((!this.#minute && state.minuteWriterV1!==undefined) ||
        (this.#minute?.startedAt!==undefined && state.minuteWriterV1!==this.#minute.writer)) throw unavailable();
    return state;
  }

  #write(s:State):void {
    const body=JSON.stringify(s);
    if(Buffer.byteLength(body)>snapshotBudget) throw unavailable();
    if(this.db.prepare('UPDATE model_budget SET body=?, mac=? WHERE id=1').run(body,this.#mac(body)).changes!==1) throw unavailable();
  }

  #transaction<T>(action:()=>T):T {
    if(!this.#secret) throw unavailable();
    this.check();
    this.db.exec(this.#minute ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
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

  #minuteElapsed():number {
    const window=this.#minute;
    if(window?.startedAt===undefined) throw unavailable();
    const elapsed=Math.floor(performance.now()-window.startedAt);
    if(!millis.safeParse(elapsed).success || elapsed<window.last) throw unavailable();
    return elapsed;
  }

  #minuteNow():number {
    const elapsed=this.#minuteElapsed();
    this.#minute!.last=elapsed;
    return elapsed;
  }

  #minuteOccupied(state:State, elapsed:number):number {
    return state.rows.reduce((total,row)=>{
      if(row.minuteV1?.writer===this.#minute!.writer) {
        if(row.minuteV1.at>elapsed) throw unavailable();
        // The persisted mark is sampled before its transaction commits. Cover
        // the entire bounded dispatch lease and the integer boundary as well.
        return elapsed-row.minuteV1.at<=tokenMinuteMs+MODEL_HUB_MINUTE_DISPATCH_LEASE_MS
          ? total+row.textTokensUpperV1! : total;
      }
      // A prior owner's clock has no comparable origin. Charge its holds for
      // the entire first minute of this exclusive owner's lifetime.
      return elapsed<=tokenMinuteMs ? total+(row.textTokensUpperV1 ?? lifetimeV1LegacyTokenUpper) : total;
    },0);
  }

  #active(id:string) {
    try {return this.readPolicy?.(id) ?? null;}
    catch {return null;} // Unavailable policy must never become authorization.
  }

  #binding(id:string, active:ReturnType<ReadTextBudgetPolicy>, now:number, started:number, reservedAt=now) {
    if(!active || active.attemptId!==id || !scopeId.safeParse(active.actor).success ||
      !scopeId.safeParse(active.revision).success || !millis.safeParse(active.observedAt).success ||
      !millis.safeParse(active.expiresAt).success || active.observedAt>now || active.expiresAt<=now ||
      active.expiresAt-active.observedAt>(this.#minute ? MODEL_HUB_MINUTE_DISPATCH_LEASE_MS : permitLifetime)) return;
    const scopes=scopeBinding(active.scopes);
    if(!scopes || !active.scopes.some(s=>s.id===active.actor)) return;
    const quote=this.#quote(active.terms,now);
    if(!quote || (this.options.purpose===MODEL_HUB_LIFETIME_HOLD_DOMAIN &&
      quote.totalTokenUpper>lifetimeV1LegacyTokenUpper)) return;
    const tokenCap=this.options.maximumReservedTokens;
    const minuteCap=this.options.maximumReservedTokensPerMinute;
    const tokenUpper=tokenCap===undefined && minuteCap===undefined ? undefined : quote.totalTokenUpper;
    const digest=createHash('sha256').update(JSON.stringify([
      'sigilrail:model-budget:text-policy:v1',id,reservedAt,active.actor,active.revision,scopes,quote.commitment,
      ...(tokenCap===undefined ? [] : ['lifetime-token-upper-v1',tokenCap,tokenUpper]),
      ...(minuteCap===undefined ? [] : ['minute-token-upper-v1',minuteCap,tokenUpper,this.#minute!.writer]),
    ])).digest('hex');
    const expiresAt=Math.min(active.expiresAt,quote.expiresAt);
    const guard:TextGuard={digest,reservedAt,observedAt:active.observedAt,expiresAt,monotonicEnd:started+(expiresAt-now)};
    return {guard,quote,scopes,tokenUpper};
  }

  reserve(id:string, maximum:bigint, scopes:readonly ModelBudgetScope[], expiresAt?:number):ModelBudgetReservation {
    if(this.options.purpose===MODEL_HUB_LIFETIME_HOLD_DOMAIN ||
       !validAmount(maximum) || (expiresAt!==undefined && !millis.safeParse(expiresAt).success))
      throw new Error('Invalid model budget reservation');
    return this.#reserve(id,scopes,{maximum,expiresAt});
  }

  /** Quote and reserve against an independently resolved current text policy. */
  reserveText(id:string, terms:TextBudgetTerms, scopes:readonly ModelBudgetScope[]):TextReservation {
    return this.#reserve(id,scopes,{terms});
  }

  #reserve(id:string, scopes:readonly ModelBudgetScope[], request:{maximum:bigint; expiresAt?:number}):ModelBudgetReservation;
  #reserve(id:string, scopes:readonly ModelBudgetScope[], request:{terms:TextBudgetTerms}):TextReservation;
  #reserve(id:string, scopes:readonly ModelBudgetScope[], request:{maximum:bigint; expiresAt?:number}|{terms:TextBudgetTerms}):TextReservation {
    const requestedScopes=scopeBinding(scopes);
    if(!attemptId.safeParse(id).success || !requestedScopes) throw new Error('Invalid model budget reservation');
    return this.#transaction(()=>{
      const s=this.#read();
      if(s.rows.some(r=>r.id===id)) return {kind:'duplicate'};
      if(quarantined(s)) return {kind:'denied',reason:s.rows.some(r=>r.phase==='mismatch')?'mismatch':'overrun'};
      if(s.rows.length>=maxEntries) return {kind:'denied',reason:'capacity'};
      const started=performance.now();
      const active='terms' in request ? this.#active(id) : null;
      const now=millis.parse(this.clock());
      if(now<s.floor) throw unavailable();
      const quote='terms' in request ? this.#quote(request.terms,now) : request;
      if(!quote) {
        if(now>s.floor) {s.floor=now;this.#write(s);}
        return {kind:'denied',reason:'unpriced'};
      }
      let guard:TextGuard|undefined;
      let tokenUpper:number|undefined;
      if('commitment' in quote) {
        const current=this.#binding(id,active,now,started);
        if(!current || current.quote.commitment!==quote.commitment || current.scopes!==requestedScopes ||
          scopeBinding(scopes)!==requestedScopes || performance.now()>=current.guard.monotonicEnd) {
          if(now>s.floor) {s.floor=now;this.#write(s);}
          return {kind:'denied',reason:'policy'};
        }
        guard=current.guard;
        tokenUpper=current.tokenUpper;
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
      // Rows and both ceilings are checked under the same writer lock. Legacy
      // or cap-off holds consume the full v1 bound, including unknown outcomes.
      const tokenCap=this.options.maximumReservedTokens;
      const tokenDenied=tokenCap!==undefined && (tokenUpper===undefined ||
        s.rows.reduce((sum,row)=>sum+(row.textTokensUpperV1 ?? lifetimeV1LegacyTokenUpper),tokenUpper)>tokenCap);
      const minuteCap=this.options.maximumReservedTokensPerMinute;
      const minuteAt=minuteCap===undefined ? undefined : this.#minuteNow();
      const minuteDenied=minuteCap!==undefined && (tokenUpper===undefined ||
        this.#minuteOccupied(s,minuteAt!)+tokenUpper>minuteCap);
      if(denied || tokenDenied || minuteDenied) {
        if(now>s.floor) {s.floor=now;this.#write(s);}
        return {kind:'denied',reason:denied ? 'limit' : tokenDenied ? 'token-limit' : 'token-minute-limit'};
      }
      s.floor=now;
      s.rows.push({id,at:now,scopes:scopes.map(x=>x.id),maximum:String(maximum),phase:'reserved',actual:null,mismatch:null,
        ...('commitment' in quote ? {textQuoteV1:quote.commitment,textPolicyV1:guard!.digest} : {}),
        ...(tokenUpper===undefined ? {} : {textTokensUpperV1:tokenUpper}),
        ...(minuteAt===undefined ? {} : {minuteV1:{writer:this.#minute!.writer,at:minuteAt}})});
      this.#write(s);
      let attempted=false;
      return {kind:'admitted',warnings,permit:Object.freeze({
        markDispatch:()=>{
          if(attempted) return false;
          attempted=true;
          return this.#markDispatch(id,expiresAt,guard);
        },
        cancelBeforeDispatch:()=>this.#cancelBeforeDispatch(id,guard),
      })};
    });
  }

  /**
   * Commits the point of no refund. Call only on the reservation returned to the original request,
   * immediately before dispatch; duplicate/recovered requests must not enter this method.
   */
  #markDispatch(id:string,expiresAt?:number,guard?:TextGuard):boolean {
    return this.#transaction(()=>{
      const s=this.#read(), row=s.rows.find(r=>r.id===id);
      // Resolve by server attempt, not by echoing the original terms. Sample wall
      // time after the read. A renewal can never extend the original permit.
      const started=performance.now();
      const active=guard && row?.phase==='reserved' ? this.#active(id) : null;
      const now=millis.parse(this.clock());
      if(now<s.floor) throw unavailable();
      const current=this.#binding(id,active,now,started,row?.at);
      const matched=guard
        ? current && row?.at===guard.reservedAt && row.textPolicyV1===guard.digest && current.guard.digest===guard.digest &&
          row.textQuoteV1===current.quote.commitment && BigInt(row.maximum)===current.quote.maximum &&
          row.textTokensUpperV1===current.tokenUpper &&
          current.guard.observedAt>=guard.observedAt && now<guard.expiresAt &&
          performance.now()<Math.min(current.guard.monotonicEnd,guard.monotonicEnd)
        : row?.textQuoteV1===undefined;
      if(!matched || row?.phase!=='reserved' || quarantined(s) || now-row.at>permitLifetime || (expiresAt!==undefined && now>=expiresAt) ||
        periods.some(period=>period!=='lifetime' && startOf(row.at,period)!==startOf(now,period))) {
        if(now>s.floor) {s.floor=now;this.#write(s);}
        return false;
      }
      if(this.#minute) {
        const at=this.#minuteNow();
        if(!row.minuteV1 || row.minuteV1.writer!==this.#minute.writer ||
          at-row.minuteV1.at>tokenMinuteMs ||
          this.#minuteOccupied(s,at)>this.options.maximumReservedTokensPerMinute!) return false;
        // Age the reservation from the local dispatch commitment, not enqueue
        // time or eventual provider response. Lifetime holds are unaffected.
        row.minuteV1.at=at;
      }
      s.floor=now;
      row.phase='dispatched';
      this.#write(s);
      return true;
    });
  }

  /** Only a reservation that never committed dispatch can be released without provider usage. */
  #cancelBeforeDispatch(id:string,guard?:TextGuard):boolean {
    if(this.options.purpose===MODEL_HUB_LIFETIME_HOLD_DOMAIN) return false;
    return this.#transaction(()=>{
      const s=this.#read(), row=s.rows.find(r=>r.id===id);
      if(row?.phase!=='reserved' || row.textPolicyV1!==guard?.digest || (guard && row.at!==guard.reservedAt) ||
        (!guard && row.textQuoteV1!==undefined)) return false;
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
    if(this.options.purpose===MODEL_HUB_LIFETIME_HOLD_DOMAIN) return 'conflict';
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

  /** Deployment-only aggregate from the same authenticated state used for admission. No ledger writes. */
  summarizeLifetimeHolds():Readonly<{
    recordedHolds:number; reserved:bigint; reservedTokenUpper:number;
    rollingMinuteTokens:Readonly<{maximum:number; reservedUpperBound:number; remaining:number}>|null;
  }> {
    if(this.options.purpose!==MODEL_HUB_LIFETIME_HOLD_DOMAIN) throw unavailable();
    const scope='hub-lifetime:'+this.options.storeId;
    return this.#transaction(()=>{
      const snapshot=this.#read();
      const {rows}=snapshot;
      let reserved=0n, reservedTokenUpper=0;
      for(const row of rows) {
        if(row.scopes.length!==1 || row.scopes[0]!==scope ||
          (row.phase!=='reserved' && row.phase!=='dispatched')) throw unavailable();
        reserved+=occupied(row);
        reservedTokenUpper+=row.textTokensUpperV1 ?? lifetimeV1LegacyTokenUpper;
      }
      const minuteCap=this.options.maximumReservedTokensPerMinute;
      // Use exactly the admission window (including previous-writer holds and
      // the dispatch lease). Observation does not advance the admission clock.
      const currentMinute=minuteCap===undefined ? null : this.#minuteOccupied(snapshot,this.#minuteElapsed());
      const rollingMinuteTokens=currentMinute===null ? null : Object.freeze({
        maximum:minuteCap!,reservedUpperBound:currentMinute,remaining:Math.max(0,minuteCap!-currentMinute),
      });
      return Object.freeze({recordedHolds:rows.length,reserved,reservedTokenUpper,rollingMinuteTokens});
    });
  }

  /** Internal audit lookup. Caller supplies an already-authorized tenant-qualified scope. */
  inspect(id:string, authorizedScope:string):Readonly<{
    phase:Row['phase']; at:number; amountHeld:bigint; maximum:bigint; actual:bigint|null; mismatch:ModelBudgetMismatch|null; reservedTokenUpper?:number;
  }> | undefined {
    if(!attemptId.safeParse(id).success || !scopeId.safeParse(authorizedScope).success) return undefined;
    return this.#transaction(()=>{
      const row=this.#read().rows.find(r=>r.id===id && r.scopes.includes(authorizedScope));
      return row && Object.freeze({phase:row.phase,at:row.at,amountHeld:occupied(row),maximum:BigInt(row.maximum),
        actual:row.actual===null?null:BigInt(row.actual),mismatch:row.mismatch,
        ...(row.textTokensUpperV1===undefined ? {} : {reservedTokenUpper:row.textTokensUpperV1})});
    });
  }

  close():void {
    if(!this.#secret) return;
    this.#secret=undefined;
    this.db.close();
  }
}
