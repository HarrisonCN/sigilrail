import { readFileSync } from 'node:fs';
import { Script, createContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const providerNames = html.slice(html.indexOf('const modelHubProviderNames'), html.indexOf('const MH_MAX_BYTES'));
const code = providerNames + html.slice(html.indexOf('const mc ='), html.indexOf('// ─── End temporary provider credentials'));
const slot = {provider: 'gemini', configured: false, revision: 'g0'};
const secret = 'fixture-only-provider-key';
class Control {
  disabled = false;
  hidden = false;
  value = '';
  textContent = '';
  dataset: Record<string, string> = {};
  children: unknown[] = [];
  attributes: Record<string, string> = {};
  append(...children: unknown[]) { this.children.push(...children); }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  listeners: Record<string, () => void> = {};
  replaceChildren(...options: unknown[]) { this.children = options; this.value = ''; }
  addEventListener(event: string, listener: () => void) { this.listeners[event] = listener; }
}

function harness(api: ReturnType<typeof vi.fn>, {demo = false, key = 'fixture-gateway-key'} = {}) {
  const elements = new Map<string, Control>();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Control());
    return elements.get(id)!;
  };
  const ctx = createContext({
    $: el, api, t: (name: string) => name, getKey: () => key,
    window: {__MCP_GATEWAY_DEMO__:demo, addEventListener: vi.fn()},
    // The adjacent SI Key controls register a real auth event. This harness
    // only exercises credentials and does not dispatch that event.
    document: {addEventListener: vi.fn(), createElement: () => new Control()},
    AbortController, setTimeout, clearTimeout,
    Option: class { constructor(public textContent: string, public value: string) {} },
  });
  new Script(code).runInContext(ctx);
  return {el, load: ctx.mcLoad as () => Promise<void>, reset: ctx.mcReset as () => void,
    mutate: ctx.mcMutate as (method: string) => Promise<void>};
}

describe('temporary Model Hub credential controls', () => {
  it('labels encrypted persistence without changing the existing slot workflow', async () => {
    const api = vi.fn().mockResolvedValueOnce({credentials:[slot],storage:'encrypted-local'})
      .mockResolvedValueOnce({credentials:[slot]});
    const h = harness(api);
    await h.load();
    expect(h.el('#mcHelp').textContent).toBe('mcEncryptedHelp');
    await h.load();
    expect(h.el('#mcHelp').textContent).toBe('mcHelp');
    expect(h.el('#mcSecret').value).toBe('');
  });

  it('uses a same-origin revision-checked lifecycle and clears secret before awaiting', async () => {
    let release!: (v: unknown) => void;
    const api = vi.fn().mockResolvedValueOnce({credentials: [slot]})
      .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce({...slot, revision: 'g2'});
    const h = harness(api);
    await h.load();
    expect(h.el('#mcCard').hidden).toBe(false);
    expect(h.el('#mcState').textContent).toBe('mcEmpty');
    expect(h.el('#mcChecklistItems').children).toMatchObject([{children:[{textContent:'mcChecklistEmpty',attributes:{'aria-pressed':'true'}}]}]);
    h.el('#mcSecret').value = secret;
    const waiting = h.mutate('PUT');
    expect(h.el('#mcSecret').value).toBe('');
    expect(h.el('#mcSecret').disabled).toBe(true);
    expect(h.el('#mcChecklist').hidden).toBe(true);
    expect(h.el('#mcChecklistItems').children).toEqual([]);
    expect(api.mock.calls[0]).toMatchObject(['/ai/credentials', {redirect: 'error'}]);
    const [url, options] = api.mock.calls[1]!;
    expect(url).toBe('/ai/credentials/gemini');
    expect(options).toMatchObject({method: 'PUT', redirect: 'error'});
    expect(JSON.parse(options.body)).toEqual({secret, expectedRevision: 'g0'});
    release({...slot, configured: true, revision: 'g1'});
    await waiting;
    expect(h.el('#mcState').textContent).toBe('mcConfigured');
    expect(h.el('#mcChecklistItems').children).toMatchObject([{children:[{textContent:'mcChecklistSaved'}]}]);
    await h.mutate('DELETE');
    expect(JSON.parse(api.mock.calls[2]![1].body)).toEqual({expectedRevision: 'g1'});
    expect(h.el('#mcState').textContent).toBe('mcEmpty');
  });

  it('requires explicit refresh after a stale or uncertain mutation, without displaying raw errors', async () => {
    const api = vi.fn().mockResolvedValueOnce({credentials: [slot]})
      .mockRejectedValueOnce({status: 409, message: secret})
      .mockResolvedValueOnce({credentials: [{...slot, configured:true, revision:'g1'}]});
    const h = harness(api);
    await h.load();
    h.el('#mcSecret').value = secret;
    await h.mutate('PUT');
    expect(h.el('#mcState').textContent).toBe('mcRefreshNeeded');
    expect(h.el('#mcSecret').disabled).toBe(true);
    expect(h.el('#mcChecklist').hidden).toBe(true);
    expect(h.el('#mcChecklistSummary').textContent).toBe('');
    expect(h.el('#mcChecklistItems').children).toEqual([]);
    await h.mutate('PUT');
    expect(api).toHaveBeenCalledTimes(2);
    await h.load();
    expect(api).toHaveBeenCalledTimes(3);
    expect(h.el('#mcState').textContent).toBe('mcConfigured');
    h.reset();
    expect(h.el('#mcSecret').value).toBe('');
    expect(h.el('#mcCard').hidden).toBe(true);
  });

  it.each([{demo: true}, {key: ''}])('never calls the credential service in %o', async options => {
    const api = vi.fn(), h = harness(api, options);
    await h.load();
    await h.mutate('PUT');
    expect(api).not.toHaveBeenCalled();
  });

  it('uses the authorized eighth slot without widening credential submission', async () => {
    const credentials = ['openai', 'anthropic', 'gemini', 'xai', 'deepseek', 'moonshot', 'qwen', 'zai']
      .map(provider => ({...slot, provider, revision: provider + '-0'}));
    const api = vi.fn().mockResolvedValueOnce({credentials})
      .mockResolvedValueOnce({provider:'zai',configured:true,revision:'zai-1'});
    const h = harness(api);
    await h.load();
    expect(h.el('#mcProvider').children).toHaveLength(8);
    expect(h.el('#mcChecklistItems').children).toHaveLength(8);
    expect(h.el('#mcProvider').children.at(-1)).toMatchObject({textContent:'Z.ai / GLM',value:'zai'});
    h.el('#mcProvider').value = 'zai';
    h.el('#mcSecret').value = secret;
    await h.mutate('PUT');
    expect(api.mock.calls[1]).toMatchObject(['/ai/credentials/zai', {method:'PUT',redirect:'error'}]);
    expect(JSON.parse(api.mock.calls[1]?.[1].body)).toEqual({secret,expectedRevision:'zai-0'});
    expect(h.el('#mcSecret').value).toBe('');
    expect(h.el('#mcState').textContent).toBe('mcConfigured');
  });

  it('renders only the manager role prompt or deployment hint on denied or unavailable access', async () => {
    const api = vi.fn().mockRejectedValueOnce({status:403}).mockRejectedValueOnce({status:404});
    const h = harness(api);
    await h.load();
    expect(h.el('#mcAccessReason').textContent).toBe('mcAccessDenied');
    expect(h.el('#mcManagerSignIn').hidden).toBe(false);
    await h.load();
    expect(h.el('#mcAccessReason').textContent).toBe('mcNotEnabled');
    expect(h.el('#mcManagerSignIn').hidden).toBe(true);
    expect(h.el('#mcCard').hidden).toBe(true);
    h.reset();
    expect(h.el('#mcAccess').hidden).toBe(true);
    expect(h.el('#mcAccessReason').textContent).toBe('');
  });

  it('keeps bounded hints for the selected slot after a write and refuses unknown statuses', async () => {
    const api = vi.fn().mockResolvedValueOnce({credentials:[
      {...slot,onboarding:{catalog:'provider',siKey:'no-matching-issuer'}},
      {provider:'qwen',revision:'q0',configured:false,onboarding:{catalog:'manual',siKey:'windows-unsupported'}},
    ]}).mockResolvedValueOnce({provider:'qwen',revision:'q1',configured:true})
      .mockResolvedValueOnce({credentials:[{...slot,onboarding:{catalog:'manual',siKey:secret}}]});
    const h = harness(api);
    await h.load();
    expect(api.mock.calls[0]?.[1].headers).toEqual({'X-Sigilrail-Onboarding':'1'});
    expect(h.el('#mdGrantHelp').textContent).toBe('mdNoIssuer');
    h.el('#mcProvider').value='qwen';
    h.el('#mcProvider').listeners.change!();
    expect(h.el('#mdGrantHelp').textContent).toBe('mdWindows');
    expect(h.el('#mdRefresh').textContent).toBe('mdManualAction');
    h.el('#mcSecret').value=secret;
    await h.mutate('PUT');
    expect(h.el('#mdState').textContent).toBe('mdManualSaved');
    expect(h.el('#mdGrant').disabled).toBe(true);
    expect(h.el('#mdCallerSignIn').hidden).toBe(false);
    await h.load();
    expect(h.el('#mcCard').hidden).toBe(true);
    expect(h.el('#mcAccessReason').textContent).toBe('mcReadFailed');
    expect(h.el('#mdCallerSignIn').hidden).toBe(true);
  });

  it('does not expose the form without authorized, valid managed slot metadata', async () => {
    const api = vi.fn().mockRejectedValueOnce({status: 403})
      .mockResolvedValueOnce({credentials:[slot,slot]});
    const h = harness(api);
    await h.load();
    expect(h.el('#mcCard').hidden).toBe(true);
    await h.load();
    expect(h.el('#mcCard').hidden).toBe(true);
    expect(h.el('#mcChecklist').hidden).toBe(true);
    expect(h.el('#mcChecklistItems').children).toEqual([]);
    await h.mutate('PUT');
    expect(api).toHaveBeenCalledTimes(2);
  });
});
