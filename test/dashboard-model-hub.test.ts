import { readFileSync } from 'node:fs';
import { Script, createContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const code = html.slice(html.indexOf('const modelHubProviderNames'), html.indexOf('// ─── Temporary provider credentials'));
const configured = {provider:'openai',id:'operator-test',modalities:['text'],verification:'operator-configured'};
class Control {
  value = '';
  textContent = '';
  disabled = false;
  hidden = false;
  options: unknown[] = [];
  dataset: Record<string, string> = {};
  listeners: Record<string, EventListener> = {};
  replaceChildren(...options: unknown[]) { this.options = options; this.value = ''; }
  addEventListener(event: string, listener: EventListener) { this.listeners[event] = listener; }
}
function harness(api: ReturnType<typeof vi.fn>, {demo = false, key = 'fixture-gateway-key'} = {}) {
  const elements = new Map<string, Control>();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Control());
    return elements.get(id)!;
  };
  const ctx = createContext({
    $: el, api, t: (key: string) => key, getKey: () => key,
    window: {__MCP_GATEWAY_DEMO__:demo}, lang:'en', AbortController, setTimeout, clearTimeout, TextEncoder,
    Option: class { constructor(public textContent: string, public value: string) {} },
  });
  new Script(code).runInContext(ctx);
  return {el, check:ctx.mhCheck as () => Promise<void>, load: ctx.mhLoad as () => Promise<void>, reset: ctx.mhReset as () => void,
    submit: () => (ctx.mhSend as Function)({preventDefault: vi.fn()}) as Promise<void>};
}

describe('AI Model Hub dashboard actions', () => {
  it('only uses the two Gateway endpoints, only displays reported values, and renders literal output', async () => {
    const raw = '<img src=x onerror=alert(1)>hello';
    const api = vi.fn()
      .mockResolvedValueOnce({models:[configured,{...configured,id:'not-verified',verification:'unknown'}]})
      .mockResolvedValueOnce({provider:'openai',requestedModel:'operator-test',actualModel:'test-snapshot',text:raw,usage:{inputTokens:12},status:'completed',attemptId:'12345678-9abc-4def-8123-456789abcdef'});
    const h = harness(api);
    await h.load();
    expect(h.el('#mhCheck').disabled).toBe(true); // Legacy catalog: normal inference remains available.
    expect(h.el('#mhModel').options).toHaveLength(2); // Placeholder and the one verified entry.
    h.el('#mhPrompt').value = 'Fixture only';
    await h.submit();
    expect(api.mock.calls.map(([url]) => url)).toEqual(['/ai/models','/ai/inference']);
    expect(api.mock.calls[0]?.[1]).toMatchObject({redirect:'error'});
    const options = api.mock.calls[1]?.[1];
    expect(options).toMatchObject({method:'POST',redirect:'error'});
    expect(JSON.parse(options.body)).toEqual({provider:'openai',model:'operator-test',input:'Fixture only'});
    expect(h.el('#mhResponse').textContent).toBe(raw);
    expect(h.el('#mhInputTokens').textContent).toBe('12');
    expect(h.el('#mhOutputTokens').textContent).toBe('tiUnknown');
    expect(h.el('#mhActual').textContent).toBe('test-snapshot');
    expect(h.el('#mhAttempt').textContent).toBe('12345678-9abc-4def-8123-456789abcdef');
    h.reset();
    expect(h.el('#mhResponse').textContent).toBe('mhNoResult');
    expect(h.el('#mhPrompt').value).toBe('');
    expect(h.el('#mhFacts').hidden).toBe(true);
  });

  it('checks one configured ID on demand without sending the prompt or changing the grant', async () => {
    const at = '2026-01-01T00:00:00.000Z';
    const row = {id:configured.id,verification:'listed-by-provider',entitlement:'unknown'};
    const listed = {status:'listed',provider:configured.provider,checkedAt:at,models:[row]};
    const api = vi.fn().mockResolvedValueOnce({models:[{...configured,catalog:'provider'}]})
      .mockResolvedValueOnce(listed)
      .mockResolvedValueOnce({...listed,models:[]}) // legacy OpenAI: no completeness field
      .mockResolvedValueOnce({...listed,models:[],complete:true})
      .mockResolvedValueOnce({...listed,provider:'gemini'})
      .mockResolvedValueOnce({...listed,models:[row,{...row,id:'not-granted'}]})
      .mockResolvedValueOnce({...listed,models:[{...row,configuredForGateway:true}]})
      .mockRejectedValueOnce({status:403,body:{reason:'private'}})
      .mockRejectedValueOnce({status:429})
      .mockRejectedValueOnce({status:502,body:{reason:'authentication-rejected'}})
      .mockRejectedValueOnce({status:502,body:{reason:'private'}});
    const h = harness(api);
    await h.load();
    expect(api).toHaveBeenCalledTimes(1);
    h.el('#mhPrompt').value='Keep local';
    for (const status of [at+' · mhCheckMatch',at+' · mhCheckPartial',at+' · mhCheckMiss',
      'mdFailure','mdFailure','mdFailure','mhDenied','mdRate','mdAuth','mdFailure']) {
      await h.check();
      expect(h.el('#mhCheckState').textContent).toBe(status);
      expect(h.el('#mhModel').options).toHaveLength(2);
      expect(h.el('#mhPrompt').value).toBe('Keep local');
    }
    for (const [url,opts] of api.mock.calls.slice(1)) {
      expect(url).toBe('/ai/models/discovery/openai');
      expect(opts).toMatchObject({method:'POST',redirect:'error'});
      expect(opts).not.toHaveProperty('body');
    }
  });

  it('ignores a late response after changing the selected model, even if the body decoded', async () => {
    let release!: (v:unknown)=>void;
    const api = vi.fn().mockResolvedValueOnce({models:[{...configured,catalog:'provider'},{...configured,provider:'qwen',catalog:'manual'}]})
      .mockImplementationOnce(()=>new Promise(resolve=>{ release=resolve; }))
      .mockResolvedValueOnce({provider:'qwen',status:'manual',complete:null,checkedAt:null,
        models:[{id:configured.id,verification:'operator-configured',entitlement:'unknown'}]});
    const h = harness(api);
    await h.load();
    const select = h.el('#mhModel');
    select.value = 'openai/operator-test';
    const pending = h.check();
    await h.check();
    expect(api).toHaveBeenCalledTimes(2);
    select.value = 'qwen/operator-test';
    select.listeners.change!({} as Event);
    expect(api.mock.calls[1]?.[1].signal.aborted).toBe(true);
    await h.check();
    expect(api.mock.calls[2]?.[1].method).toBe('GET');
    release({status:'listed',checkedAt:'2026-01-01T00:00:00.000Z',provider:'openai',models:[]});
    await pending;
    expect(h.el('#mhCheckState').textContent).toBe('mdManual');
    h.reset();
    expect(h.el('#mhCheckState').textContent).toBe('');
    expect(h.el('#mhCheck').disabled).toBe(true);
  });

  it('keeps identical model IDs distinct across providers and checks the response binding', async () => {
    const api = vi.fn().mockResolvedValueOnce({models:[configured, {...configured, provider:'gemini'}]})
      .mockResolvedValueOnce({provider:'openai',requestedModel:'operator-test',text:'Wrong provider',status:'completed'});
    const h = harness(api);
    await h.load();
    expect(h.el('#mhModel').options).toHaveLength(3);
    h.el('#mhModel').value = 'gemini/operator-test';
    h.el('#mhPrompt').value = 'Fixture only';
    await h.submit();
    expect(JSON.parse(api.mock.calls[1]?.[1].body)).toEqual({provider:'gemini',model:'operator-test',input:'Fixture only'});
    expect(h.el('#mhState').textContent).toBe('mhUnknownOutcome');
    expect(h.el('#mhResponse').textContent).toBe('mhNoResult');
  });

  it('renders the full eight-provider catalog, with exact binding to the last authorized entry', async () => {
    const providers = ['openai', 'anthropic', 'gemini', 'xai', 'deepseek', 'moonshot', 'qwen', 'zai'];
    const models = providers.flatMap(provider =>
      Array.from({length: 16}, (_, index) => ({...configured, provider, id: 'fixture-' + index})));
    const api = vi.fn().mockResolvedValueOnce({models: [...models, {...configured, provider: 'unregistered'}]})
      .mockResolvedValueOnce({provider:'zai',requestedModel:'fixture-15',text:'Local fixture',status:'completed'});
    const h = harness(api);
    await h.load();
    expect(h.el('#mhModel').options).toHaveLength(129); // The placeholder plus the bounded catalog.
    expect(h.el('#mhModel').options.at(-1)).toMatchObject({textContent:'Z.ai / GLM · fixture-15', value:'zai/fixture-15'});
    h.el('#mhModel').value = 'zai/fixture-15';
    h.el('#mhPrompt').value = 'Local fixture';
    await h.submit();
    expect(JSON.parse(api.mock.calls[1]?.[1].body)).toEqual({provider:'zai',model:'fixture-15',input:'Local fixture'});
    expect(h.el('#mhResponse').textContent).toBe('Local fixture');
  });

  it.each([{demo:true},{key:''}])('makes no request without a live authorized context (%o)', async options => {
    const api = vi.fn(), h = harness(api,options);
    await h.load();
    h.el('#mhPrompt').value = 'Do not send';
    await h.submit();
    expect(api).not.toHaveBeenCalled();
    expect(h.el('#mhSubmit').disabled).toBe(true);
  });

  it('does not resubmit if stopped while an outcome is uncertain', async () => {
    const api = vi.fn().mockResolvedValueOnce({models:[configured]});
    api.mockImplementationOnce((_url,{signal}) => new Promise((_res, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), {once:true});
    }));
    const h = harness(api);
    await h.load();
    h.el('#mhPrompt').value = 'Fixture only';
    const pending = h.submit();
    await h.submit();
    h.el('#mhStop').listeners.click!({} as Event);
    await pending;
    expect(api).toHaveBeenCalledTimes(2);
    expect(h.el('#mhState').textContent).toBe('mhUnknownOutcome');
  });

  it('distinguishes incomplete and undispatched requests without inventing token counts', async () => {
    const api = vi.fn().mockResolvedValueOnce({models:[configured]})
      .mockResolvedValueOnce({provider:'openai',requestedModel:'operator-test',text:'Partial output',status:'incomplete',usage:{outputTokens:7}})
      .mockRejectedValueOnce({status:429,body:{status:'not-dispatched',error:'private text never rendered'}});
    const h = harness(api);
    await h.load();
    h.el('#mhPrompt').value = 'Fixture only';
    await h.submit();
    expect(h.el('#mhState').textContent).toBe('mhIncomplete');
    expect(h.el('#mhTotalTokens').textContent).toBe('tiUnknown');
    expect(h.el('#mhOutputTokens').textContent).toBe('7');
    await h.submit();
    expect(h.el('#mhState').textContent).toBe('mhNotDispatched');
    expect(h.el('#mhResponse').textContent).toBe('mhNoResult');
    expect(api).toHaveBeenCalledTimes(3);
  });

  it('blocks oversized multibyte prompts and fails closed on scoped credentials', async () => {
    const api = vi.fn().mockResolvedValueOnce({models:[configured]}).mockRejectedValueOnce({status:403});
    const h = harness(api);
    await h.load();
    h.el('#mhPrompt').value = '中'.repeat(2800);
    await h.submit();
    expect(api).toHaveBeenCalledTimes(1);
    expect(h.el('#mhState').textContent).toBe('mhInvalid');
    await h.load();
    expect(h.el('#mhState').textContent).toBe('mhDenied');
    expect(h.el('#mhPrompt').disabled).toBe(true);
  });
});
