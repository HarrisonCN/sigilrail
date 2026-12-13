import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { loadSqlite } from '../src/monitor/audit.js';
import { TokenUsageLedger } from '../src/observability/token-usage.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';

const realFetch=globalThis.fetch;
const input='private-prompt-never-in-usage';
const output='private-response-never-in-usage';
const bearer='owner-gateway-credential-fixture';
const other='other-gateway-credential-fixture';
const upstream='provider-credential-never-in-usage';
const model='allowed-model';
const auth={strategy:'api-key' as const,apiKeys:[{name:'a',key:bearer},{name:'b',key:other}]};
let gw:Gateway|undefined, fixture:Server|undefined, dir:string|undefined;
afterEach(async()=>{
  await gw?.stop(); gw=undefined;
  if (fixture) { fixture.closeAllConnections(); await new Promise<void>(resolve=>fixture!.close(()=>resolve())); fixture=undefined; }
  if (dir) rmSync(dir,{recursive:true,force:true}); dir=undefined;
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});

it('records each real dispatch once for native, SDK and SI Key, with private attribution and restart',async()=>{
  dir=mkdtempSync(join(tmpdir(),'model-hub-observation-'));
  const usageFile=join(dir,'usage.sqlite');
  const keys={file:join(dir,'keys.sqlite'),storeId:'9ff467cb-cd42-48d0-a6d1-1db2a6f8512d',integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_OBSERVATION_FIXTURE',issuerClientIds:['key:a']};
  vi.stubEnv(keys.integrityKeyEnv,randomBytes(32).toString('base64url'));
  vi.stubEnv('SIGILRAIL_PROVIDER_OBSERVATION_FIXTURE',upstream);
  UniversalModelKeys.open(keys,true).clear();
  new TokenUsageLedger({enabled:true},usageFile).close();
  let effect=0;
  fixture=createServer((req,res)=>{
    expect(req.headers.authorization).toBe('Bearer '+upstream);
    req.resume();
    req.once('end',()=>{
      const count=++effect;
      res.setHeader('content-type','application/json');
      if (count===4) { res.statusCode=503; res.end('{}'); return; }
      const usage={input_tokens:10,output_tokens:4,total_tokens:14,input_tokens_details:{cached_tokens:3},output_tokens_details:{reasoning_tokens:2}};
      const answer={
        object:'response',status:['completed','incomplete','failed'][count-1],
        // The second model label looks syntactically valid but is not a configured model.
        model:count===2?input:model,usage,
        output:[{type:'message',role:'assistant',content:[{type:'output_text',text:output}]}],
      };
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>(resolve=>fixture!.listen(0,'127.0.0.1',resolve));
  const destination='http://127.0.0.1:'+(fixture.address() as AddressInfo).port;
  vi.spyOn(globalThis,'fetch').mockImplementation((target,init)=>{
    if (String(target)!=='https://api.openai.com/v1/responses') throw new Error('Unexpected provider destination');
    return realFetch(destination+'/responses',init);
  });
  const start=async()=>{
    gw=new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],auth,
      tokenIntelligence:{enabled:true,sqlitePath:usageFile},
      modelHub:ModelHubSchema.parse({openaiCompatibleCatalog:true,openaiCompatibleInference:true,universalKeys:keys,
        openai:{apiKeyEnv:'SIGILRAIL_PROVIDER_OBSERVATION_FIXTURE',models:[model],clientIds:['key:a','key:b']}})});
    await gw.start(); return 'http://127.0.0.1:'+gw.address()!.port;
  };
  let base=await start();
  const call=(path:string,key:string,body?:unknown, extra:Record<string,string>={})=>
    realFetch(base+path,{method:body===undefined?'GET':'POST',
      headers:{authorization:'Bearer '+key,'content-type':'application/json',...extra},body:body===undefined?undefined:JSON.stringify(body)});
  const mint=await call('/api/v1/ai/keys',bearer,{models:['openai/'+model],rpm:1,concurrency:1,ttlSeconds:60});
  expect(mint.status).toBe(201);
  const {key,apiKey}=await mint.json();
  expect((await call('/v1/responses',apiKey,{model:'openai/invalid',input})).status).toBe(404);
  const r1=await call('/api/v1/ai/inference',bearer,{provider:'openai',model,input});
  expect(r1.status).toBe(200);
  expect((await call('/v1/responses',bearer,{model:'openai/'+model,input})).status).toBe(422);
  expect((await call('/v1/responses',apiKey,{model:'openai/'+model,input})).status).toBe(502);
  expect((await call('/v1/responses',other,{model:'openai/'+model,input})).status).toBe(502);
  expect(effect).toBe(4);
  await gw!.stop(); base=await start();
  const read=(key:string,query='',headers:Record<string,string>={})=>call('/api/v1/token-usage'+query,key,undefined,headers);
  const page=await (await read(bearer)).json();
  expect(page.events).toHaveLength(3);
  expect(page.events).toEqual(expect.arrayContaining([
    expect.objectContaining({source:'model-hub',gatewayIdentity:'key:a',invocationSurface:'native',credentialConnection:'openai:default',
      siKeyId:null,status:'success',provenance:'Provider Reported',completeness:'Complete',cachedInputTokens:3,reasoningTokens:2,totalTokens:14,cost:null,currency:null}),
    expect.objectContaining({source:'model-hub',gatewayIdentity:'key:a',invocationSurface:'sdk',status:'incomplete',actualModel:null,requestedModel:model,completeness:'Incomplete',totalTokens:14}),
    expect.objectContaining({source:'model-hub',gatewayIdentity:'key:a',invocationSurface:'si-key',siKeyId:key.id,status:'failed',totalTokens:14}),
  ]));
  expect((await (await read(other)).json()).events).toMatchObject([{gatewayIdentity:'key:b',status:'unknown',provenance:'Unknown',totalTokens:null}]);
  expect((await (await read(other,'?agent=key:a')).json()).events).toEqual([]);
  expect((await (await read(bearer,'?tenant=alpha')).json()).events).toEqual([]);
  expect((await (await read(bearer,'',{origin:'https://not-the-local-gateway.test'})).json()).events).toEqual([]);
  expect((await read(apiKey)).status).toBe(401);
  const summary=await (await read(bearer,'/summary')).json();
  expect(summary.totals.totalTokens).toBe(42);
  expect(summary.modelHub.textUsageCoverage).toEqual({
    notSuccessful:2,modelUnconfirmed:0,unclassifiedCounts:0,missingInputDetail:1,
    missingOutputDetail:0,missingBothDetails:0,allClassesReported:0,
  });
  expect(summary.estimatedCost).toBeNull();
  expect((await (await read(other,'/summary')).json()).modelHub.textUsageCoverage.notSuccessful).toBe(1);
  expect(await (await read(bearer,'/summary?tenant=alpha')).json()).not.toHaveProperty('modelHub');
  expect(await (await read(bearer,'/summary',{origin:'https://remote-client.invalid'})).json()).not.toHaveProperty('modelHub');
  expect((await read(apiKey,'/summary')).status).toBe(401);
  const scope='/summary?siKeyId='+key.id;
  const listed=await (await call('/api/v1/ai/keys',bearer)).json();
  expect(listed.keys.map((k:{id:string})=>k.id)).toEqual([key.id]);
  const scoped=await read(bearer,scope);
  expect(scoped.headers.get('cache-control')).toContain('no-store');
  expect(await scoped.json()).toMatchObject({events:1,totals:{totalTokens:14},modelHub:{
    siKeys:{rows:[{key:key.id,events:1,incomplete:1}]},textUsageCoverage:{notSuccessful:1},
  }});
  expect(await (await read(other,scope)).json()).toMatchObject({events:0,totals:{totalTokens:null}});
  expect((await read(apiKey,scope)).status).toBe(401);
  for(const query of ['/summary?siKeyId=not-a-uuid',scope+'&siKeyId='+key.id,
      '/models?siKeyId='+key.id,'?siKeyId='+key.id]) expect((await read(bearer,query)).status).toBe(400);
  expect(effect).toBe(4);
  await gw!.stop(); gw=undefined;
  const db=new (loadSqlite()!.DatabaseSync)(usageFile,{readOnly:true});
  try {
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
    const persisted=JSON.stringify(db.prepare('SELECT metadata FROM token_usage_v1').all());
    for(const secret of [input,output,bearer,other,upstream,apiKey]) expect(persisted).not.toContain(secret);
  } finally { db.close(); }
});

it('does not auto-observe in the isolated agent-ingestion mode',()=>{
  const ledger=new TokenUsageLedger({enabled:true,acceptAgentEvents:true},undefined,Date.now,undefined,true);
  try {
    ledger.observeModelHub({attemptId:'x',gatewayIdentity:'key:a',provider:'openai',requestedModel:null,actualModel:null,
      invocationSurface:'native',durationMs:1,status:'unknown'});
    expect(ledger.localDropped).toBe(0);
    expect(ledger.query({since:0,until:Date.now()+1,modelHubIdentity:'key:a'})).toEqual([]);
  } finally { ledger.close(); }
});

it('migrates an existing automatic-mode store without losing prior MCP observations',()=>{
  dir=mkdtempSync(join(tmpdir(),'model-hub-observation-migration-'));
  const file=join(dir,'usage.sqlite');
  const config={enabled:true};
  const legacy=new TokenUsageLedger(config,file);
  legacy.observe({server:'old',agent:'key:a',tenant:'legacy-tenant'},
    {durationMs:1,success:true,result:{_meta:{usage:{inputTokens:2,outputTokens:1}}}});
  legacy.close();
  const upgraded=new TokenUsageLedger(config,file,Date.now,undefined,true);
  const event={
    attemptId:'c480163b-09b5-480b-88eb-2ee53d3dcb98',
    gatewayIdentity:'key:a',provider:'openai',requestedModel:model,actualModel:null,
    invocationSurface:'native' as const,durationMs:3,status:'timeout' as const,
  };
  upgraded.observeModelHub(event);
  upgraded.observeModelHub(event);
  upgraded.close();
  const readOnlyMode=new TokenUsageLedger(config,file); // Removing Model Hub does not discard the new format.
  try {
    const range={since:0,until:Date.now()+1};
    expect(readOnlyMode.query(range)).toMatchObject([{source:'mcp',tenantId:'legacy-tenant',totalTokens:3}]);
    expect(readOnlyMode.query({...range,modelHubIdentity:'key:b'})).toHaveLength(1);
    expect(readOnlyMode.query({...range,tenant:'legacy-tenant',modelHubIdentity:'key:a'})).toHaveLength(1);
    expect(readOnlyMode.query({...range,modelHubIdentity:'key:a'})).toEqual(expect.arrayContaining([
      expect.objectContaining({source:'mcp',totalTokens:3}),
      expect.objectContaining({source:'model-hub',status:'timeout',provenance:'Unknown',totalTokens:null}),
    ]));
    expect(readOnlyMode.query({...range,modelHubIdentity:'key:a'})).toHaveLength(2);
  } finally { readOnlyMode.close(); }
});
