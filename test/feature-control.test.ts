import { afterEach, expect, it } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import type { GatewayConfig } from '../src/utils/types.js';

let gateway:Gateway|undefined;
const auth = (protect=true) => ({strategy:'api-key' as const,apiKeys:[{name:'platform',key:'operator-test'},{name:'scoped',key:'scoped-test',tools:['sample']}],protect:{metrics:protect}});
afterEach(async()=>{ await gateway?.stop(); gateway=undefined; });
async function start(extra:Partial<GatewayConfig>={}) {
  gateway=new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],controlPlane:{configApi:true},auth:auth(),...extra});
  await gateway.start();
  return 'http://127.0.0.1:'+gateway.address()!.port;
}
const call=(base:string,path='',body?:unknown,key='operator-test',extra?:Record<string,string>) =>
  fetch(base+'/api/v1/admin/feature-control'+path,{
    headers:{authorization:'Bearer '+key,...body?{'content-type':'application/json'}:{},...extra},
    ...body?{method:'POST',body:JSON.stringify(body)}:{},
  });
const scrape=(base:string,key='operator-test')=>fetch(base+'/metrics',{headers:{authorization:'Bearer '+key}});
const read=async(base:string)=>(await call(base)).json();
const change=(revision:string,enabled=true)=>({revision,enabled,feature:'prometheus-export'});

it('previews without effects and toggles only the real protected metrics export, with put-back through the same revision check',async()=>{
  const base=await start();
  const res=await call(base);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const current=await res.json();
  expect(current.features.find((r:{id:string})=>r.id==='authentication')).toMatchObject({state:'locked',action:'none'});
  expect(current.features.find((r:{id:string})=>r.id==='native-streaming')).toMatchObject({state:'unavailable',action:'none'});
  expect((await scrape(base)).status).toBe(404);
  const preview=await call(base,'/preview',change(current.revision));
  expect(await preview.json()).toMatchObject({from:false,to:true,persistent:false});
  expect((await scrape(base)).status).toBe(404);
  const applied=await (await call(base,'/apply',change(current.revision))).json();
  expect(applied.revision).not.toBe(current.revision);
  expect(applied.features.find((r:{id:string})=>r.id==='prometheus-export')).toMatchObject({desired:true,effective:true});
  expect((await scrape(base)).status).toBe(200);
  expect((await scrape(base,'wrong')).status).toBe(401);
  expect((await call(base,'/apply',change(current.revision,false))).status).toBe(409);
  expect((await call(base,'/apply',change(applied.revision,false))).status).toBe(200);
  expect((await scrape(base)).status).toBe(404);
});

it('rejects concurrent overwrites, foreign origins, restricted operators and attempted unsupported writes',async()=>{
  const base=await start();
  const {revision}=await read(base);
  expect((await call(base,'/apply',change(revision),'scoped-test')).status).toBe(403);
  expect((await call(base,'/apply',change(revision),'operator-test',{Origin:'https://outside.invalid'})).status).toBe(403);
  expect((await call(base,'/apply',{...change(revision),feature:'authentication'})).status).toBe(400);
  expect((await call(base,'/apply',{...change(revision),path:'auth.strategy'})).status).toBe(400);
  const responses=await Promise.all([call(base,'/apply',change(revision)),call(base,'/apply',change(revision))]);
  expect(responses.map(r=>r.status).sort()).toEqual([200,409]);
});

it('does not expose metrics when authentication is not configured to protect the exporter',async()=>{
  const base=await start({auth:auth(false)});
  const {revision,features}=await read(base);
  expect(features.find((r:{id:string})=>r.id==='prometheus-export')).toMatchObject({action:'none',reason:'protected-api-key-metrics-required'});
  expect((await call(base,'/apply',change(revision))).status).toBe(409);
  expect((await scrape(base)).status).toBe(404);
});

it('reports GitOps ownership and rejects previous process revisions after restart',async()=>{
  let base=await start();
  const old=await read(base);
  const c=await call(base,'/apply',change(old.revision));
  expect(c.status).toBe(200);
  await gateway!.stop();
  base=await start({controlPlane:{configApi:true,gitops:{enforce:true}}});
  expect((await scrape(base)).status).toBe(404);
  expect((await call(base,'/apply',change(old.revision))).status).toBe(409);
  const fresh=await read(base);
  expect(fresh.revision).not.toBe(old.revision);
  expect(await (await call(base,'/preview',change(fresh.revision))).json()).toMatchObject({error:'gitops-managed'});
});

it('retains the effective setting and revision if a committed update is rolled back',async()=>{
  const base=await start();
  const old=await read(base);
  gateway!.faults={'commit:final':()=>{throw new Error('injected reload failure');}};
  const failed=await call(base,'/apply',change(old.revision));
  expect(failed.status).toBe(503);
  expect(await failed.json()).toEqual({error:'feature-apply-failed'});
  expect((await read(base)).revision).toBe(old.revision);
  expect((await scrape(base)).status).toBe(404);
  gateway!.faults=undefined;
  expect((await call(base,'/apply',change(old.revision))).status).toBe(200);
  expect((await scrape(base)).status).toBe(200);
});

it('reports individual feature states and prevents deployment-only configuration or unsupported request shapes',async()=>{
  const base=await start();
  const result=await read(base);
  const feature=await call(base,'/feature/model-hub');
  expect(feature.status).toBe(200);
  expect(await feature.json()).toMatchObject({revision:result.revision,feature:{state:'unconfigured',action:'deployment'}});
  expect((await call(base,'/feature/no-such-feature')).status).toBe(404);
  expect((await call(base,'/history')).status).toBe(404);
  expect((await call(base,'/preview?unexpected=1',change(result.revision))).status).toBe(400);
  expect((await call(base,'/apply',change(result.revision,false))).status).toBe(200);
  expect((await read(base)).revision).toBe(result.revision);
});
