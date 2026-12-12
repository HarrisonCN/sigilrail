import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import { hashApiKey } from '../src/auth/middleware.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';
import { loadSqlite } from '../src/monitor/audit.js';

const realFetch = globalThis.fetch;
const issuer = 'fixture-original-parent-key';
const other = 'fixture-other-parent-key';
const env = 'SIGILRAIL_UNIVERSAL_KEYS_FIXTURE';
const secret = 'fixture-upstream-credential';
const alias = 'openai/fixture';
const second = 'anthropic/fixture';
const scope = {models:[alias,second],ttlSeconds:60,rpm:1,concurrency:1};
const auth = {strategy:'api-key' as const,apiKeys:[{name:'a', key:hashApiKey(issuer)},{name:'b',key:other}]};
let dir:string, dbPath:string, gateway:Gateway | undefined;
const options = () => ({file:dbPath, storeId:'156fd0fa-b80c-4071-97b8-3ace35048a69', integrityKeyEnv:env,issuerClientIds:['key:a','key:b']});
const hub = () => ModelHubSchema.parse({openaiCompatibleCatalog:true,openaiCompatibleInference:true,universalKeys:options(),
  openai:{apiKeyEnv:'SIGILRAIL_PROVIDER_UNIVERSAL_FIXTURE', models:['fixture','not-granted'],clientIds:['key:a','key:b']},
  anthropic:{apiKeyEnv:'SIGILRAIL_PROVIDER_UNIVERSAL_ANTHROPIC',models:['fixture'],clientIds:['key:a']}});

beforeEach(()=>{
  dir=mkdtempSync(join(tmpdir(),'universal-keys-'));dbPath=join(dir,'keys.sqlite');
  vi.stubEnv(env,randomBytes(32).toString('base64url'));
  vi.stubEnv('SIGILRAIL_PROVIDER_UNIVERSAL_FIXTURE',secret);
  vi.stubEnv('SIGILRAIL_PROVIDER_UNIVERSAL_ANTHROPIC','fixture-anthropic-secret');
  UniversalModelKeys.open(options(),true).clear();
});
afterEach(async()=>{
  await gateway?.stop();gateway=undefined;
  vi.restoreAllMocks();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});
});
async function start(currentAuth=auth) {
  gateway=new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],auth:currentAuth,modelHub:hub()});
  await gateway.start();
  return 'http://127.0.0.1:'+gateway.address()!.port;
}
const call = (base:string, path:string, key:string, method='GET', value?:unknown) =>
  realFetch(base+path,{method,headers:{authorization:'Bearer '+key,...(value!==undefined ? {'content-type':'application/json'}:{})},
    ...(value===undefined ? {} : {body:JSON.stringify(value)})});
const create = (base:string, grant:unknown=scope,key=issuer) => call(base,'/api/v1/ai/keys',key,'POST',grant);

it('issues a real persistent, owner-bound one-time key; permits exact SDK aliases only and enforces the key budget', async ()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(Response.json({
    object:'response',status:'completed',usage:{input_tokens:2,output_tokens:1,total_tokens:3},output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'Hi'}]}]}));
  let base=await start();
  const response=await create(base);
  expect(response.status).toBe(201);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const {key,apiKey}=await response.json();
  expect(apiKey).toMatch(/^sk-si-[A-Za-z0-9_-]{43}$/);
  expect(Buffer.from(apiKey.slice(6),'base64url')).toHaveLength(32);
  expect(readFileSync(dbPath).includes(apiKey)).toBe(false);
  const own=await (await call(base,'/api/v1/ai/keys',issuer)).text();
  expect(own).toContain(key.id);expect(own).not.toContain(apiKey);expect(own).not.toContain('sha256:');
  expect(await (await call(base,'/api/v1/ai/keys',other)).json()).toEqual({keys:[]});
  expect((await create(base,scope,other)).status).toBe(403);
  expect((await create(base,scope,apiKey)).status).toBe(401);
  expect((await call(base,'/api/v1/ai/models',apiKey)).status).toBe(401);
  expect((await call(base,'/v1/models/'+encodeURIComponent('openai/not-granted'),apiKey)).status).toBe(404);
  expect((await call(base,'/v1/responses',apiKey,'POST',{model:'openai/not-granted',input:'hi'})).status).toBe(404);
  expect((await call(base,'/api/v1/ai/keys/'+key.id,other,'DELETE')).status).toBe(404);
  await gateway!.stop();base=await start();
  expect((await (await call(base,'/v1/models',apiKey)).json()).data.map((model:{id:string})=>model.id)).toEqual([alias,second]);
  expect((await call(base,'/v1/responses',apiKey,'POST',{model:alias,input:'hi'})).status).toBe(200);
  expect((await call(base,'/v1/responses',apiKey,'POST',{model:second,input:'hi'})).status).toBe(429);
  expect(outbound).toHaveBeenCalledTimes(1);
  const after = await (await call(base,'/api/v1/ai/keys',issuer)).json();
  expect(after.keys[0]).toMatchObject({localAttempts:1,lastUsedAt:expect.any(Number),observedTokens:3,reportedUsageAttempts:1,unknownUsageAttempts:0});
});

it('atomically rotates, revokes across restart and invalidates delegations when issuer material changes', async ()=>{
  const outbound=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('not expected'));
  let base=await start();
  const first=await (await create(base)).json();
  const rotate=()=>call(base,'/api/v1/ai/keys/'+first.key.id+'/rotate',issuer,'POST');
  const changed=await rotate();expect(changed.status).toBe(201);
  const second=await changed.json();
  expect((await rotate()).status).toBe(404);
  expect((await call(base,'/v1/models',first.apiKey)).status).toBe(401);
  expect((await call(base,'/v1/models',second.apiKey)).status).toBe(200);
  expect((await call(base,'/api/v1/ai/keys/'+second.key.id,issuer,'DELETE')).status).toBe(204);
  const third=await (await create(base)).json();
  await gateway!.stop();base=await start();
  expect((await call(base,'/v1/models',second.apiKey)).status).toBe(401);
  expect((await call(base,'/v1/models',third.apiKey)).status).toBe(200);
  await gateway!.stop();base=await start({...auth,apiKeys:[{name:'a',key:'replacement-parent-different'},auth.apiKeys[1]!]});
  expect((await call(base,'/v1/responses',third.apiKey,'POST',{model:alias,input:'hi'})).status).toBe(401);
  expect(outbound).not.toHaveBeenCalled();
});

it('fails closed on expiry and persisted state alteration; refuses overwriting an initialized store', ()=>{
  expect(()=>UniversalModelKeys.open(options(),true)).toThrow();
  const store=UniversalModelKeys.open(options());
  const issued=store.issue('key:a',hashApiKey(issuer),{models:scope.models,rpm:scope.rpm,concurrency:scope.concurrency},31_000,1000)!;
  // Only test bounded times here; the HTTP issuer independently checks actual TTL.
  expect(store.find(issued.secret,30_999)?.id).toBe(issued.key.id);
  expect(store.find(issued.secret,31_000)).toBeUndefined();
  store.clear();
  const sqlite=loadSqlite()!;
  const db=new sqlite.DatabaseSync(dbPath);
  db.exec("UPDATE model_keys SET body='[]'");
  db.close();
  expect(()=>UniversalModelKeys.open(options())).toThrow('Universal model key store unavailable');
});
