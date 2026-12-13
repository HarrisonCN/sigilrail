import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Gateway } from '../src/gateway/index.js';
import { TokenUsageLedger, summarizeTokens } from '../src/observability/token-usage.js';
import { loadSqlite } from '../src/monitor/audit.js';
import type { GatewayConfig } from '../src/utils/types.js';

const sdk = {schemaVersion:1,requestId:'req-1',attemptId:'one',provider:'openai',actualModel:'test-model',
  inputTokens:10,outputTokens:4,cachedInputTokens:6,reasoningTokens:2,status:'failed',complete:true};
const alice={tenant:'alpha',agent:'key:alice'};
const secret='not-to-be-retained-model-content';

describe('Token Intelligence',()=>{
  let gw:Gateway|undefined;
  let dir:string|undefined;
  afterEach(async()=>{
    await gw?.stop(); gw=undefined;
    if(dir)rmSync(dir,{recursive:true,force:true}); dir=undefined;
  });
  const auth={strategy:'api-key' as const,apiKeys:[{key:'alpha-test',name:'alice'},{key:'beta-test',name:'bob'},{key:'viewer-test',name:'viewer'},{key:'ops-test',name:'ops'}]};
  const tenants:GatewayConfig['tenants']=[
    {id:'alpha',servers:['one'],members:[{client:'key:alice',role:'admin'},{client:'key:viewer',role:'viewer'}]},
    {id:'beta',servers:['two'],members:[{client:'key:bob',role:'admin'}]}];
  const headers=(k:string)=>({authorization:'Bearer '+k,'content-type':'application/json'});
  async function start(extra:Partial<GatewayConfig>={}){
    gw=new Gateway({port:0,host:'127.0.0.1',servers:[],auth,tenants,logLevel:'error',monitor:{requestLog:false},tokenIntelligence:{enabled:true,acceptAgentEvents:true},...extra});
    await gw.start();return 'http://127.0.0.1:'+gw.address()!.port+'/api/v1';
  }
  it('deduplicates across two SQLite connections and restart, preserves unknowns and retention',()=>{
    dir=mkdtempSync(join(tmpdir(),'sigilrail-token-'));
    const path=join(dir,'ledger.db');
    const config={enabled:true,acceptAgentEvents:true,retentionDays:1};
    let now=Date.now();
    const clock=()=>now;
    const a=new TokenUsageLedger(config,path,clock), b=new TokenUsageLedger(config,path,clock);
    expect(a.ingest(sdk,alice)).toBe('accepted');
    expect(b.ingest(sdk,alice)).toBe('duplicate');
    expect(b.ingest({...sdk,outputTokens:5},alice)).toBe('conflict');
    expect(b.ingest({...sdk,attemptId:'two',inputTokens:null,outputTokens:null,reasoningTokens:null,cachedInputTokens:null,complete:false},alice)).toBe('accepted');
    a.close();b.close();
    const c=new TokenUsageLedger(config,path,clock);
    try {
      const q={tenant:'alpha',since:now-1,until:now+1};
      const rows=c.query(q);
      expect(rows).toHaveLength(2);
      expect(rows.find(e=>e.attemptId==='one')).toMatchObject({status:'failed',completeness:'Complete',totalTokens:14,cacheReadTokens:null,cost:null});
      expect(summarizeTokens(rows,q)).toMatchObject({complete:1,unknown:1,totals:{totalTokens:14,inputTokens:10,outputTokens:4,reasoningTokens:2,cachedInputTokens:6,cacheWriteTokens:null}});
      expect(c.query({...q,tenant:'beta'})).toEqual([]);
      now+=86_400_001;
      expect(c.query({...q,until:now+1})).toEqual([]);
    } finally { c.close(); }
  });
  it('does not repurpose another SQLite database or mix SDK and Gateway modes',()=>{
    dir=mkdtempSync(join(tmpdir(),'sigilrail-token-'));
    const unrelated=join(dir,'other.db');
    writeFileSync(unrelated,'',{mode:0o600});
    const old=new (loadSqlite()!.DatabaseSync)(unrelated);
    old.exec('CREATE TABLE other_data(amount INTEGER); INSERT INTO other_data VALUES (42)');
    expect(()=>new TokenUsageLedger({},unrelated)).toThrow('not an empty or matching usage store');
    expect(old.prepare('SELECT amount FROM other_data').all()[0]?.amount).toBe(42);
    old.close();
    const ours=join(dir,'tokens.db');
    const ledger=new TokenUsageLedger({acceptAgentEvents:true},ours);
    ledger.close();
    expect(()=>new TokenUsageLedger({},ours)).toThrow('not an empty or matching usage store');
  });

  it('retains the original observation estimate across a duplicate and refuses when capacity is full',()=>{
    let price=1;
    const ledger=new TokenUsageLedger({acceptAgentEvents:true,maxEvents:64},undefined,Date.now,()=>({currency:'USD',models:{'test-model':{input:price,output:2}}}));
    try{
      const noCache={...sdk,cachedInputTokens:null};
      expect(ledger.ingest(noCache,alice)).toBe('accepted');
      price=2;
      expect(ledger.ingest(noCache,alice)).toBe('duplicate');
      const q={tenant:'alpha',since:Date.now()-1000,until:Date.now()+1000};
      expect(summarizeTokens(ledger.query(q),q)).toMatchObject({estimatedCost:0.018,currency:'USD'});
      for(let i=1;i<64;i++)expect(ledger.ingest({...noCache,requestId:'req-'+(i+1)},alice)).toBe('accepted');
      expect(ledger.ingest({...noCache,requestId:'extra'},alice)).toBe('full');
      expect(ledger.query(q)).toHaveLength(64);
    }finally{ledger.close();}
  });

  it('projects only caller-owned metadata over authenticated API, and bounds pagination and aggregation',async()=>{
    const u=await start();
    const read=(key:string,path='/token-usage/summary')=>fetch(u+path,{headers:headers(key)});
    const submit=(key:string,tenant:string,body:unknown)=>fetch(u+'/token-usage/events?tenant='+tenant,{method:'POST',headers:headers(key),body:JSON.stringify(body)});
    expect((await read('wrong')).status).toBe(401);
    expect((await read('viewer-test')).status).toBe(403);
    expect((await submit('alpha-test','beta',sdk)).status).toBe(403);
    expect((await submit('ops-test','alpha',sdk)).status).toBe(403);
    expect((await submit('alpha-test','alpha',{...sdk,agentId:'key:bob'})).status).toBe(400);
    expect((await submit('alpha-test','alpha',{...sdk,source:'model-hub'})).status).toBe(400);
    expect((await submit('alpha-test','alpha',{...sdk,provenance:'Provider Reported'})).status).toBe(400);
    expect((await submit('alpha-test','alpha',{...sdk,prompt:secret})).status).toBe(400);
    expect((await submit('alpha-test','alpha',sdk)).status).toBe(201);
    expect((await submit('alpha-test','alpha',sdk)).status).toBe(200);
    expect((await submit('alpha-test','alpha',{...sdk,outputTokens:9})).status).toBe(409);
    expect((await submit('beta-test','beta',{...sdk,inputTokens:50})).status).toBe(201);
    expect((await submit('alpha-test','alpha',{...sdk,attemptId:'two',status:'cancelled'})).status).toBe(201);
    expect((await read('alpha-test','/token-usage?tenant=beta')).status).toBe(403);
    expect((await read('alpha-test','/token-usage?limit=201')).status).toBe(400);
    const sum=await (await read('alpha-test')).json();
    expect(sum).toMatchObject({events:2,totals:{totalTokens:28},provenance:['Agent Reported']});
    expect(sum).not.toHaveProperty('localDropped');
    expect(sum).not.toHaveProperty('modelHub');
    expect(await (await read('ops-test')).json()).not.toHaveProperty('modelHub');
    const page=await (await read('alpha-test','/token-usage?limit=1')).json();
    expect(page.events[0]).toMatchObject({agentId:'key:alice',tenantId:'alpha'});
    expect((await (await read('alpha-test','/token-usage?limit=1&cursor='+page.nextCursor)).json()).nextCursor).toBeNull();
    expect((await (await read('ops-test','/token-usage?format=csv')).text())).toContain('key:bob');
    expect((await (await read('ops-test')).json()).events).toBe(3);
  });
  it('observes an actual MCP upstream result once across a gateway cache hit, without persisting payload text',async()=>{
    dir=mkdtempSync(join(tmpdir(),'sigilrail-token-'));
    const fixture=join(dir,'mcp.cjs');
    writeFileSync(fixture,`
const rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line',l=>{const r=JSON.parse(l);if(r.id===undefined)return;const result=r.method==='initialize'?{protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'usage-test',version:'1'}}:r.method==='tools/list'?{tools:[{name:'meter',inputSchema:{type:'object'},annotations:{readOnlyHint:true}}]}:{content:[{type:'text',text:'${secret}'}],_meta:{usage:{model:'test-model',inputTokens:10,outputTokens:4}}};console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));});`);
    const url=await start({tokenIntelligence:{enabled:true},servers:[{id:'one',name:'one',transport:'stdio',command:process.execPath,args:[fixture]}],
      cache:{rules:[{tools:['one/meter'],ttlSeconds:30}]},
      agentIdentity:{signingKey:'fixture-only-agent-key-32-chars-minimum',agents:[
        {id:'parent',tools:['one/meter'],delegators:['key:alice']}, {id:'child',tools:['one/meter'],delegators:['*']}
      ]}});
    const call=()=>fetch(url+'/tools/call',{method:'POST',headers:headers('alpha-test'),body:JSON.stringify({tool:'meter',server:'one',arguments:{}})});
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(200);
    const r=await fetch(url+'/token-usage',{headers:headers('alpha-test')});
    const body=await r.text();
    expect(body).not.toContain(secret);
    const page=JSON.parse(body);
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({source:'mcp',provenance:'Tool Reported',totalTokens:14,agentId:'key:alice'});
    const delegate=async(path:string,data:unknown)=>{
      const r=await fetch(url+'/features/agent-identity/'+path,{method:'POST',headers:headers('alpha-test'),body:JSON.stringify(data)});
      const b=await r.json();expect(r.status,JSON.stringify(b)).toBe(200);return b;
    };
    const parent=await delegate('token',{agent:'parent'});
    const child=await delegate('token',{agent:'child',subjectToken:parent.access_token});
    await delegate('call',{token:child.access_token,server:'one',tool:'meter',arguments:{}});
    const observed=await (await fetch(url+'/token-usage/summary',{headers:headers('alpha-test')})).json();
    expect(observed.events).toBe(2);
    expect(observed.breakdown.agents).toContainEqual({key:'agent:child',tokens:14});
    expect(observed.breakdown.agents.some((a:{key:string})=>a.key==='agent:parent')).toBe(false);
    const sub=await (await fetch(url+'/token-usage?agent=agent:child',{headers:headers('alpha-test')})).json();
    expect(sub.events).toMatchObject([{agentId:'agent:child',parentAgentId:'agent:parent',tenantId:'alpha'}]);
  });
});
