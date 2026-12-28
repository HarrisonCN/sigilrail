import { readFileSync } from 'node:fs';
import { Script, createContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const review = html.slice(html.indexOf('function ukRenderCatalogCoverage('), html.indexOf('function ukClear()'));
const action = html.slice(html.indexOf("$('#ukTest').addEventListener('click'"), html.indexOf('// Bound the small local response'));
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
    ukSafeBase: () => base, ukStatus: (key: string) => { uk.status = key; },
    ukExport: vi.fn(), state: { view: 'universal-keys' },
    document: { createElement: () => new Control() },
    AbortController, setTimeout, clearTimeout,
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
