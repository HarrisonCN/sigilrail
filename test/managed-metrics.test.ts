import { randomBytes } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedMetricsStore } from '../src/config/managed-metrics.js';
import { Gateway } from '../src/gateway/index.js';
import { loadSqlite } from '../src/monitor/audit.js';
import type { GatewayConfig } from '../src/utils/types.js';

describe.skipIf(process.platform==='win32' || !loadSqlite())('delegated, durable Prometheus setting',()=>{
  let dir:string,file:string,key:string, gateway:Gateway|undefined;
  const cfg:GatewayConfig={host:'127.0.0.1',port:0,logLevel:'error',servers:[],
    controlPlane:{configApi:true},auth:{strategy:'api-key',
      apiKeys:[{name:'operator',key:'test-operator'},{name:'restricted',key:'test-restricted',tools:['demo']}],
      protect:{metrics:true}}};
  beforeEach(()=>{
    dir=mkdtempSync(join(tmpdir(),'managed-metrics-')); file=join(dir,'metrics.sqlite');
    key=randomBytes(32).toString('base64url');
    vi.stubEnv('SIGILRAIL_MANAGED_METRICS_KEY',key);
    ManagedMetricsStore.open(file,true).close();
  });
  afterEach(async()=>{
    await gateway?.stop(); gateway=undefined;
    vi.unstubAllEnvs(); rmSync(dir,{recursive:true,force:true});
  });
  async function start(extra:Partial<GatewayConfig>={}){
    gateway=new Gateway({...cfg,...extra},{managedMetricsFile:file});
    await gateway.start();
    return 'http://127.0.0.1:'+gateway.address()!.port;
  }
  const api=(base:string,path='',body?:unknown,auth='test-operator')=>fetch(base+'/api/v1/admin/feature-control'+path,
    {headers:{Authorization:'Bearer '+auth,...body?{'Content-Type':'application/json'}:{}},
      ...body?{method:'POST',body:JSON.stringify(body)}:{}});
  const read=async(base:string)=>(await api(base)).json();
  const scrape=(base:string,auth='test-operator')=>fetch(base+'/metrics',{headers:{Authorization:'Bearer '+auth}});
  const change=(revision:string,enabled=true)=>({revision,enabled,feature:'prometheus-export'});
  const metrics=(x:{id:string})=>x.id==='prometheus-export';

  it('previews, persists atomically, enforces CAS and authentication, restarts and rolls back by revision',async()=>{
    let base=await start();
    const before=await read(base);
    expect(before.managed).toMatchObject({revision:0,health:'ready'});
    expect((await (await api(base,'/preview',change(before.revision))).json())).toMatchObject({persistent:true,from:false,to:true});
    expect((await scrape(base)).status).toBe(404);
    expect((await api(base,'/apply',change(before.revision),'test-restricted')).status).toBe(403);
    const results=await Promise.all([api(base,'/apply',change(before.revision)),api(base,'/apply',change(before.revision))]);
    expect(results.map(x=>x.status).sort()).toEqual([200,409]);
    expect((await scrape(base)).status).toBe(200);
    expect((await scrape(base,'wrong')).status).toBe(401);
    expect((await fetch(base+'/metrics',{headers:{Authorization:'Bearer test-operator',Origin:'https://outside.invalid'}})).status).toBe(404);
    const applied=await read(base);
    expect(applied.runtimeGeneration).toBe(before.runtimeGeneration);
    expect(applied.features.find(metrics)).toMatchObject({source:'managed-store',persisted:true,effective:true});
    await gateway!.stop();
    base=await start();
    expect((await api(base,'/apply',change(applied.revision,false))).status).toBe(409);
    expect((await scrape(base)).status).toBe(200);
    const current=await read(base);
    expect(current.managed.revision).toBe(1);
    expect((await api(base,'/apply',change(current.revision,false))).status).toBe(200);
    expect((await scrape(base)).status).toBe(404);
    const {history}=await (await api(base,'/history')).json();
    expect(history.map((x:{enabled:boolean})=>x.enabled)).toEqual([false,true,false]);
    expect(history[1].actor).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(history)).not.toContain('test-operator');
    expect((await api(base,'/history',undefined,'test-restricted')).status).toBe(403);
  });

  it('restores a retained setting as a fresh revision without bypassing ownership, CAS or access',async()=>{
    let base=await start();
    const before=await read(base);
    expect(before.managed.restorable).toEqual([]);
    expect((await api(base,'/apply',change(before.revision))).status).toBe(200);
    const current=await read(base);
    const restore={feature:'prometheus-export',revision:current.revision,restoreRevision:0};
    expect(current.managed.restorable).toMatchObject([{revision:0,enabled:false}]);
    expect(current.managed.restorable[0]).not.toHaveProperty('actor');
    expect((await api(base,'/preview',{...restore,restoreRevision:999})).status).toBe(409);
    expect((await api(base,'/apply',{...restore,enabled:true})).status).toBe(400);
    expect((await api(base,'/apply',restore,'test-restricted')).status).toBe(403);
    expect((await (await api(base,'/preview',restore)).json())).toMatchObject({from:true,to:false,restoreRevision:0,persistent:true});
    expect((await scrape(base)).status).toBe(200);
    const outcomes=await Promise.all([api(base,'/apply',restore),api(base,'/apply',restore)]);
    expect(outcomes.map(x=>x.status).sort()).toEqual([200,409]);
    expect((await read(base)).managed.revision).toBe(2);
    expect((await scrape(base)).status).toBe(404);
    await gateway!.stop();
    base=await start();
    expect((await scrape(base)).status).toBe(404);
    const next=await read(base);
    expect(next.managed).toMatchObject({revision:2,restorable:[{revision:1,enabled:true}]});
    expect((await api(base,'/apply',restore)).status).toBe(409);
    await gateway!.reload({...cfg,monitor:{prometheus:false}});
    const deployment=await read(base);
    expect(deployment.managed).not.toHaveProperty('restorable');
    expect((await api(base,'/apply',{...restore,revision:deployment.revision,restoreRevision:1})).status).toBe(409);
  });

  it('keeps deployment monitor, GitOps and security policy authoritative even with a retained enabled setting',async()=>{
    const store=ManagedMetricsStore.open(file);
    try { expect(store.set(0,true,'owner')).toBe(true); } finally {store.close();}
    const base=await start();
    expect((await scrape(base)).status).toBe(200);
    const fault=()=>{throw new Error('injected reload failure');};
    gateway!.faults={'commit:final':fault};
    await expect(gateway!.reload({...cfg,monitor:{prometheus:false}})).rejects.toThrow('injected');
    expect((await scrape(base)).status).toBe(200);
    gateway!.faults=undefined;
    await gateway!.reload({...cfg,monitor:{prometheus:false}});
    const state=await read(base);
    expect(state.features.find(metrics)).toMatchObject({source:'deployment',persisted:true,effective:false,action:'none'});
    expect((await api(base,'/apply',change(state.revision))).status).toBe(409);
    expect((await scrape(base)).status).toBe(404);
    await gateway!.reload({...cfg,auth:{...cfg.auth!,protect:{metrics:false}}});
    expect((await scrape(base,'wrong')).status).toBe(404);
    await gateway!.stop();
    const gitops=await start({controlPlane:{configApi:true,gitops:{enforce:true}}});
    expect((await scrape(gitops)).status).toBe(404);
    expect((await read(gitops)).features.find(metrics)).toMatchObject({action:'none',reason:'gitops-managed'});
  });

  it('refuses second writers, truncation, wrong keys and tampering rather than trusting a replacement',async()=>{
    const store=ManagedMetricsStore.open(file);
    try {
      expect(()=>ManagedMetricsStore.open(file)).toThrow('unavailable');
      expect(()=>ManagedMetricsStore.open(file,true)).toThrow('unavailable');
      expect(store.set(9,true,'operator')).toBe(false);
      for(let i=0;i<70;i++) expect(store.set(i,i%2===0,'operator')).toBe(true);
      expect(store.history).toHaveLength(64);
    } finally {store.close();}
    vi.stubEnv('SIGILRAIL_MANAGED_METRICS_KEY',randomBytes(32).toString('base64url'));
    expect(()=>ManagedMetricsStore.open(file)).toThrow('unavailable');
    vi.stubEnv('SIGILRAIL_MANAGED_METRICS_KEY',key);
    const db=new (loadSqlite()!.DatabaseSync)(file);
    try { db.exec("UPDATE managed_metrics SET mac=zeroblob(32)"); } finally {db.close();}
    expect(()=>ManagedMetricsStore.open(file)).toThrow('unavailable');
    writeFileSync(file,'incomplete write');
    expect(()=>ManagedMetricsStore.open(file)).toThrow('unavailable');
  });

  it('requires explicit private-path and key provisioning and rejects an unexpected store format',()=>{
    expect(()=>ManagedMetricsStore.open('relative.sqlite')).toThrow('unavailable');
    const alias=join(dir,'alias.sqlite');
    symlinkSync(file,alias);
    expect(()=>ManagedMetricsStore.open(alias)).toThrow('unavailable');
    vi.stubEnv('SIGILRAIL_MANAGED_METRICS_KEY',undefined);
    expect(()=>ManagedMetricsStore.open(file)).toThrow('unavailable');
    vi.stubEnv('SIGILRAIL_MANAGED_METRICS_KEY','A'.repeat(42)+'B');
    expect(()=>ManagedMetricsStore.open(file)).toThrow('unavailable');
    vi.stubEnv('SIGILRAIL_MANAGED_METRICS_KEY',key);
    const db=new (loadSqlite()!.DatabaseSync)(file);
    try { db.exec('CREATE TABLE unexpected (id INTEGER)'); } finally {db.close();}
    expect(()=>ManagedMetricsStore.open(file)).toThrow('unavailable');
  });

  it('quarantines uncertain storage and keeps a missing store from recreating state',async()=>{
    const base=await start();
    const before=await read(base);
    expect((await api(base,'/apply',change(before.revision))).status).toBe(200);
    const applied=await read(base);
    renameSync(file,file+'.retained');
    expect((await api(base,'/apply',change(applied.revision,false))).status).toBe(503);
    expect((await scrape(base)).status).toBe(404);
    expect((await read(base)).managed).toMatchObject({health:'unavailable',revision:null});
    await gateway!.stop();
    await expect(start()).rejects.toThrow('Managed metrics store unavailable');
  });
});
