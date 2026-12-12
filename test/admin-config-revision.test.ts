import { afterEach, expect, it } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import type { GatewayConfig } from '../src/utils/types.js';

let gateway: Gateway | undefined;
afterEach(async () => { await gateway?.stop(); gateway = undefined; });
const config: GatewayConfig = {
  host:'127.0.0.1', port:0, servers:[], logLevel:'error', controlPlane:{configApi:true},
  auth:{strategy:'api-key',apiKeys:[
    {name:'operator',key:'test-operator-revision'}, {name:'scoped',key:'test-scoped-revision',tools:['only']},
  ]},
};
async function runtime(options: ConstructorParameters<typeof Gateway>[1]={}, overrides:Partial<GatewayConfig>={}) {
  gateway = new Gateway({...config,...overrides},options);
  await gateway.start();
  return 'http://127.0.0.1:'+gateway.address()!.port+'/api/v1/admin';
}
function call(base:string, path:string, method='GET', tag?:string, body?:unknown, key='test-operator-revision') {
  return fetch(base+path,{method,headers:{authorization:'Bearer '+key,...tag===undefined?{}:{'if-match':tag},
    ...body===undefined?{}:{'content-type':'application/json'}},body:body===undefined?undefined:JSON.stringify(body)});
}
async function status(base:string) {
  const r=await call(base,'/config');
  expect(r.status).toBe(200);
  expect(r.headers.get('cache-control')).toBe('no-store');
  const tag=r.headers.get('etag')!;
  expect(tag).toMatch(/^"sigilrail-config-/);
  const {config:body}=await r.json();
  expect(JSON.stringify(body)).not.toContain('test-operator-revision');
  return {tag,body};
}

it('previews without a write, linearizes simultaneous Gateway writes and keeps the legacy contract', async () => {
  const base=await runtime(), {tag,body}=await status(base);
  const dry=await call(base,'/config?dryRun=true','PUT',tag,{...body,logLevel:'warn'});
  expect(await dry.json()).toMatchObject({applied:false,dryRun:true});
  expect((await status(base)).tag).toBe(tag);
  const result=await Promise.all(['warn','info'].map(logLevel=>call(base,'/config','PUT',tag,{...body,logLevel})));
  expect(result.map(r=>r.status).sort()).toEqual([200,412]);
  const effective=await status(base);
  expect(effective.tag).not.toBe(tag);
  expect(effective.body.logLevel).toBe(result[0].status===200?'warn':'info');
  expect((await call(base,'/config','PUT',tag,{...body,logLevel:'debug'})).status).toBe(412);
  expect((await call(base,'/config','PUT','*',body)).status).toBe(400);
  expect((await call(base,'/config','PUT',effective.tag,body,'test-scoped-revision')).status).toBe(403);
  expect((await call(base,'/config','PUT',undefined,{...body,logLevel:'debug'})).status).toBe(200);
  expect((await status(base)).body.logLevel).toBe('debug');
});

it('prevents a slow conditional deployment-file reload from reverting a newer Gateway change', async () => {
  let resume!: (value:GatewayConfig)=>void, arrived!: ()=>void;
  const started=new Promise<void>(r=>{arrived=r;});
  const base=await runtime({reloadFromDisk:()=>new Promise(resolve=>{resume=resolve; arrived();})});
  const original=await status(base);
  const disk=call(base,'/reload','POST',original.tag);
  await started;
  try {
    expect((await call(base,'/config','PUT',original.tag,{...original.body,logLevel:'warn'})).status).toBe(200);
  } finally { resume({...config,logLevel:'info'}); }
  expect((await disk).status).toBe(412);
  expect((await status(base)).body.logLevel).toBe('warn');
});

it('rejects revisions from a previous process lifetime and preserves GitOps precedence', async () => {
  let base=await runtime();
  const previous=await status(base);
  await gateway!.stop();
  base=await runtime({}, {controlPlane:{configApi:true,gitops:{enforce:true}}});
  expect((await call(base,'/config','PUT',previous.tag,previous.body)).status).toBe(412);
  const active=await status(base);
  expect((await call(base,'/config','PUT',active.tag,{...previous.body,logLevel:'warn'})).status).toBe(409);
  expect((await status(base)).tag).toBe(active.tag);
});
