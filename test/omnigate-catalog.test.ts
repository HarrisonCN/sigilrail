import { afterEach, describe, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';
import type { GatewayConfig } from '../src/utils/types.js';

const keyA = 'omnigate-local-test-key-a';
const keyB = 'omnigate-local-test-key-b';
const auth = { strategy: 'api-key' as const, apiKeys: [{name:'a',key:keyA}, {name:'b',key:keyB}] };
const hub = ModelHubSchema.parse({
  openaiCompatibleCatalog:true,
  openai:{ apiKeyEnv:'SIGILRAIL_PROVIDER_OMNIGATE_A', models:['fixture-common','fixture-openai'], clientIds:['key:a'] },
  anthropic:{ apiKeyEnv:'SIGILRAIL_PROVIDER_OMNIGATE_B', models:['fixture-common'], clientIds:['key:a','key:b'] },
});
const local = globalThis.fetch;

describe('OMNIGATE SDK-compatible read-only catalog', () => {
  let gateway: Gateway | undefined;
  afterEach(async () => { await gateway?.stop(); gateway = undefined; vi.restoreAllMocks(); });
  async function start(extra: Partial<GatewayConfig> = {}) {
    gateway = new Gateway({ host:'127.0.0.1', port:0, logLevel:'error', servers:[], auth, modelHub:hub, ...extra });
    await gateway.start();
    return 'http://127.0.0.1:' + gateway.address()!.port;
  }
  function get(url:string, key?:string, extra: Record<string,string> = {}) {
    return local(url, {headers:{...(key ? { Authorization:'Bearer '+key } : {}), ...extra}});
  }

  it('projects only caller-allowed aliases and retrieves encoded qualified IDs without upstream calls', async () => {
    const outward = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('No upstream is expected'));
    const url = await start();
    const listed = await get(url+'/v1/models',keyA);
    expect(listed.status).toBe(200);
    expect(listed.headers.get('cache-control')).toBe('no-store');
    const {object,data} = await listed.json();
    expect(object).toBe('list');
    expect(data.map((row:{id:string}) => row.id)).toEqual([
      'openai/fixture-common','openai/fixture-openai','anthropic/fixture-common',
    ]);
    expect(data.every((row:{created:number;object:string;owned_by:string}) =>
      row.object==='model' && row.owned_by==='sigilrail' && Number.isSafeInteger(row.created) && row.created>0)).toBe(true);
    const retrieved = await get(url+'/v1/models/'+encodeURIComponent('openai/fixture-common'),keyA);
    expect(await retrieved.json()).toEqual(data[0]);
    expect(retrieved.headers.get('cache-control')).toBe('no-store');
    // Absence and a known alias restricted to another caller are indistinguishable.
    const hidden = await get(url+'/v1/models/'+encodeURIComponent('openai/fixture-common'),keyB);
    const missing = await get(url+'/v1/models/'+encodeURIComponent('openai/missing'),keyB);
    expect([hidden.status,missing.status]).toEqual([404,404]);
    expect(await hidden.json()).toEqual(await missing.json());
    const b = await (await get(url+'/v1/models',keyB)).json();
    expect(b.data.map((row:{id:string})=>row.id)).toEqual(['anthropic/fixture-common']);
    expect((await get(url+'/v1/models',undefined)).status).toBe(401);
    expect((await get(url+'/v1/models','wrong-key')).status).toBe(401);
    expect((await get(url+'/v1/models?anything=1',keyA)).status).toBe(400);
    expect((await get(url+'/v1/models',keyA,{Origin:'https://outside.invalid'})).status).toBe(403);
    expect((await get(url+'/v1/models',keyA,{'Sec-Fetch-Site':'cross-site'})).status).toBe(403);
    expect((await get(url+'/v1/models/fixture-common',keyA)).status).toBe(404);
    expect((await local(url+'/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+keyA}})).status).toBe(404);
    expect(outward).not.toHaveBeenCalled();
  });

  it('keeps the existing native projection and legacy MCP tools bridge independent', async () => {
    const url = await start({openai:{enabled:true,path:'/openai/v1'}});
    expect(await (await get(url+'/api/v1/ai/models',keyB)).json()).toEqual({
      models:[{provider:'anthropic',id:'fixture-common',modalities:['text'],verification:'operator-configured'}],
    });
    expect((await get(url+'/openai/v1/tools',keyA)).status).toBe(200);
    expect((await get(url+'/openai/v1/models',keyA)).status).toBe(404);
  });

  it('does not install the optional surface by default and rejects unknown setting values', async () => {
    const {openaiCompatibleCatalog: _disabled, ...disabled} = hub;
    const url = await start({modelHub:disabled});
    expect((await get(url+'/v1/models',keyA)).status).toBe(404);
    expect((await get(url+'/api/v1/ai/models',keyA)).status).toBe(200);
    expect(ModelHubSchema.safeParse({...hub,openaiCompatibleCatalog:'true'}).success).toBe(false);
  });

  it('fails closed under incompatible governance and refuses scoped credentials', async () => {
    const governed = await start({costs:{enabled:true}});
    expect((await get(governed+'/v1/models',keyA)).status).toBe(404);
    await gateway!.stop();
    const scoped = await start({auth:{strategy:'api-key',apiKeys:[
      {name:'a',key:keyA,tools:['allowed']},
    ]}});
    expect((await get(scoped+'/v1/models',keyA)).status).toBe(403);
  });
});
