import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { discoverProviderModels } from '../src/providers/provider-model-discovery.js';
import { EncryptedModelHubCredentials } from '../src/secrets/model-hub-vault.js';
import type { GatewayConfig } from '../src/utils/types.js';

const secret = 'fixture-provider-credential';
const realFetch = fetch;
const json = (body: unknown, init?: ResponseInit) => Response.json(body, init);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('fixed vendor model discovery adapters', () => {
  it.each([
    ['openai', 'https://api.openai.com/v1/models'],
    ['xai', 'https://api.x.ai/v1/models'],
    ['deepseek', 'https://api.deepseek.com/models'],
    ['moonshot', 'https://api.moonshot.ai/v1/models'],
  ] as const)('uses the documented %s GET endpoint without retaining non-ID fields', async (provider, endpoint) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ object:'list', data:[
      {object:'model', id:'listed-v1', cost: 72, owner: secret},
      {object:'model', id:secret},
      {object:'model', id:'listed-v1'},
    ] }));
    expect(await discoverProviderModels(provider, secret, new AbortController().signal, () => false))
      .toEqual({status:'listed', models:['listed-v1'], complete:false});
    expect(fetch).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({
      method:'GET', redirect:'manual', headers:{authorization:'Bearer '+secret,accept:'application/json'},
    }));
    expect(fetch.mock.calls[0]?.[1]).not.toHaveProperty('body');
  });

  it('distinguishes an entirely suppressed catalog from a verified empty list without disclosing why', async () => {
    const reply = vi.spyOn(globalThis, 'fetch');
    const discover = () => discoverProviderModels('deepseek', secret, new AbortController().signal, () => false);
    reply.mockResolvedValueOnce(json({object:'list', data:[
      {object:'model',id:secret}, {object:'model',id:'prefix-'+secret+'-suffix'},
    ]}));
    expect(await discover()).toEqual({status:'listed',models:[],complete:false});
    reply.mockResolvedValueOnce(json({object:'list',data:[]}));
    expect(await discover()).toEqual({status:'listed',models:[],complete:true});
    reply.mockResolvedValueOnce(json({object:'list',data:Array(2).fill({object:'model',id:'same-id'})}));
    expect(await discover()).toEqual({status:'listed',models:['same-id'],complete:true});
  });

  it('retains the partial signal across a suppressed first Gemini page without exposing the omitted ID', async () => {
    const reply = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({models:[{name:'models/hidden-'+secret}],nextPageToken:'next'}))
      .mockResolvedValueOnce(json({models:[{name:'models/gemini-b'}]}));
    expect(await discoverProviderModels('gemini',secret,new AbortController().signal,()=>true))
      .toEqual({status:'listed',models:['gemini-b'],complete:false});
    expect(reply).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['openai', {object:'list',data:[{object:'model'}]}],
    ['anthropic', {data:[{type:'model',id:null}],has_more:false}],
    ['deepseek', {object:'list',data:[{object:'model',id:123}]}],
    ['moonshot', {object:'list',data:[{object:'model',id:' '}]}],
    ['gemini', {models:[{name:'models/'}]}],
  ] as const)('rejects %s rows without a model identifier instead of verifying an empty catalog', async (provider, body) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(body));
    expect(await discoverProviderModels(provider, secret, new AbortController().signal, () => false))
      .toEqual({status:'unavailable',reason:'invalid-response'});
  });

  it.each([202, 206])('does not verify a catalog on HTTP %i even with a list-shaped response', async status => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({object:'list',data:[]},{status}));
    expect(await discoverProviderModels('xai',secret,new AbortController().signal,()=>false))
      .toEqual({status:'unavailable',reason:'invalid-response'});
  });

  it('carries unsupported IDs forward as a partial result through the last Gemini page', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({models:[{name:'models/unsupported:id'}],nextPageToken:'next'}))
      .mockResolvedValueOnce(json({models:[{name:'models/gemini-b'}]}));
    expect(await discoverProviderModels('gemini',secret,new AbortController().signal,()=>true))
      .toEqual({status:'listed',models:['gemini-b'],complete:false});
  });

  it('does not turn a nonempty Anthropic catalog into a complete empty list when no IDs are representable', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({data:[{type:'model',id:'x'.repeat(129)}],has_more:false}));
    expect(await discoverProviderModels('anthropic',secret,new AbortController().signal,()=>false))
      .toEqual({status:'listed',models:[],complete:false});
  });

  it('uses Anthropic cursor with no change to vendor origin, reports partial on outbound budget exhaustion', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({data:[{id:'claude-a',type:'model'}],has_more:true,last_id:'claude-a'}))
      .mockResolvedValueOnce(json({data:[{id:'claude-b',type:'model'}],has_more:true,last_id:'claude-b'}));
    const acquire = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(await discoverProviderModels('anthropic', secret, new AbortController().signal, acquire))
      .toEqual({status:'listed', models:['claude-a','claude-b'], complete:false});
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.anthropic.com/v1/models?limit=100',
      'https://api.anthropic.com/v1/models?limit=100&after_id=claude-a',
    ]);
    expect(fetch.mock.calls[1]?.[1]?.headers).toEqual({accept:'application/json','x-api-key':secret,'anthropic-version':'2023-06-01'});
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it('normalizes Gemini resource IDs and treats the opaque page token only as an encoded parameter', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({models:[{name:'models/gemini-a'}], nextPageToken:'reserved/+?='}))
      .mockResolvedValueOnce(json({models:[{name:'models/gemini-b'}]}));
    expect(await discoverProviderModels('gemini', secret, new AbortController().signal, () => true))
      .toEqual({status:'listed', models:['gemini-a','gemini-b'], complete:true});
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100',
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&pageToken=reserved%2F%2B%3F%3D',
    ]);
    expect(fetch.mock.calls[1]?.[1]?.headers).toEqual({accept:'application/json','x-goog-api-key':secret});
  });

  it.each([[401,'authentication-rejected'],[403,'permission-rejected'],[402,'payment-required'],[429,'rate-limited'],[302,'provider-unavailable']])(
    'reports only defensible detail for HTTP %s, without following a redirect', async (status, reason) => {
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({message:secret}, {
        status:Number(status), headers:{location:'https://example.test'},
      }));
      expect(await discoverProviderModels('deepseek', secret, new AbortController().signal, () => true))
        .toEqual({status:'unavailable', reason});
      expect(fetch).toHaveBeenCalledTimes(1);
    });

  it('does not publish a repeated or malformed page as usable metadata', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      json({models:[{name:'models/record'}],nextPageToken:'loop'}));
    expect(await discoverProviderModels('gemini',secret,new AbortController().signal,()=>true))
      .toEqual({status:'unavailable',reason:'invalid-response'});
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

const auth: GatewayConfig['auth'] = {
  strategy:'api-key',
  apiKeys:[{name:'caller',key:'model-caller-fixture'}, {name:'manager',key:'model-manager-fixture'},
    {name:'other',key:'model-other-fixture'}],
};
const headers = (key = 'model-manager-fixture') => ({authorization:'Bearer ' + key, 'content-type':'application/json'});

describe('Gateway catalog discovery', () => {
  it('pins manager refreshes and cached pages to the saved slot, including late catalog rejections',async ()=>{
    const slot={models:['configured'],clientIds:['key:caller'],credentialSource:'managed-memory' as const};
    const gw=new Gateway({
      auth:{...auth,apiKeys:[...auth.apiKeys!,{name:'manager2',key:'second-manager-fixture'}]},host:'127.0.0.1',port:0,servers:[],logLevel:'error',modelHub:{
      credentialManagement:{mode:'memory',managerClientIds:['key:manager','key:manager2']},deepseek:slot,qwen:slot,
    }});
    const seen:boolean[]=[];
    let responseCode=200;
    let onRead:()=>Promise<void> = async()=>{};
    const fixture=createServer((req,res)=>{
      seen.push(req.method==='GET' && req.headers.authorization==='Bearer '+secret &&
        req.headers['x-sigilrail-credential-revision']===undefined);
      onRead().then(()=>res.writeHead(responseCode,{'content-type':'application/json'}).end(JSON.stringify({
        object:'list',data:[{object:'model',id:'configured'}],
      })),()=>res.writeHead(500).end());
    });
    try {
      await new Promise<void>(resolve=>fixture.listen(0,'127.0.0.1',resolve));
      vi.spyOn(globalThis,'fetch').mockImplementation((target,options)=>{
        if (target!=='https://api.deepseek.com/models') throw Error('Unexpected provider request');
        return realFetch('http://127.0.0.1:'+(fixture.address() as AddressInfo).port+'/models',options);
      });
      await gw.start();
      const base='http://127.0.0.1:'+gw.address()!.port+'/api/v1/ai';
      const {credentials}=await (await realFetch(base+'/credentials',{headers:headers()})).json();
      const save=async (provider:string,expectedRevision:string)=>{
        const result=await realFetch(base+'/credentials/'+provider,{method:'PUT',headers:headers(),
          body:JSON.stringify({expectedRevision,secret})});
        expect(result.status).toBe(200);
        return (await result.json()).revision as string;
      };
      const revision=(provider:string)=>credentials.find((c:{provider:string})=>c.provider===provider).revision as string;
      let current=await save('deepseek',revision('deepseek'));
      const manual=await save('qwen',revision('qwen'));
      const read=(expected:string,method='GET',provider='deepseek',actor?:string)=>
        realFetch(base+'/models/discovery/'+provider,{method,headers:{...headers(actor),'X-Sigilrail-Credential-Revision':expected}});
      const conflict=async (r:Response)=>{
        expect(r.status).toBe(409);
        expect(r.headers.get('cache-control')).toBe('no-store');
        expect(await r.json()).toEqual({error:'discovery-context-changed'});
      };
      let manualView:string|undefined;
      for (const method of ['GET','POST']) {
        for (const rev of [current,manual,'invalid']) {
          const denied=await read(rev,method,'deepseek','model-caller-fixture');
          expect(denied.status).toBe(403);
          expect(await denied.json()).toEqual({error:'model-discovery-denied'});
        }
        expect((await read(current+','+manual,method)).status).toBe(400);
        await conflict(await read(manual,method));
        await conflict(await read(current,method,'qwen'));
        const local=await read(manual,method,'qwen');
        expect(local.headers.get('cache-control')).toBe('no-store');
        const page=await local.json();
        expect(page).toMatchObject({status:'manual',slotRevisionMatched:true});
        expect(page.catalogViewId).toMatch(/^[a-f0-9-]{36}$/);
        expect(page.catalogViewId).not.toBe(manual);
        if (manualView) expect(page.catalogViewId).toBe(manualView);
        manualView=page.catalogViewId;
      }
      // A replacement while the Gateway is processing the local rate decision
      // must be observed before any supplier traffic.
      const router=gw['router']!;
      const take=router.takeRateLimit;
      vi.spyOn(router,'takeRateLimit').mockImplementationOnce(async req=>{
        const decision=await take(req);
        current=await save('deepseek',current);
        return decision;
      });
      await conflict(await read(current,'POST'));
      expect(seen).toHaveLength(0);
      // The fixture completes its reply after another authenticated write. Even
      // replacing with the same material must invalidate the old observation.
      onRead=async()=>{ current=await save('deepseek',current); };
      for (const status of [200,401]) {
        responseCode=status;
        const prior=current;
        await conflict(await read(prior,'POST'));
        expect(current).not.toBe(prior);
        await conflict(await read(prior,'POST'));
        expect(await (await read(current)).json()).toMatchObject({status:'unchecked',models:[]});
      }
      expect(seen).toHaveLength(2);
      onRead=async()=>{};
      const rejected=await read(current,'POST');
      expect(rejected.status).toBe(502);
      expect(await rejected.json()).toEqual({error:'provider-discovery-unavailable',reason:'authentication-rejected'});
      responseCode=200;
      const response=await read(current,'POST');
      expect(response.headers.get('vary')).toMatch(/X-Sigilrail-Credential-Revision/i);
      const verified=await response.json();
      expect(verified).toMatchObject({status:'listed',slotRevisionMatched:true,models:[{id:'configured'}]});
      expect(JSON.stringify(verified)).not.toContain(current);
      expect(verified.catalogViewId).toMatch(/^[a-f0-9-]{36}$/);
      expect(verified.catalogViewId).not.toBe(manualView);
      const peer=await (await read(current,'GET','deepseek','second-manager-fixture')).json();
      expect(peer.catalogViewId).toMatch(/^[a-f0-9-]{36}$/);
      expect(peer.catalogViewId).not.toBe(verified.catalogViewId);
      expect((await (await read(current)).json()).catalogViewId).toBe(verified.catalogViewId);
      await conflict(await read(manual));
      expect(await (await read(current)).json()).toMatchObject({status:'listed',slotRevisionMatched:true,
        catalogViewId:verified.catalogViewId});
      expect(seen).toEqual([true,true,true,true]);
      // A deliberate refresh rotates the view even for byte-identical metadata.
      const next=await (await read(current,'POST')).json();
      expect(next.catalogViewId).toMatch(/^[a-f0-9-]{36}$/);
      expect(next.catalogViewId).not.toBe(verified.catalogViewId);
      expect((await (await read(current)).json()).catalogViewId).toBe(next.catalogViewId);
      expect(seen).toEqual([true,true,true,true,true]);
      // The Playground caller cannot pin a manager revision. A late rejection
      // for an old revision must not diagnose the replacement, even for an
      // identical secret. This is the last available outbound request.
      responseCode=401;
      onRead=async()=>{ current=await save('deepseek',current); };
      const caller={headers:headers('model-caller-fixture')};
      const path=base+'/models/discovery/deepseek';
      await conflict(await realFetch(path,{...caller,method:'POST'}));
      expect(await (await realFetch(path,caller)).json()).toMatchObject({status:'unchecked',models:[]});
      expect(seen).toEqual(Array(6).fill(true));
    } finally {
      await gw.stop();
      if (fixture.listening) await new Promise<void>(resolve=>{
        fixture.closeAllConnections();
        fixture.close(()=>resolve());
      });
    }
  });

  it.each(['memory','encrypted-local'] as const)('scopes %s managed catalog separately from model call authorization', async mode => {
    const dir = mkdtempSync(join(tmpdir(),'sigil-discovery-'));
    const keyRef = 'SIGILRAIL_MODEL_VAULT_DISCOVERY_TEST';
    vi.stubEnv(keyRef, randomBytes(32).toString('base64url'));
    const slot = { models:['authorized-model'], clientIds:['key:caller'] };
    const modelHub: NonNullable<GatewayConfig['modelHub']> = {
      deepseek:{...slot,discoveryCacheSeconds:5,credentialSource:mode === 'memory' ? 'managed-memory' : 'managed-encrypted'},
      qwen:{...slot,apiKeyEnv:'SIGILRAIL_PROVIDER_QWEN_DISCOVERY_TEST'},
      credentialManagement:mode === 'memory' ? {mode,managerClientIds:['key:manager']} :
        {mode: 'encrypted-local',managerClientIds:['key:manager'],file:join(dir,'vault.db'),
          storeId:randomUUID(),masterKeyEnv:keyRef,keyId:'discovery-fixture',keyVersion:1},
    };
    let gateway: Gateway | undefined;
    const seen: Array<{ url: string|undefined; method:string|undefined; auth:string|undefined }> = [];
    let rows: Array<{object:string; id?:string}> = [ {object:'model',id:'unconfigured-model'}, {object:'model',id:'authorized-model'}, {object:'model',id:secret} ];
    const fixture = createServer((req,res) => {
      seen.push({url:req.url, method:req.method, auth:req.headers.authorization});
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({object:'list',
        data:rows}));
    });
    try {
      if (mode === 'encrypted-local') (await EncryptedModelHubCredentials.open(modelHub,true)).clear();
      await new Promise<void>(resolve => fixture.listen(0,'127.0.0.1',resolve));
      vi.spyOn(globalThis,'fetch').mockImplementation((target,options) => {
        if (target !== 'https://api.deepseek.com/models') throw Error('Unexpected provider request');
        return realFetch('http://127.0.0.1:' + (fixture.address() as AddressInfo).port + '/models', options);
      });
      gateway = new Gateway({ auth, modelHub, host:'127.0.0.1', port:0, servers:[], logLevel:'error' });
      await gateway.start();
      const base = 'http://127.0.0.1:' + gateway.address()!.port + '/api/v1/ai';
      const endpoint = base+'/models/discovery/deepseek';
      const caller = {headers:headers('model-caller-fixture')};
      const response = await realFetch(base+'/credentials',{headers:headers()});
      const {credentials:[credential]} = await response.json();
      const save = (revision: string, value: string) => realFetch(base+'/credentials/deepseek', {
        headers:headers(), method:'PUT',body:JSON.stringify({expectedRevision:revision,secret:value}),
      });
      const stored = await save(credential.revision,secret);
      expect(stored.status).toBe(200);
      const {revision} = await stored.json();
      const pinned = {...headers(),'X-Sigilrail-Credential-Revision':revision};
      const refreshed = await realFetch(endpoint,{headers:headers(),method:'POST'});
      expect(refreshed.status).toBe(200);
      const observed = await refreshed.json();
      expect(observed).not.toHaveProperty('slotRevisionMatched');
      expect(observed).not.toHaveProperty('catalogViewId');
      const first=await realFetch(endpoint+'?offset=0&limit=1',{headers:pinned});
      expect(first.headers.get('cache-control')).toBe('no-store');
      const page=await first.json();
      expect(page).toMatchObject({status:'listed',slotRevisionMatched:true,total:2,nextOffset:1});
      expect(page.catalogViewId).toMatch(/^[a-f0-9-]{36}$/);
      const page2=await (await realFetch(endpoint+'?offset=1&limit=1',{headers:pinned})).json();
      expect(page2.catalogViewId).toBe(page.catalogViewId);
      expect(await (await realFetch(endpoint,caller)).json()).not.toHaveProperty('catalogViewId');
      expect(observed.expiresInMs).toBeGreaterThan(0);
      expect(observed.expiresInMs).toBeLessThanOrEqual(5000);
      expect(observed).toMatchObject({status:'listed',complete:false,total:2,
        models:[{id:'unconfigured-model',configuredForGateway:false},{id:'authorized-model',configuredForGateway:true}]});
      expect(await (await realFetch(endpoint+'?offset=0&limit=1&search=unconfigured',{headers:headers()})).json())
        .toMatchObject({total:1,nextOffset:null,models:[{id:'unconfigured-model'}]});
      expect(await (await realFetch(endpoint+'?limit=1',{headers:headers()})).json()).toMatchObject({total:2,nextOffset:1});
      expect((await realFetch(endpoint+'?limit=51',{headers:headers()})).status).toBe(400);
      expect((await realFetch(endpoint+'?search=unconfigured',caller)).status).toBe(400);
      expect(await (await realFetch(endpoint,caller)).json()).toMatchObject({models:[
        {id:'authorized-model',verification:'listed-by-provider',entitlement:'unknown'},
      ]});
      expect((await realFetch(endpoint,{headers:headers('model-other-fixture')})).status).toBe(403);
      expect((await realFetch(base+'/models',{headers:headers()})).status).toBe(403);
      expect((await realFetch(base+'/inference',{ ...caller,method:'POST',body:JSON.stringify({
        provider:'deepseek',model:'unconfigured-model',input:'must not dispatch',
      }) })).status).toBe(403);
      expect(await (await realFetch(base+'/models/discovery/qwen',{...caller,method:'POST'})).json())
        .toMatchObject({status:'manual',complete:null,models:[{id:'authorized-model',verification:'operator-configured'}]});
      expect(seen).toEqual([{url:'/models',method:'GET',auth:'Bearer '+secret}]);
      expect((await save(revision,'rotated-fixture-credential')).status).toBe(200);
      for (const method of ['GET','POST']) {
        const stale=await realFetch(endpoint,{method,headers:pinned});
        expect(stale.status).toBe(409);
        expect(await stale.json()).toEqual({error:'discovery-context-changed'});
      }
      expect(await (await realFetch(endpoint,caller)).json()).toMatchObject({status:'unchecked',models:[]});
      // A new credential may expose IDs the preview cannot safely represent.
      // The manager's cached search must not turn a partial result into proof of absence.
      rows = [{object:'model',id:'authorized-model'}, {object:'model',id:'unsupported/id'}];
      const partial = await (await realFetch(endpoint,{headers:headers(),method:'POST'})).json();
      expect(partial).toMatchObject({status:'listed',complete:false,total:1,models:[{id:'authorized-model'}]});
      expect(JSON.stringify(partial)).not.toContain('unsupported/id');
      expect(await (await realFetch(endpoint+'?search=unsupported',{headers:headers()})).json())
        .toMatchObject({status:'listed',complete:false,total:0,models:[]});
      rows = [{object:'model',id:'prefix-rotated-fixture-credential'}];
      const withheld = await (await realFetch(endpoint,{headers:headers(),method:'POST'})).json();
      expect(withheld).toMatchObject({status:'listed',complete:false,total:0,models:[]});
      expect(withheld).not.toHaveProperty('reason');
      expect(JSON.stringify(withheld)).not.toContain('rotated-fixture-credential');
      expect(await (await realFetch(endpoint,{headers:headers()})).json()).toEqual({
        ...withheld, expiresInMs: expect.any(Number),
      });
      rows = [{object:'model',id:'authorized-model'}, {object:'model'}];
      const invalid = await realFetch(endpoint,{headers:headers(),method:'POST'});
      expect(invalid.status).toBe(502);
      expect(await invalid.json()).toEqual({error:'provider-discovery-unavailable',reason:'invalid-response'});
      expect(await (await realFetch(endpoint,{headers:headers()})).json())
        .toMatchObject({status:'unchecked',complete:null,models:[]});
      expect(seen.slice(1)).toEqual(Array(3).fill({url:'/models',method:'GET',auth:'Bearer rotated-fixture-credential'}));
    } finally {
      await gateway?.stop();
      if (fixture.listening) await new Promise<void>(resolve => {
        fixture.closeAllConnections();
        fixture.close(() => resolve());
      });
      rmSync(dir,{recursive:true,force:true});
    }
  });
});
