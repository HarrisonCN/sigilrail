import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { validateConfig } from '../src/config/loader.js';

const realFetch = fetch;
const gatewayKey = 'provider-expansion-fixture-gateway';
const model = 'contract-test-model';
const auth = { strategy: 'api-key' as const, apiKeys: [{name:'runner', key:gatewayKey}] };
const cases = [
  { id: 'xai', endpoint:'https://api.x.ai/v1/responses', limit:'max_output_tokens',
    usage: { input_tokens: 15, output_tokens: 9, total_tokens: 24,
      input_tokens_details: {cached_tokens: 5}, output_tokens_details: {reasoning_tokens: 3} },
    expected: {cachedInputTokens: 5, cacheWriteTokens: null, reasoningTokens: 3} },
  { id: 'deepseek', endpoint:'https://api.deepseek.com/chat/completions', limit:'max_tokens',
    usage: {prompt_tokens: 15, completion_tokens: 9, total_tokens: 24, prompt_cache_hit_tokens: 7},
    expected: {cachedInputTokens: 7, cacheWriteTokens: null, reasoningTokens: null} },
  { id: 'moonshot', endpoint:'https://api.moonshot.ai/v1/chat/completions', limit:'max_completion_tokens',
    usage: {prompt_tokens: 15, completion_tokens: 9, total_tokens: 24, cached_tokens: 3,
      prompt_tokens_details: {cache_write_tokens: 4}},
    expected: {cachedInputTokens: 3, cacheWriteTokens: 4, reasoningTokens: null} },
  { id: 'qwen', endpoint:'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions', limit:'max_tokens',
    usage: {prompt_tokens: 15, completion_tokens: 9, total_tokens: 24,
      completion_tokens_details: {reasoning_tokens: 2}},
    expected: {cachedInputTokens: null, cacheWriteTokens: null, reasoningTokens: 2} },
  { id: 'zai', endpoint:'https://api.z.ai/api/paas/v4/chat/completions', limit:'max_tokens',
    usage: {prompt_tokens: 15, completion_tokens: 9, total_tokens: 24,
      prompt_tokens_details: {cached_tokens: 4}},
    expected: {cachedInputTokens: 4, cacheWriteTokens: null, reasoningTokens: null} },
] as const;

describe('expanded Model Hub native HTTP contracts', () => {
  let gateway: Gateway | undefined;
  let upstream: Server | undefined;

  afterEach(async () => {
    await gateway?.stop(); gateway = undefined;
    if (upstream) {
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream!.close(() => resolve()));
      upstream = undefined;
    }
    vi.restoreAllMocks(); vi.unstubAllEnvs();
  });

  it.each(cases)('dispatches only the configured $id contract to its pinned destination', async c => {
    const ref = 'SIGILRAIL_PROVIDER_' + c.id.toUpperCase() + '_TEST';
    const secret = 'dedicated-fixture-secret-' + c.id;
    vi.stubEnv(ref,secret);
    const requested = {provider:c.id, model, input:'Local HTTP contract fixture'};
    const outText = 'Visible test answer';
    const resolved = 'resolved-contract-fixture';
    const response = c.id === 'xai'
      ? { object:'response', status:'completed', model:resolved, output:[
        {type:'reasoning',summary:[{text:'never expose reasoning'}]},
        {type:'message',role:'assistant',content:[{type:'output_text',text:outText}]}], usage:c.usage }
      : { id:'fixture', ...(c.id === 'zai' ? {} : {object:'chat.completion'}), model:resolved,
        choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:outText,reasoning_content:'never expose reasoning'}}], usage:c.usage };
    let envelope: unknown = response;
    let redirect = false;
    const seen: Array<{url:string; token:string|undefined; body:unknown}> = [];
    upstream = createServer((req,res) => {
      let body='';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        seen.push({url:req.url!,token:req.headers.authorization,body:JSON.parse(body)});
        if (redirect) res.writeHead(302,{location:'https://unused.invalid/path'}).end();
        else res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(envelope));
      });
    });
    await new Promise<void>(resolve => upstream!.listen(0,'127.0.0.1',resolve));
    const fixture = 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port;
    const dispatch = vi.spyOn(globalThis,'fetch').mockImplementation((target, options) => {
      if (String(target) !== c.endpoint) throw new Error('Unapproved provider destination');
      return realFetch(fixture+new URL(c.endpoint).pathname, options);
    });
    const parsedHub = validateConfig({version:13,host:'127.0.0.1',port:3000,servers:[],auth,
      modelHub:{openaiCompatibleCatalog:true,openaiCompatibleInference:true,[c.id]:{apiKeyEnv:ref,clientIds:['key:runner'],models:[model],maxOutputTokens:144}}}).modelHub;
    gateway = new Gateway({host:'127.0.0.1',port:0,servers:[],auth,modelHub:parsedHub,logLevel:'error'});
    await gateway.start();
    const url = 'http://127.0.0.1:' + gateway.address()!.port + '/api/v1/ai';
    const headers = {authorization:'Bearer '+gatewayKey,'content-type':'application/json'};
    const call=(value:unknown=requested)=>realFetch(url+'/inference',{method:'POST',headers,body:JSON.stringify(value)});
    const catalog=await realFetch(url+'/models',{headers});
    expect(await catalog.json()).toEqual({models:[{provider:c.id,id:model,modalities:['text'],verification:'operator-configured'}]});
    expect((await call({...requested,model:'other-fixture'})).status).toBe(403);
    expect(seen).toHaveLength(0);

    const answer=await (await call()).json();
    expect(answer).toMatchObject({provider:c.id,actualModel:resolved,status:'completed',text:outText,
      usage:{inputTokens:15,outputTokens:9,totalTokens:24,...c.expected}});
    expect(JSON.stringify(answer)).not.toContain('never expose reasoning');
    expect(seen).toEqual([{ url:new URL(c.endpoint).pathname, token:'Bearer '+secret,
      body:c.id==='xai' ? {model,input:requested.input,max_output_tokens:144,store:false}
        : {model,messages:[{role:'user',content:requested.input}],[c.limit]:144,stream:false} }]);

    const sdk=(max_output_tokens:number)=>realFetch(new URL('/v1/responses',url),{
      method:'POST',headers,body:JSON.stringify({model:c.id+'/'+model,input:requested.input,max_output_tokens})});
    const tooHigh=await sdk(145);
    expect(tooHigh.status).toBe(400);
    expect(await tooHigh.json()).toMatchObject({error:{code:'model_output_limit_exceeds_policy'}});
    expect(seen).toHaveLength(1);
    const lower=await sdk(32);
    expect(lower.status).toBe(200);
    expect(await lower.json()).toMatchObject({model:c.id+'/'+model,max_output_tokens:32,usage:{total_tokens:24}});
    expect(seen[1]).toEqual({url:new URL(c.endpoint).pathname,token:'Bearer '+secret,
      body:c.id==='xai'?{model,input:requested.input,max_output_tokens:32,store:false}
        :{model,messages:[{role:'user',content:requested.input}],[c.limit]:32,stream:false}});

    const chatLimit=(option:Record<string,number>)=>realFetch(new URL('/v1/chat/completions',url),{
      method:'POST',headers,body:JSON.stringify({model:c.id+'/'+model,messages:[{role:'user',content:requested.input}],...option})});
    const excessive=await chatLimit({max_tokens:145});
    expect(excessive.status).toBe(400);
    expect(await excessive.json()).toMatchObject({error:{code:'model_output_limit_exceeds_policy'}});
    expect(seen).toHaveLength(2);
    const chatResult=await chatLimit({max_tokens:32});
    expect(chatResult.status).toBe(200);
    expect(await chatResult.json()).toMatchObject({object:'chat.completion',model:c.id+'/'+model,usage:{total_tokens:24}});
    expect(seen[2]).toEqual(seen[1]);
    const completion=await chatLimit({max_completion_tokens:32});
    if(c.id==='moonshot'){
      expect(completion.status).toBe(200);
      expect(seen[3]).toEqual(seen[1]);
    } else {
      expect(completion.status).toBe(400);
      expect(seen).toHaveLength(3);
    }

    if (c.id === 'xai') envelope={...response,status:'incomplete',output:[]};
    else if (c.id === 'zai') envelope={...response,choices:[{index:0,finish_reason:'sensitive'}]};
    else envelope={...response,choices:[{index:0,finish_reason:c.id==='deepseek'?'insufficient_system_resource':'length',
      message:{role:'assistant',content:'Partial'}}]};
    expect(await (await call()).json()).toMatchObject({status:c.id==='zai'?'failed':'incomplete',
      usage:{totalTokens:24}});

    redirect=true;
    expect(await (await call()).json()).toMatchObject({status:'unknown',error:'provider-outcome-unknown'});
    expect(seen).toHaveLength(c.id==='moonshot'?6:5);
    expect(dispatch).toHaveBeenCalledTimes(c.id==='moonshot'?6:5);
  });
});
