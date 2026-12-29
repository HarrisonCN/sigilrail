import { readFileSync } from 'node:fs';
import { Script, createContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const html=readFileSync(new URL('../dashboard/index.html',import.meta.url),'utf8');
const review=html.slice(html.indexOf('const ukCatalogNotices ='),html.indexOf('function ukClear()'));
const controls=html.slice(html.indexOf('function ukCallLimit('),html.indexOf('function ukReadRows('));
const action=html.slice(html.indexOf('async function readModelHubJson('),html.indexOf('// ─── Existing SI Key catalog'));
const model='gemini/synthetic-a';
const base='http://127.0.0.1:4000/v1';
class Control {
  hidden=false;disabled=false;textContent='';value='';max='4096';
  validity={badInput:false};dataset:Record<string,string>={};attributes:Record<string,string>={};
  selectedOptions:{value:string}[]=[];
  listeners:Record<string,()=>Promise<void>>={};
  get valueAsNumber(){return this.value===''?NaN:Number(this.value);}
  setAttribute(name:string,value:string){this.attributes[name]=value;}
  replaceChildren(){/* Reset elements need no content in this fixture. */}
  addEventListener(event:string,listener:()=>Promise<void>){this.listeners[event]=listener;}
}
function harness(maxOutputTokens:number|undefined=64) {
  const elements=new Map<string,Control>();
  const el=(id:string)=>{if(!elements.has(id))elements.set(id,new Control());return elements.get(id)!;};
  el('#ukModelId').value=model;el('#ukFormat').value='JSON';el('#ukCallProtocol').value='responses';
  el('#ukModels').selectedOptions=[{value:'openai/next-draft'}];
  el('#ukCallResult').hidden=true;
  const uk={ready:true,op:null,secret:'synthetic-secret',status:'ukReady',issued:{grant:[model],catalog:[model],request:null,
    callUsed:false,revealUntil:60_000,maxOutputTokens}};
  const fetch=vi.fn(),confirm=vi.fn(()=>true),clear=vi.fn();
  const ctx=createContext({$:el,uk,fetch,confirm,ukClear:clear,
    t:(key:string,vars?:Record<string,unknown>)=>vars?key+JSON.stringify(vars):key,
    ukSafeBase:()=>base,state:{view:'universal-keys'},window:{},AbortController,TextDecoder,setTimeout,clearTimeout,
    performance:{now:()=>1}});
  new Script(review+controls+action).runInContext(ctx);
  const render=()=> (ctx.ukExport as ()=>void)();
  const forget=()=> (ctx.ukForgetCatalog as ()=>void)();
  const fill=(value:string)=>{el('#ukCallOutputTokens').value=value;render();};
  render();
  const protocol=(value:string)=>{el('#ukCallProtocol').value=value;render();};
  return {el,uk,fetch,confirm,clear,render,forget,fill,protocol,click:()=>el('#ukCall').listeners.click!()};
}
const envelope=(limit?:number)=>({object:'response',status:'completed',model,...(limit===undefined?{}:{max_output_tokens:limit}),
  output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'Response synthetic-secret'}]}]});
const chatEnvelope=()=>({object:'chat.completion',model,choices:[{index:0,finish_reason:'stop',
  message:{role:'assistant',content:'Chat synthetic-secret'}}]});
const reply=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});

it('bounds the optional test limit by the displayed grant rather than the next issuance draft',async()=>{
  const h=harness(64),control=h.el('#ukCallOutputTokens');
  expect(control.max).toBe('64');
  for(const value of ['15','65','16.5','4097']){
    h.fill(value);
    expect(h.el('#ukCall').disabled).toBe(true);
    expect(control.disabled).toBe(false);
    expect(control.attributes['aria-invalid']).toBe('true');
    expect(h.el('#ukCallLimitError').hidden).toBe(false);
    await h.click();
  }
  control.validity.badInput=true;h.fill('');
  expect(h.el('#ukCall').disabled).toBe(true);
  control.validity.badInput=false;h.fill('');
  expect(h.el('#ukCall').disabled).toBe(false);
  expect(h.el('#ukCallLimitError').hidden).toBe(true);
  expect(h.fetch).not.toHaveBeenCalled();expect(h.confirm).not.toHaveBeenCalled();
  expect(JSON.parse(h.el('#ukExportData').value)).toEqual({base_url:base,api_key:'<SIGILRAIL_API_KEY>',model});
  h.forget();h.render();
  expect(h.el('#ukCallOutputTokens').value).toBe('');
  expect(h.el('#ukCallOutputTokens').disabled).toBe(true);
});

it.each([undefined,32])('sends one confirmed exact local request (optional limit %s)',async(limit)=>{
  const h=harness(64);
  h.fill(limit===undefined?'':String(limit));
  h.fetch.mockResolvedValueOnce(reply(envelope(limit)));
  await h.click();
  expect(h.confirm).toHaveBeenCalledExactlyOnceWith(limit===undefined?'ukCallConfirm'+JSON.stringify({model,endpoint:'/v1/responses'}):
    'ukCallConfirmLimit'+JSON.stringify({model,endpoint:'/v1/responses',n:limit}));
  const [url,opts]=h.fetch.mock.calls[0]!;
  expect(url).toBe(base+'/responses');
  expect(opts).toMatchObject({method:'POST',redirect:'error',cache:'no-store',credentials:'omit',headers:{authorization:'Bearer '+h.uk.secret}});
  expect(JSON.parse(opts.body)).toEqual({model,input:'Reply with the word OK only.',store:false,stream:false,
    ...(limit===undefined?{}:{max_output_tokens:limit})});
  expect(h.uk.status).toBe('ukCallDone');
  expect(h.el('#ukCallText').textContent).toBe('Response [REDACTED]');
  expect(h.el('#ukCallResult').hidden).toBe(false);
  expect(h.el('#ukCall').disabled).toBe(true);
  expect(h.el('#ukCallOutputTokens').disabled).toBe(true);
  await h.click();expect(h.fetch).toHaveBeenCalledTimes(1);
});

it.each([undefined,24])('sends one explicitly chosen Chat test (optional limit %s)',async(limit)=>{
  const h=harness();
  h.protocol('chat/completions');
  h.fill(limit===undefined?'':String(limit));
  h.fetch.mockResolvedValueOnce(reply(chatEnvelope()));
  await h.click();
  const endpoint='/v1/chat/completions';
  expect(h.confirm).toHaveBeenCalledExactlyOnceWith(limit===undefined?'ukCallConfirm'+JSON.stringify({model,endpoint}):
    'ukCallConfirmLimit'+JSON.stringify({model,endpoint,n:limit}));
  const [url,opts]=h.fetch.mock.calls[0]!;
  expect(url).toBe(base+'/chat/completions');
  expect(opts).toMatchObject({method:'POST',redirect:'error',cache:'no-store',credentials:'omit',
    headers:{authorization:'Bearer '+h.uk.secret}});
  expect(JSON.parse(opts.body)).toEqual({model,messages:[{role:'user',content:'Reply with the word OK only.'}],stream:false,
    ...(limit===undefined?{}:{max_tokens:limit})});
  expect(h.el('#ukCallText').textContent).toBe('Chat [REDACTED]');
  expect(h.uk.status).toBe('ukCallDone');
  expect(h.el('#ukCallResult').hidden).toBe(false);
  expect(h.el('#ukCallProtocol').disabled).toBe(true);
  h.protocol('responses');await h.click();expect(h.fetch).toHaveBeenCalledTimes(1);
});

it.each([
  [403,{error:{type:'invalid_request_error',code:'model_attempt_quote_scope'}},'ukCallQuoteScope'],
  [400,{error:{type:'invalid_request_error',code:'model_output_limit_exceeds_policy'}},'ukCallOutputRefused'],
  [200,envelope(24),'ukCallUnknown'],
  [200,{...chatEnvelope(),model:'gemini/other'},'ukCallUnknown'],
  [200,{...chatEnvelope(),choices:[{index:0,finish_reason:'length',message:{role:'assistant',content:'Partial'}}]},'ukCallUnknown'],
  [200,{...chatEnvelope(),choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'Text',tool_calls:[]}}]},'ukCallUnknown'],
] as const)('reports only an exact completed Chat result without falling back (%s)',async(status,body,message)=>{
  const h=harness();h.protocol('chat/completions');h.fill('24');h.fetch.mockResolvedValueOnce(reply(body,status));
  await h.click();
  expect(h.uk.status).toBe(message);
  expect(h.el('#ukStatus').dataset.i18n).toBe(message);
  expect(h.el('#ukCallResult').hidden).toBe(true);
  expect(h.el('#ukCall').disabled).toBe(true);
  await h.click();expect(h.fetch).toHaveBeenCalledTimes(1);
  expect(h.fetch.mock.calls[0]![0]).toBe(base+'/chat/completions');
});

it('does not send after a declined confirmation or changed selection',async()=>{
  const h=harness();h.fill('32');
  h.confirm.mockReturnValueOnce(false);await h.click();
  expect(h.fetch).not.toHaveBeenCalled();expect(h.uk.issued.callUsed).toBe(false);
  h.confirm.mockImplementationOnce(()=>{h.fill('33');return true;});await h.click();
  expect(h.fetch).not.toHaveBeenCalled();expect(h.uk.issued.callUsed).toBe(false);
  h.confirm.mockImplementationOnce(()=>{h.protocol('chat/completions');return true;});await h.click();
  expect(h.fetch).not.toHaveBeenCalled();expect(h.uk.issued.callUsed).toBe(false);
  h.protocol('unknown');await h.click();
  expect(h.fetch).not.toHaveBeenCalled();expect(h.el('#ukCall').disabled).toBe(true);
});

it.each([
  [400,{error:{type:'invalid_request_error',code:'model_output_limit_exceeds_policy'}},'ukCallOutputRefused'],
  [200,envelope(),'ukCallUnknown'],[200,envelope(31),'ukCallUnknown'],
] as const)('does not claim the requested limit was applied without matching local evidence (%s)',async(status,body,message)=>{
  const h=harness();h.fill('32');h.fetch.mockResolvedValueOnce(reply(body,status));
  await h.click();
  expect(h.uk.status).toBe(message);
  expect(h.el('#ukStatus').dataset.i18n).toBe(message);
  expect(h.el('#ukCallResult').hidden).toBe(true);
  expect(h.el('#ukCall').disabled).toBe(true);
  await h.click();expect(h.fetch).toHaveBeenCalledTimes(1);
});

it('clears the requested limit with the catalog and ignores a late completion',async()=>{
  const h=harness();h.protocol('chat/completions');h.fill('32');
  const delayed=Promise.withResolvers<Response>();h.fetch.mockReturnValueOnce(delayed.promise);
  const pending=h.click();
  expect(h.el('#ukCallOutputTokens').disabled).toBe(true);
  h.forget();h.render();delayed.resolve(reply(chatEnvelope()));await pending;
  expect(h.el('#ukCallOutputTokens').value).toBe('');
  expect(h.el('#ukCallProtocol').value).toBe('responses');
  expect(h.el('#ukCallProtocol').disabled).toBe(true);
  expect(h.el('#ukCallText').textContent).toBe('');
  expect(h.el('#ukCallResult').hidden).toBe(true);
  expect(h.uk.status).toBe('ukReady');
});

it.each(['Python Responses','Python Chat Completions','TypeScript Responses','TypeScript Chat Completions'])(
  'exports the exact checked model in a non-executing %s template without a secret',format=>{
    const h=harness();
    h.el('#ukFormat').value=format;h.render();
    const sample=h.el('#ukExportData').value;
    expect(sample).toContain(JSON.stringify(base));
    expect(sample).toContain(JSON.stringify(model));
    expect(sample).toContain('SIGILRAIL_SI_KEY');
    expect(sample).not.toContain(h.uk.secret);
    expect(sample).not.toContain('openai/next-draft');
    expect(sample).not.toContain('<AUTHORIZED_MODEL_ALIAS>');
    expect(sample).toContain(format.startsWith('Python')?'max_retries=0':'maxRetries: 0');
    expect(sample).toContain(format.startsWith('Python')?'follow_redirects=False':'redirect: "error"');
    expect(sample).toMatch(format.includes('Responses')?/responses\.create.*\n.*max_output_tokens[:=]\s*16/:/chat\.completions\.create.*\n.*max_tokens[:=]\s*16/);
    expect(h.el('#ukSdkExportHelp').hidden).toBe(false);
    expect(h.el('#ukExportScope').dataset.i18n).toBe('ukSdkScopeChecked');
    h.uk.issued.callUsed=true;h.render();
    expect(h.el('#ukExportData').value).toBe(sample);
    h.el('#ukModelId').value='openai/next-draft';h.render();
    expect(h.el('#ukExportData').value).toContain('<AUTHORIZED_MODEL_ALIAS>');
    expect(h.el('#ukExportData').value).not.toContain('openai/next-draft');
    h.el('#ukModelId').value=model;
    h.uk.issued.revealUntil=0;h.render();
    expect(h.el('#ukExportData').value).toContain('<AUTHORIZED_MODEL_ALIAS>');
    expect(h.el('#ukExportData').value).not.toContain(model);
    expect(h.el('#ukExportScope').dataset.i18n).toBe('ukSdkScopePlaceholder');
    h.uk.issued.revealUntil=60_000;
    h.forget();h.render();
    expect(h.el('#ukExportData').value).toContain('<AUTHORIZED_MODEL_ALIAS>');
    expect(h.el('#ukExportData').value).not.toContain('openai/next-draft');
    h.el('#ukFormat').value='Python SDK';h.render();
    expect(h.el('#ukExportData').value).toContain('client.models.list()');
    expect(h.el('#ukSdkExportHelp').hidden).toBe(true);
    expect(h.fetch).not.toHaveBeenCalled();expect(h.confirm).not.toHaveBeenCalled();
  });
