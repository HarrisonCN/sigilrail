import { readFileSync } from 'node:fs';
import { Script, createContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const html=readFileSync(new URL('../dashboard/index.html',import.meta.url),'utf8');
const code=html.slice(html.indexOf('function ukCatalogFailure('),html.indexOf("$('#ukTest').addEventListener"))+
  html.slice(html.indexOf('async function readModelHubJson('),html.indexOf('// Only exact status/code pairs'))+
  html.slice(html.indexOf('// ─── Existing SI Key catalog'),html.indexOf('// ─── End existing SI Key catalog'));
const key='sk-si-'+'a'.repeat(43), alias='gemini/synthetic-a';
class Control {
  value=''; disabled=false; hidden=false; textContent='';
  dataset:Record<string,string>={}; style:Record<string,string>={}; children:Control[]=[];
  listeners:Record<string,(e?:unknown)=>unknown>={};
  replaceChildren(...rows:Control[]) { this.children=rows; }
  addEventListener(event:string,listener:(e?:unknown)=>unknown) { this.listeners[event]=listener; }
}
function harness({demo=false,host='127.0.0.1',ready=true}={}) {
  const els=new Map<string,Control>();
  const el=(id:string)=>{ if(!els.has(id))els.set(id,new Control()); return els.get(id)!; };
  const fetch=vi.fn(), state={view:'universal-keys'}, uk={ready,op:null};
  let actor='issuer-fixture';
  const visibility={hidden:false,addEventListener:vi.fn(),createElement:()=>new Control()};
  const context=createContext({ $:el,fetch,state,uk, getKey:()=>actor, t:(s:string)=>s,
    ukExistingRequest:null,ukAlias:/^[a-z]+\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/,
    modelHubProviderNames:new Map([['gemini','Gemini'],['openai','OpenAI']]),
    window:{__MCP_GATEWAY_DEMO__:demo},document:visibility,
    location:{protocol:'http:',hostname:host,origin:'http://'+host+':4000'},
    AbortController,TextDecoder,setTimeout,clearTimeout });
  new Script(code).runInContext(context);
  const input=el('#ukExistingKey');
  return {el,fetch,input,state,uk,visibility,changeActor:(value:string)=>{actor=value;},
    fill:(value:string)=>{input.value=value;input.listeners.input!();},
    submit:()=>el('#ukExistingForm').listeners.submit!({preventDefault:vi.fn()}) as Promise<void>,
    clear:()=>el('#ukExistingClear').listeners.click!()};
}
const list=(ids:string[])=>Response.json({object:'list',data:ids.map(id=>({object:'model',owned_by:'sigilrail',id}))});
it('checks the pasted saved key against only this origin and clears the input before awaiting',async()=>{
  const h=harness(), response=Promise.withResolvers<Response>();
  h.fetch.mockReturnValueOnce(response.promise);
  h.fill(key); const pending=h.submit();
  expect(h.input.value).toBe('');
  expect(h.input.disabled).toBe(true);
  await h.submit();
  expect(h.fetch).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:4000/v1/models',expect.objectContaining({
    method:'GET',headers:{authorization:'Bearer '+key,accept:'application/json'},redirect:'error',cache:'no-store',
    credentials:'omit',mode:'same-origin',referrerPolicy:'no-referrer',signal:expect.anything(),
  }));
  response.resolve(list([alias,'openai/synthetic-b'])); await pending;
  expect(h.el('#ukExistingStatus').textContent).toBe('ukExistingMatch');
  expect(h.el('#ukExistingModels').children.map(row=>row.textContent)).toEqual([alias,'openai/synthetic-b']);
  expect(h.input.value).toBe('');
  expect(h.el('#ukExistingCheck').disabled).toBe(true);
  h.clear(); expect(h.el('#ukExistingModels').children).toEqual([]);
});
it('clears comparison when entering a different key and distinguishes a normal catalog refusal',async()=>{
  const h=harness();h.fetch.mockResolvedValueOnce(list([alias])).mockResolvedValueOnce(Response.json({error:'invalid-model-api-key'},{status:401}));
  h.fill(key);await h.submit();
  h.fill('sk-si-'+'b'.repeat(43));expect(h.el('#ukExistingModels').children).toEqual([]);await h.submit();
  expect(h.el('#ukExistingStatus').textContent).toBe('ukCatalogKeyRefused');
  expect(h.input.value).toBe('');expect(h.el('#ukExistingModels').hidden).toBe(true);
});
it.each(['clear','issuer-change','leave-view'] as const)('discards a late catalog on %s',async reason=>{
  const h=harness(), response=Promise.withResolvers<Response>();h.fetch.mockReturnValueOnce(response.promise);
  h.fill(key);const pending=h.submit();
  if(reason==='clear'){h.clear();expect(h.fetch.mock.calls[0]![1].signal.aborted).toBe(true);}
  else if(reason==='issuer-change')h.changeActor('other-issuer');
  else h.state.view='models';
  response.resolve(list([alias]));await pending;
  expect(h.el('#ukExistingModels').children).toEqual([]);expect(h.input.value).toBe('');
});
it.each([{demo:true},{host:'localhost'},{ready:false}])('keeps the form unavailable in %o',async options=>{
  const h=harness(options);h.fill(key);await h.submit();expect(h.fetch).not.toHaveBeenCalled();
  expect(h.el('#ukExistingCheck').disabled).toBe(true);
});
it('clears an invalid input without dispatching',async()=>{
  const h=harness();h.fill('incomplete');await h.submit();expect(h.input.value).toBe('');
  expect(h.el('#ukExistingStatus').textContent).toBe('ukExistingInvalid');expect(h.fetch).not.toHaveBeenCalled();
});
