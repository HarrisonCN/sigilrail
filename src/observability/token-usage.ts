/** Read-only token observations, never a billing or authorization ledger. */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { modelPrice, type CostsConfig } from '../costs/index.js';
import { textTokenBreakdown } from '../costs/model-pricing.js';
import { normalizeTokenUsage } from './token-normalize.js';
import type { ProxyResponse } from '../utils/types.js';

export const tokenFormats = ['openai-chat', 'openai-responses', 'anthropic', 'gemini', 'ollama', 'mcp', 'otel'] as const;
export type TokenFormat = typeof tokenFormats[number];
export const tokenLabel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/@#+()-]{0,127}$/);
export const TokenIntelligenceSchema = z.object({
  enabled: z.boolean().default(false),
  retentionDays: z.number().int().min(1).max(30).default(30),
  maxEvents: z.number().int().min(64).max(10000).default(10000),
  sqlitePath: z.string().min(1).max(512).optional(),
  acceptAgentEvents: z.boolean().default(false),
  servers: z.record(tokenLabel, z.object({ provider: tokenLabel, format: z.enum(tokenFormats) }).strict()).optional(),
}).strict();
export type TokenIntelligenceConfig = z.input<typeof TokenIntelligenceSchema>;

export const tokenFields = ['inputTokens','outputTokens','totalTokens','reasoningTokens','cachedInputTokens','cacheReadTokens','cacheWriteTokens'] as const;
type Counts = Record<typeof tokenFields[number], number | null>;
const count = z.number().int().min(0).max(1_000_000_000).nullable().default(null);
const SDKEventSchema = z.object({
  schemaVersion: z.literal(1),
  requestId: tokenLabel, attemptId: tokenLabel,
  sessionId: tokenLabel.optional(), taskId: tokenLabel.optional(), traceId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  provider: tokenLabel, requestedModel: tokenLabel.optional(), actualModel: tokenLabel.optional(),
  inputTokens: count, outputTokens: count, totalTokens: count, reasoningTokens: count, cachedInputTokens: count,
  cacheReadTokens: count, cacheWriteTokens: count,
  durationMs: z.number().finite().min(0).max(86_400_000).nullable().default(null),
  status: z.enum(['success','failed','cancelled','timeout']), complete: z.boolean().default(false),
}).strict().refine(e => e.inputTokens === null || e.outputTokens === null || e.totalTokens === null || e.totalTokens === e.inputTokens + e.outputTokens);
export type TokenUsageEvent = Counts & {
  schemaVersion: 1; eventId: string; timestamp: number; tenantId: string | null;
  agentId: string; agentName: string | null; parentAgentId: string | null;
  requestId: string; attemptId: string; sessionId: string | null; taskId: string | null; traceId: string | null;
  provider: string; requestedModel: string | null; actualModel: string | null;
  durationMs: number | null; status: 'success'|'failed'|'cancelled'|'timeout'|'incomplete'|'unknown';
  source: 'mcp'|'sdk'|'model-hub'; provenance: 'Tool Reported'|'Agent Reported'|'Provider Reported'|'Unknown';
  gatewayIdentity?: string; siKeyId?: string | null;
  credentialConnection?: string; invocationSurface?: 'native'|'sdk'|'si-key';
  completeness: 'Complete'|'Incomplete'|'Unknown'; cost: number | null; currency: string | null;
};
type Outcome = 'accepted'|'duplicate'|'conflict'|'full';
const DAY = 86_400_000;
const digest = (v: object): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const obj = (s: unknown): Record<string, unknown> | undefined => s && typeof s === 'object' && !Array.isArray(s) ? s as Record<string, unknown> : undefined;
function label(v: unknown): string | null { return typeof v === 'string' && tokenLabel.safeParse(v).success ? v : null; }
function cleanCounts(raw: Partial<Counts>): Counts {
  return Object.fromEntries(tokenFields.map(k => [k, Number.isInteger(raw[k]) && raw[k]! >= 0 && raw[k]! <= 1_000_000_000 ? raw[k] : null])) as Counts;
}
function completeness(c: Counts, terminal: boolean): TokenUsageEvent['completeness'] {
  return tokenFields.every(k => c[k] === null) ? 'Unknown' : terminal && c.inputTokens !== null && c.outputTokens !== null && c.totalTokens !== null ? 'Complete' : 'Incomplete';
}

export interface TokenFilters {
  tenant?: string; modelHubIdentity?: string; siKeyId?: string; since: number; until: number; agent?: string; provider?: string; model?: string; session?: string;
}
export interface ModelHubUsageObservation {
  attemptId: string; gatewayIdentity: string; siKeyId?: string;
  provider: string; requestedModel: string | null; actualModel: string | null;
  invocationSurface: 'native'|'sdk'|'si-key';
  durationMs: number; status: TokenUsageEvent['status']; counts?: Counts;
}
export const observationId = z.uuid();
const unknownCounts = cleanCounts({});
const modelHubLedgerVersion = 3;

export class TokenUsageLedger {
  private db?: SqliteDatabase;
  private memory = new Map<string,{ hash: string; event: TokenUsageEvent }>();
  private queue: TokenUsageEvent[] = [];
  private drainTimer?: NodeJS.Immediate;
  private closed = false;
  private readonly drops = { queueFull: 0, storeFull: 0, writeFailure: 0, other: 0 };
  private pruning?: NodeJS.Timeout;
  private lastPrune = -Infinity;
  readonly config: z.output<typeof TokenIntelligenceSchema>;
  constructor(config: TokenIntelligenceConfig, path?: string, private readonly now = Date.now, private readonly pricing?: () => CostsConfig | undefined, private readonly captureModelHub = false) {
    this.config = TokenIntelligenceSchema.parse(config);
    if (!path) return;
    const sqlite = loadSqlite();
    if (!sqlite) throw new Error('Token Intelligence SQLite requires node:sqlite');
    mkdirSync(dirname(path), {recursive:true, mode:0o700});
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || (st.mode & 0o077) !== 0 || st.nlink !== 1) throw new Error('Token Intelligence SQLite requires a private regular file');
    } finally { closeSync(fd); }
    const db=new sqlite.DatabaseSync(path);
    try {
      // Do not change the journaling mode or schema of any existing, unrelated database.
      const id=0x53475455;
      const mode=this.config.acceptAgentEvents?2:this.captureModelHub?modelHubLedgerVersion:1;
      const assertFormat=()=>{
        const app=Number(db.prepare('PRAGMA application_id').all()[0]?.application_id);
        const version=Number(db.prepare('PRAGMA user_version').all()[0]?.user_version);
        const populated=db.prepare('SELECT name FROM sqlite_schema LIMIT 1').all().length>0;
        if ((app!==id && (app!==0||version!==0||populated)) || (app===id && (mode===2 ? version!==2 : version!==1 && version!==modelHubLedgerVersion))) {
          throw new Error('Token Intelligence database is not an empty or matching usage store');
        }
      };
      assertFormat();
      db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      db.exec('BEGIN IMMEDIATE');
      try {
        assertFormat();
        // Bump before a Model Hub observation can be written. Older binaries
        // must not open a mixed store without the per-identity read filter.
        const existing=Number(db.prepare('PRAGMA user_version').all()[0]?.user_version);
        db.exec(`PRAGMA application_id=${id}; PRAGMA user_version=${Math.max(existing,mode)};
          CREATE TABLE IF NOT EXISTS token_usage_v1(event_id TEXT PRIMARY KEY, ts INTEGER NOT NULL, tenant TEXT, hash TEXT NOT NULL, metadata TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS token_usage_v1_time ON token_usage_v1(ts);
          CREATE INDEX IF NOT EXISTS token_usage_v1_tenant_time ON token_usage_v1(tenant,ts);`);
        db.exec('COMMIT');
      } catch(error) { db.exec('ROLLBACK'); throw error; }
      this.db=db;
    } catch (error) { db.close(); throw error; }
    this.pruning = setInterval(() => {
      try { this.db?.prepare('DELETE FROM token_usage_v1 WHERE ts < ?').run(this.now()-this.config.retentionDays*DAY); }
      catch { /* Another writer holds SQLite; retry next tick. Reads always apply retention. */ }
    },60_000).unref();
  }

  get storage(): 'sqlite'|'memory' { return this.db ? 'sqlite' : 'memory'; }
  /** Local to this ledger lifetime, never scoped to a query or a tenant. */
  get localDropped(): number {
    const {queueFull,storeFull,writeFailure,other} = this.drops;
    return queueFull + storeFull + writeFailure + other;
  }
  get localDropReasons() { return {...this.drops}; }
  noteDrop(): void { this.drops.other++; }

  private estimated(c: Counts, model: string|null): Pick<TokenUsageEvent,'cost'|'currency'> {
    const cfg=this.pricing?.(), p=model ? modelPrice(cfg,model) : undefined;
    if (!p || c.inputTokens===null || c.outputTokens===null || c.totalTokens===null
      || c.cachedInputTokens || c.cacheReadTokens || c.cacheWriteTokens) return {cost:null,currency:null};
    const amount=c.inputTokens/1000*p.input+c.outputTokens/1000*p.output;
    return Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000_000
      ? {cost:Math.round(amount*1e6)/1e6,currency:cfg?.currency??'USD'} : {cost:null,currency:null};
  }

  ingest(body: unknown, principal: { tenant: string; agent: string }): Outcome | 'invalid' {
    const p = SDKEventSchema.safeParse(body);
    if (!this.config.acceptAgentEvents || !p.success || !label(principal.agent) || !label(principal.tenant)) return 'invalid';
    const v = p.data;
    const counts = cleanCounts({...v, totalTokens: v.totalTokens ?? (v.inputTokens === null || v.outputTokens === null ? null : v.inputTokens + v.outputTokens)});
    if ((counts.reasoningTokens !== null && counts.outputTokens !== null && counts.reasoningTokens > counts.outputTokens)
      || (counts.cachedInputTokens !== null && counts.inputTokens !== null && counts.cachedInputTokens > counts.inputTokens)
      || (counts.inputTokens !== null && (counts.cacheReadTokens ?? 0) + (counts.cacheWriteTokens ?? 0) > counts.inputTokens)) return 'invalid';
    const eventId = digest(['sdk',principal.tenant,principal.agent,v.requestId,v.attemptId]);
    return this.insert([{schemaVersion:1,eventId,timestamp:this.now(),tenantId:principal.tenant,agentId:principal.agent,agentName:null,parentAgentId:null,
      requestId:v.requestId,attemptId:v.attemptId,sessionId:v.sessionId??null,taskId:v.taskId??null,traceId:v.traceId??null,
      provider:v.provider,requestedModel:v.requestedModel??null,actualModel:v.actualModel??null,durationMs:v.durationMs,status:v.status,
      source:'sdk',provenance:'Agent Reported',completeness:completeness(counts,v.complete),...this.estimated(counts,v.actualModel??null),...counts}])[0]!;
  }

  /** Called only after real upstream activity, not for gateway cache hits or plugin presets. */
  observe(input: {server: string; tenant?: string; agent: string; parent?: string}, result: ProxyResponse): void {
    if (this.closed || this.config.acceptAgentEvents || !label(input.agent)) return;
    const servers=this.config.servers;
    const configured = servers && Object.hasOwn(servers,input.server) ? servers[input.server] : undefined;
    const payload = obj(result.result ?? result.error?.data);
    const meta = obj(payload?._meta);
    const usage = obj(meta?.usage ?? meta?.['llm/usage'] ?? payload?.usage ?? obj(payload?.structuredContent)?.usage ?? (configured ? payload?.usageMetadata : undefined));
    if (!configured && !usage) return;
    const counts = cleanCounts(normalizeTokenUsage(configured?.format ?? 'mcp', usage ?? (configured?.format === 'ollama' ? payload : undefined)));
    if (this.queue.length >= 256) { this.drops.queueFull++; return; }
    const eventId = randomUUID();
    const model = label(usage?.model ?? (configured ? payload?.model ?? payload?.modelVersion : undefined));
    this.queue.push({schemaVersion:1,eventId,timestamp:this.now(),tenantId:label(input.tenant),agentId:input.agent,agentName:null,parentAgentId:label(input.parent),
      requestId:eventId,attemptId:'1',sessionId:null,taskId:null,traceId:null,provider:configured?.provider??'unknown',
      requestedModel:null,actualModel:model,
      durationMs:Number.isFinite(result.durationMs) && result.durationMs >= 0 ? result.durationMs : null,status:result.success?'success':'failed',
      source:'mcp',provenance:'Tool Reported',completeness:completeness(counts,result.success),...this.estimated(counts,model),...counts});
    if (!this.drainTimer) this.drainTimer = setImmediate(() => this.drain()).unref();
  }

  /** Trusted Gateway dispatch only, not the SDK ingestion or billing surface. */
  observeModelHub(input: ModelHubUsageObservation): void {
    if (this.closed || !this.captureModelHub || this.config.acceptAgentEvents) return;
    if (!observationId.safeParse(input.attemptId).success || !label(input.gatewayIdentity) ||
      !label(input.provider) || (input.siKeyId !== undefined && !observationId.safeParse(input.siKeyId).success)) {
      this.noteDrop(); return;
    }
    if (this.queue.length >= 256) { this.drops.queueFull++; return; }
    const counts = input.counts ? cleanCounts(input.counts) : unknownCounts;
    const complete = completeness(counts,input.status==='success');
    this.queue.push({
      schemaVersion:1, eventId:input.attemptId,timestamp:this.now(),tenantId:null,
      agentId:input.gatewayIdentity,agentName:null,parentAgentId:null,
      gatewayIdentity:input.gatewayIdentity,siKeyId:input.siKeyId??null,
      credentialConnection:input.provider+':default',invocationSurface:input.invocationSurface,
      requestId:input.attemptId,attemptId:input.attemptId,sessionId:null,taskId:null,traceId:null,
      provider:input.provider,requestedModel:label(input.requestedModel),actualModel:label(input.actualModel),
      durationMs:Number.isFinite(input.durationMs) && input.durationMs>=0 && input.durationMs<=DAY ? input.durationMs : null,
      status:input.status,source:'model-hub',provenance:complete==='Unknown'?'Unknown':'Provider Reported',
      completeness:complete,cost:null,currency:null,...counts,
    });
    if (!this.drainTimer) this.drainTimer=setImmediate(()=>this.drain()).unref();
  }

  private drain(): void {
    this.drainTimer = undefined;
    const items = this.queue.splice(0,32);
    try {
      for (const outcome of this.insert(items)) {
        if (outcome === 'full') this.drops.storeFull++;
        else if (outcome === 'conflict') this.noteDrop();
      }
    } catch {
      // The write failed for the batch. Count observations, not exceptions.
      this.drops.writeFailure += items.length;
    }
    if (this.queue.length) this.drainTimer=setImmediate(()=>this.drain()).unref();
  }

  private insert(events: TokenUsageEvent[]): Outcome[] {
    if (!events.length) return [];
    if (this.closed) return events.map(()=>'full');
    const before = this.now() - this.config.retentionDays * DAY;
    const db = this.db;
    const hashEvent = ({timestamp: _timestamp, cost: _cost, currency: _currency, ...e}: TokenUsageEvent) => digest(e);
    if (!db) {
      if (before - this.lastPrune >= 60_000 || this.memory.size >= this.config.maxEvents) {
        this.lastPrune=before;
        for (const [k,v] of this.memory) if(v.event.timestamp<before)this.memory.delete(k);
      }
      return events.map(event => {
        const hash=hashEvent(event), old=this.memory.get(event.eventId);
        if (old) return old.hash===hash?'duplicate':'conflict';
        if (this.memory.size>=this.config.maxEvents) return 'full';
        this.memory.set(event.eventId,{hash,event}); return 'accepted';
      });
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM token_usage_v1 WHERE ts < ?').run(before);
      let stored=Number(db.prepare('SELECT count(*) AS n FROM token_usage_v1').all()[0]?.n);
      const old=db.prepare('SELECT hash FROM token_usage_v1 WHERE event_id = ?');
      const put=db.prepare('INSERT INTO token_usage_v1 (event_id,ts,tenant,hash,metadata) VALUES (?,?,?,?,?)');
      const result=events.map((event): Outcome => {
        const hash=hashEvent(event), record=old.all(event.eventId)[0];
        if (record) return record.hash===hash?'duplicate':'conflict';
        if (stored>=this.config.maxEvents) return 'full';
        put.run(event.eventId,event.timestamp,event.tenantId,hash,JSON.stringify(event));
        stored++; return 'accepted';
      });
      db.exec('COMMIT');
      return result;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  query(q: TokenFilters): TokenUsageEvent[] {
    const since=Math.max(q.since,this.now()-this.config.retentionDays*DAY);
    const d=this.db;
    const rows=d ? (q.tenant===undefined
      ? d.prepare(`SELECT metadata FROM token_usage_v1 WHERE ts >= ? AND ts < ? AND
        (json_extract(metadata,'$.source') IS NOT 'model-hub' OR json_extract(metadata,'$.gatewayIdentity') = ?)
        ORDER BY ts,event_id LIMIT 10000`).all(since,q.until,q.modelHubIdentity??null)
      : d.prepare('SELECT metadata FROM token_usage_v1 WHERE tenant = ? AND ts >= ? AND ts < ? ORDER BY ts,event_id LIMIT 10000').all(q.tenant,since,q.until)
    ).map(v=>JSON.parse(String(v.metadata)) as TokenUsageEvent) : [...this.memory.values()].map(v=>v.event);
    return rows.filter(e=>e.timestamp>=since && e.timestamp<q.until && (q.tenant===undefined||e.tenantId===q.tenant)
      && (e.source!=='model-hub' || (q.tenant===undefined && !!q.modelHubIdentity && e.gatewayIdentity===q.modelHubIdentity))
      && (q.siKeyId===undefined || (e.source==='model-hub' && e.tenantId===null &&
        e.agentId===q.modelHubIdentity && e.invocationSurface==='si-key' && e.siKeyId===q.siKeyId))
      && (!q.agent||e.agentId===q.agent) && (!q.provider||e.provider===q.provider)
      && (!q.model||e.actualModel===q.model) && (!q.session||e.sessionId===q.session))
      .sort((a,b)=>b.timestamp-a.timestamp || (a.eventId>b.eventId?-1:a.eventId<b.eventId?1:0));
  }
  close(): void {
    while (this.queue.length) { if(this.drainTimer)clearImmediate(this.drainTimer); this.drain(); }
    this.closed=true;
    if(this.pruning) clearInterval(this.pruning);
    this.db?.close();
    this.db=undefined;
  }
}

// Read-side only. Each grouping is a projection of the same observations,
// never a set of additional charges. Keep a missing count distinct from zero.
type HubSubtotal = {
  key: string; events: number; complete: number; incomplete: number; unknown: number;
  lastObservedAt: number; totals: Counts;
};
function addHubObservation(groups: Map<string, HubSubtotal>, key: string, event: TokenUsageEvent) {
  let group = groups.get(key);
  if (!group) {
    group = {key, events:0, complete:0, incomplete:0, unknown:0, lastObservedAt:event.timestamp, totals:{...unknownCounts}};
    groups.set(key,group);
  }
  group.events++;
  group.lastObservedAt = Math.max(group.lastObservedAt,event.timestamp);
  if (event.completeness === 'Complete') group.complete++;
  else if (event.completeness === 'Incomplete') group.incomplete++;
  else group.unknown++;
  for (const field of tokenFields) {
    const value = event[field];
    if (value !== null) group.totals[field] = (group.totals[field] ?? 0) + value;
  }
}
function topHubGroups(groups: Map<string, HubSubtotal>) {
  const rows = [...groups.values()].sort((a,b) =>
    (b.totals.totalTokens ?? -1) - (a.totals.totalTokens ?? -1) || a.key.localeCompare(b.key)).slice(0,25);
  return {rows, omittedGroups:groups.size - rows.length};
}

// Classify each retained observation once, before grouping. Totals alone
// cannot establish a matching model or recover omitted per-attempt details.
function textUsageEvidence(e:TokenUsageEvent) {
  if (e.status!=='success') return 'notSuccessful';
  if (!e.actualModel || e.actualModel!==e.requestedModel) return 'modelUnconfirmed';
  if (e.provenance!=='Provider Reported' || e.completeness!=='Complete') return 'unclassifiedCounts';
  return textTokenBreakdown(e);
}

export function summarizeTokens(events: TokenUsageEvent[], range: TokenFilters) {
  const sums = Object.fromEntries(tokenFields.map(k=>[k,null])) as Counts;
  const breakdown = {agents:new Map<string,number|null>(),models:new Map<string,number|null>(),providers:new Map<string,number|null>(),sessions:new Map<string,number|null>()};
  const add = (a:number|null,b:number|null) => b===null?a:(a??0)+b;
  const tally = (m:Map<string,number|null>, key:string, v:number|null) => m.set(key,add(m.get(key)??null,v));
  const span = range.until-range.since, width=span<=6*3_600_000 ? 300_000 : span<=2*DAY ? 3_600_000 : DAY;
  const points=new Map<number,number|null>();
  for(let t=Math.floor(range.since/width)*width;t<range.until;t+=width) points.set(t,null);
  const provenance=new Set<string>();
  let complete=0, incomplete=0, unknown=0;
  const costs=new Map<string,number>();
  const hub = range.tenant === undefined && range.modelHubIdentity ? {
    textUsageCoverage:{notSuccessful:0,modelUnconfirmed:0,unclassifiedCounts:0,missingInputDetail:0,
      missingOutputDetail:0,missingBothDetails:0,allClassesReported:0},
    siKeys:new Map<string,HubSubtotal>(), connections:new Map<string,HubSubtotal>(), surfaces:new Map<string,HubSubtotal>(),
  } : undefined;
  for(const e of events) {
    if (hub && e.source === 'model-hub' && e.gatewayIdentity === range.modelHubIdentity && e.tenantId === null) {
      hub.textUsageCoverage[textUsageEvidence(e)]++;
      if (e.invocationSurface === 'si-key' && e.siKeyId) addHubObservation(hub.siKeys,e.siKeyId,e);
      if (e.credentialConnection) addHubObservation(hub.connections,e.credentialConnection,e);
      if (e.invocationSurface) addHubObservation(hub.surfaces,e.invocationSurface,e);
    }
    for(const k of tokenFields) sums[k]=add(sums[k],e[k]);
    tally(breakdown.agents,e.agentId,e.totalTokens); tally(breakdown.models,e.actualModel??'(unknown)',e.totalTokens);
    tally(breakdown.providers,e.provider,e.totalTokens); tally(breakdown.sessions,e.sessionId??'(unknown)',e.totalTokens);
    const start=Math.floor(e.timestamp/width)*width;
    points.set(start,add(points.get(start)??null,e.totalTokens));
    provenance.add(e.provenance);
    if (e.currency && e.cost!==null) costs.set(e.currency,(costs.get(e.currency)??0)+e.cost);
    if (e.completeness==='Complete') complete++; else if(e.completeness==='Incomplete') incomplete++; else unknown++;
  }
  const top=(m:Map<string,number|null>)=>[...m].sort((a,b)=>(b[1]??-1)-(a[1]??-1)||a[0].localeCompare(b[0])).slice(0,25).map(([key,tokens])=>({key,tokens}));
  return {events:events.length,complete,incomplete,unknown,coverage:'bounded-observed-only' as const,totals:sums,
    ...(hub && hub.surfaces.size ? {modelHub:{
      textUsageCoverage:hub.textUsageCoverage,
      siKeys:topHubGroups(hub.siKeys), connections:topHubGroups(hub.connections), surfaces:topHubGroups(hub.surfaces),
    }} : {}),
    breakdown:{agents:top(breakdown.agents),models:top(breakdown.models),providers:top(breakdown.providers),sessions:top(breakdown.sessions)},
    buckets:[...points].sort((a,b)=>a[0]-b[0]).map(([start,tokens])=>({start,tokens})),
    estimatedCost:costs.size===1?[...costs.values()][0]!:null,currency:costs.size===1?[...costs.keys()][0]!:null,provenance:[...provenance].sort()};
}
