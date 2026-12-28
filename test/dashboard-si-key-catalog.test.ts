import { readFileSync } from 'node:fs';
import { Script, createContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const review = html.slice(html.indexOf('const ukCatalogNotices ='), html.indexOf('function ukClear()'));
const action = html.slice(html.indexOf('function ukCatalogFailure('), html.indexOf('// Only exact status/code pairs'));
const first = 'gemini/synthetic-a', second = 'openai/synthetic-b';

class Control {
  hidden = false;
  textContent = '';
  dataset: Record<string,string> = {};
  style: Record<string,string> = {};
  children: Control[] = [];
  listeners: Record<string,()=>Promise<void>> = {};
  constructor(public value = '') {}
  replaceChildren(...rows: Control[]) { this.children = rows; }
  setAttribute(_name:string,_value:string) { /* Catalog reset updates optional test field accessibility. */ }
  addEventListener(event: string, listener: ()=>Promise<void>) { this.listeners[event] = listener; }
}

function harness() {
  const elements = new Map<string, Control>();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id,new Control());
    return elements.get(id)!;
  };
  const secret = 'fixture-bearer';
  const base = 'http://127.0.0.1:4000/v1';
  const uk = { op: null, issued: { grant: [first,second], catalog: null as string[] | null, request: null }, status: 'ukReady', secret, ready: true };
  const fetch = vi.fn();
  const ctx = createContext({
    $: el, uk, fetch, t: (key: string) => key,
    ukSafeBase: () => base,
    ukExport: vi.fn(), state: { view: 'universal-keys' },
    document: { createElement: () => new Control() },
    AbortController, TextDecoder, setTimeout, clearTimeout,
    Option: class extends Control {
      constructor(text: string, value: string) { super(value); this.textContent=text; }
    },
  });
  new Script(review + action).runInContext(ctx);
  return {el, uk, fetch, secret, base, run: () => el('#ukTest').listeners.click!(),
    forget: () => (ctx.ukForgetCatalog as ()=>void)() };
}
const listing = (ids: string[]) => ({status:200,json:async()=>({object:'list',
  data:ids.map(id=>({object:'model',owned_by:'sigilrail',id}))})});

it('compares the real catalog response with the issued aliases without enabling missing aliases', async () => {
  const h = harness();
  h.fetch.mockResolvedValueOnce(listing([first,second]))
    .mockResolvedValueOnce(listing([second]))
    .mockResolvedValueOnce({status:403});
  await h.run();
  expect(h.el('#ukCatalogCoverage').textContent).toBe('ukCatalogFull');
  expect(h.el('#ukCatalogMissing').hidden).toBe(true);
  expect(h.el('#ukModelId').children.map(row=>row.value)).toEqual([first,second]);
  await h.run();
  expect(h.el('#ukCatalogCoverage').textContent).toBe('ukCatalogNarrowed');
  expect(h.el('#ukCatalogMissing').hidden).toBe(false);
  expect(h.el('#ukCatalogMissing').children.map(row=>row.textContent)).toEqual([first]);
  expect(h.el('#ukModelId').children.map(row=>row.value)).toEqual([second]);
  expect(h.uk.issued.catalog).toEqual([second]);
  await h.run();
  expect(h.el('#ukCatalogCoverage').textContent).toBe('');
  expect(h.el('#ukCatalogCoverage').dataset.i18n).toBeUndefined();
  expect(h.el('#ukCatalogMissing').hidden).toBe(true);
  expect(h.el('#ukCatalogMissing').children).toEqual([]);
  expect(h.el('#ukModelId').children).toEqual([]);
  expect(h.uk.issued.catalog).toEqual([]);
  expect(h.uk.status).toBe('ukNoCatalog');
  expect(h.fetch).toHaveBeenCalledTimes(3);
  for (const [url,opts] of h.fetch.mock.calls) {
    expect(url).toBe(h.base+'/models');
    expect(opts).toMatchObject({headers:{authorization:'Bearer '+h.secret},redirect:'error',cache:'no-store'});
    expect(opts).not.toHaveProperty('method');
    expect(opts).not.toHaveProperty('body');
  }
});

it('clears the comparison along with a discarded catalog read', async () => {
  const h = harness();
  h.fetch.mockResolvedValueOnce(listing([second]));
  await h.run();
  expect(h.el('#ukCatalogCoverage').textContent).toBe('ukCatalogNarrowed');
  const delayed = Promise.withResolvers<ReturnType<typeof listing>>();
  h.fetch.mockReturnValueOnce(delayed.promise);
  const pending = h.run();
  expect(h.el('#ukCatalogCoverage').textContent).toBe('');
  h.forget();
  delayed.resolve(listing([first,second]));
  await pending;
  expect(h.el('#ukCatalogCoverage').textContent).toBe('');
  expect(h.el('#ukCatalogMissing').children).toEqual([]);
  expect(h.el('#ukModelId').children).toEqual([]);
  expect(h.uk.issued.catalog).toEqual([]);
});

it.each([
  [401,{error:'invalid-model-api-key'},'ukCatalogKeyRefused'],
  [403,{error:{type:'invalid_request_error',code:'model_access_denied',message:'No model catalog access',param:null}},'ukCatalogScopeRefused'],
  [403,{error:'model-access-denied',status:'not-dispatched'},'ukCatalogScopeRefused'],
  [429,{error:'rate-limited',status:'not-dispatched'},'ukCatalogRateLimited'],
  [429,{error:'Too Many Requests',message:'Try later',retryAfter:10},'ukCatalogRateLimited'],
  [404,{error:'model-hub-unavailable',status:'not-dispatched'},'ukCatalogDisabled'],
  [404,{error:{type:'invalid_request_error',code:'not_found',message:'Model catalog is unavailable',param:null}},'ukCatalogDisabled'],
  [503,{error:'model-key-store-unavailable'},'ukCatalogStateUnavailable'],
  [503,{error:'rate-limit-unavailable',status:'not-dispatched'},'ukCatalogStateUnavailable'],
  [502,{error:'temporarily-unavailable'},'ukNoCatalog'],
] as const)('reports a local catalog refusal (%s) and clears the previous result', async (status,body,message)=>{
  const h=harness();
  h.fetch.mockResolvedValueOnce(listing([second]))
    .mockResolvedValueOnce(new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}}));
  await h.run();
  expect(h.el('#ukCatalogCoverage').textContent).toBe('ukCatalogNarrowed');
  await h.run();
  expect(h.uk.status).toBe(message);
  expect(h.el('#ukCatalogHint').textContent).toBe(message);
  expect(h.el('#ukCatalogHint').dataset.i18n).toBe(message);
  expect(h.el('#ukCatalogCoverage').textContent).toBe('');
  expect(h.el('#ukCatalogMissing').children).toEqual([]);
  expect(h.el('#ukModelId').children).toEqual([]);
  expect(h.uk.issued.catalog).toEqual([]);
  expect(h.fetch).toHaveBeenCalledTimes(2);
  h.forget();
  expect(h.uk.status).toBe('ukReady');
  expect(h.el('#ukCatalogHint').textContent).toBe('ukCatalogHint');
});
