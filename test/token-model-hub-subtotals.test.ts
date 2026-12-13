import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { TokenUsageLedger, summarizeTokens, type ModelHubUsageObservation } from '../src/observability/token-usage.js';

const counts = {
  inputTokens:10, outputTokens:4, totalTokens:14, reasoningTokens:2,
  cachedInputTokens:3, cacheReadTokens:3, cacheWriteTokens:null,
};
function observation(patch: Partial<ModelHubUsageObservation>): ModelHubUsageObservation {
  return {
    gatewayIdentity:'key:alice',attemptId:randomUUID(),provider:'openai',requestedModel:'text-model',
    actualModel:'text-model',invocationSurface:'native',durationMs:3,status:'success',counts,...patch,
  };
}

it('serves retained Model Hub subtotals through the owner-only Gateway scope after SQLite reopen',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'token-hub-subtotals-'));
  const sqlitePath=join(dir,'usage.db');
  const siKeyId=randomUUID(), otherKeyId=randomUUID();
  const now=Date.now()-1000;
  let time=now;
  const ledger=new TokenUsageLedger({enabled:true},sqlitePath,()=>time,undefined,true);
  const gateway=new Gateway({
    port:0,host:'127.0.0.1',servers:[],logLevel:'error',tokenIntelligence:{enabled:true,sqlitePath},
    auth:{strategy:'api-key',apiKeys:[{name:'alice',key:'alice-fixture'},{name:'bob',key:'bob-fixture'}]},
  });
  try {
    // Controlled observations, not live third-party inference. Exercise the
    // real queue, SQLite IDs, scoped reads and authenticated HTTP summary.
    const first=observation({siKeyId,invocationSurface:'si-key'});
    ledger.observeModelHub(first);
    ledger.observeModelHub(first);
    time++;
    ledger.observeModelHub(observation({siKeyId,invocationSurface:'si-key',status:'failed'}));
    time++;
    ledger.observeModelHub(observation({siKeyId,invocationSurface:'si-key',status:'timeout',counts:undefined}));
    ledger.observeModelHub(observation({invocationSurface:'sdk',provider:'gemini'}));
    ledger.observeModelHub(observation({invocationSurface:'native'}));
    ledger.observeModelHub(observation({gatewayIdentity:'key:bob',siKeyId:otherKeyId,invocationSurface:'si-key',status:'unknown',counts:undefined}));
    ledger.observe({server:'mcp-tools',agent:'key:alice',tenant:'tenant-a'},
      {durationMs:5,success:true,result:{_meta:{usage:{inputTokens:9,outputTokens:1}}}});
    ledger.close();
    expect(ledger.localDropped).toBe(0);
    await gateway.start();
    const base='http://127.0.0.1:'+gateway.address()!.port+'/api/v1/token-usage/summary';
    const read=async(name:string,query='',headers:Record<string,string>={})=>{
      const response=await fetch(base+query,{headers:{authorization:'Bearer '+name+'-fixture',...headers}});
      expect(response.status).toBe(200);
      return response.json();
    };
    const alice=await read('alice');
    expect(alice).toMatchObject({events:6,totals:{totalTokens:66},estimatedCost:null});
    expect(alice.modelHub.textUsageCoverage).toEqual({
      notSuccessful:2,modelUnconfirmed:0,unclassifiedCounts:0,missingInputDetail:3,
      missingOutputDetail:0,missingBothDetails:0,allClassesReported:0,
    });
    expect(alice.modelHub.siKeys).toMatchObject({omittedGroups:0,rows:[{
      key:siKeyId,events:3,complete:1,incomplete:1,unknown:1,lastObservedAt:now+2,
      totals:{totalTokens:28,inputTokens:20,outputTokens:8,reasoningTokens:4,cachedInputTokens:6,cacheReadTokens:6,cacheWriteTokens:null},
    }]});
    expect(alice.modelHub.connections.rows).toMatchObject([
      {key:'openai:default',events:4,totals:{totalTokens:42}},
      {key:'gemini:default',events:1,totals:{totalTokens:14}},
    ]);
    expect(alice.modelHub.surfaces.rows).toMatchObject([
      {key:'si-key',events:3,totals:{totalTokens:28}},
      {key:'native',events:1,totals:{totalTokens:14}},
      {key:'sdk',events:1,totals:{totalTokens:14}},
    ]);
    expect(JSON.stringify(alice)).not.toContain(otherKeyId);
    const bob=await read('bob');
    expect(JSON.stringify(bob)).not.toContain(siKeyId);
    expect(bob.modelHub.siKeys.rows).toMatchObject([{key:otherKeyId,unknown:1,totals:{totalTokens:null}}]);
    const bounds='?since='+now+'&until='+(now+10)+'&siKeyId=';
    const only=await read('alice',bounds+siKeyId);
    expect(only).toMatchObject({events:3,totals:{totalTokens:28},modelHub:{
      siKeys:{rows:[{key:siKeyId,events:3}]},surfaces:{rows:[{key:'si-key',events:3}]},
    }});
    expect(only).not.toHaveProperty('localDropped');
    const empty=await read('alice',bounds+randomUUID());
    expect(empty).toMatchObject({events:0,totals:{totalTokens:null}});
    expect(empty).not.toHaveProperty('modelHub');
    expect(await read('alice',bounds+otherKeyId)).toEqual(empty);
    expect(await read('alice',bounds+siKeyId+'&provider=gemini')).toEqual(empty);
    expect(await read('alice',bounds+siKeyId+'&tenant=tenant-a')).toEqual(empty);
    expect(await read('alice',bounds+siKeyId,{origin:'https://remote-client.invalid'})).toEqual(empty);
    expect((await read('alice','?provider=gemini')).modelHub.siKeys.rows).toEqual([]);
    expect((await read('alice','?until='+(now+1))).modelHub.siKeys.rows).toMatchObject([{events:1,lastObservedAt:now}]);
    expect(await read('alice','?tenant=tenant-a')).not.toHaveProperty('modelHub');
    expect(await read('alice','',{origin:'https://remote-client.invalid'})).not.toHaveProperty('modelHub');
  } finally {
    ledger.close();
    await gateway.stop();
    rmSync(dir,{recursive:true,force:true});
  }
});

it('requires a successful exact-model observation and checks each partition before aggregating',async()=>{
  const ledger=new TokenUsageLedger({enabled:true},undefined,()=>10,undefined,true);
  const range={modelHubIdentity:'key:alice',since:0,until:20};
  const complete={...counts,cacheWriteTokens:0};
  try {
    for(const patch of [
      {actualModel:null},{requestedModel:null},{actualModel:'other-model'},
      {status:'cancelled' as const},{status:'failed' as const},
      {counts:undefined},{counts:{...complete,totalTokens:15}},
      {counts:{...complete,cacheReadTokens:2}},{counts:{...complete,cacheWriteTokens:8}},
      {counts:{...complete,reasoningTokens:5}},
      {counts},{counts:{...complete,reasoningTokens:null}},{counts:{...counts,reasoningTokens:null}},
      {counts:complete},{counts:{inputTokens:0,outputTokens:0,totalTokens:0,reasoningTokens:0,
        cachedInputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}},
    ]) ledger.observeModelHub(observation(patch));
    await new Promise<void>(resolve=>setImmediate(resolve));
    const summary=summarizeTokens(ledger.query(range),range);
    expect(summary.events).toBe(15);
    expect(summary.modelHub?.textUsageCoverage).toEqual({
      notSuccessful:2,modelUnconfirmed:3,unclassifiedCounts:5,missingInputDetail:1,
      missingOutputDetail:1,missingBothDetails:1,allClassesReported:2,
    });
    expect(summary.estimatedCost).toBeNull();
  } finally { ledger.close(); }
});

it('caps retained key groups, distinguishes measured zero from unknown, and never truncates global counts',async()=>{
  const ledger=new TokenUsageLedger({enabled:true},undefined,()=>10,undefined,true);
  const range={modelHubIdentity:'key:alice',since:0,until:20};
  try {
    for(let i=0;i<24;i++) ledger.observeModelHub(observation({siKeyId:randomUUID(),invocationSurface:'si-key'}));
    const zeroKey=randomUUID();
    ledger.observeModelHub(observation({siKeyId:zeroKey,invocationSurface:'si-key',
      counts:{inputTokens:0,outputTokens:0,totalTokens:0,reasoningTokens:null,cachedInputTokens:null,cacheReadTokens:null,cacheWriteTokens:null}}));
    const omittedId=randomUUID();
    ledger.observeModelHub(observation({siKeyId:omittedId,invocationSurface:'si-key',status:'cancelled',counts:undefined}));
    await new Promise<void>(resolve=>setImmediate(resolve));
    const summary=summarizeTokens(ledger.query(range),range);
    expect(summary.events).toBe(26);
    expect(summary.modelHub?.siKeys.omittedGroups).toBe(1);
    expect(summary.modelHub?.textUsageCoverage).toMatchObject({
      missingInputDetail:24,missingBothDetails:1,notSuccessful:1,
    });
    expect(summary.modelHub?.siKeys.rows).toHaveLength(25);
    expect(summary.modelHub?.siKeys.rows.some(r=>r.key===omittedId)).toBe(false);
    const filter={...range,siKeyId:omittedId};
    expect(summarizeTokens(ledger.query(filter),filter)).toMatchObject({
      events:1,totals:{totalTokens:null},modelHub:{siKeys:{rows:[{key:omittedId,unknown:1}],omittedGroups:0}},
    });
    expect(ledger.query({...filter,modelHubIdentity:undefined})).toEqual([]);
    expect(summary.modelHub?.siKeys.rows.at(-1)).toMatchObject({key:zeroKey,totals:{totalTokens:0}});
    expect(summary.modelHub?.surfaces.rows).toMatchObject([{events:26,complete:25,unknown:1,totals:{totalTokens:336}}]);
  } finally { ledger.close(); }
});
